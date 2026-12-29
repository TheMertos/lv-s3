import * as http from 'http';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { NestFactory } from '@nestjs/core';
import { S3AppModule } from '../../s3-app.module';
import { AdminAppModule } from '../../admin-app.module';
import { StorageService } from '../storage/storage.service';
import { ServiceAccountsService } from '../service-accounts/service-accounts.service';
import { presignUrl } from './presign';

type Res = { status: number; body: Buffer };

function get(
  port: number,
  hostHeader: string,
  p: string,
  method = 'GET',
  body?: Buffer,
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: p,
        method,
        headers: {
          Host: hostHeader,
          ...(body ? { 'Content-Length': String(body.length) } : {}),
        },
      },
      (res) => {
        const c: Buffer[] = [];
        res.on('data', (x: Buffer) => c.push(x));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(c) }),
        );
      },
    );
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

describe('presignUrl against the real S3 verifier', () => {
  let s3App: Awaited<ReturnType<typeof NestFactory.create>>;
  let adminApp: import('@nestjs/common').INestApplication;
  let port: number;
  let host: string;
  let accessKey: string;
  let secretKey: string;
  let root: string;
  let db: string;
  let storage: StorageService;

  beforeAll(async () => {
    root = path.join(os.tmpdir(), `lv-s3-presign-${process.pid}-storage`);
    db = path.join(os.tmpdir(), `lv-s3-presign-${process.pid}.sqlite`);
    Object.assign(process.env, {
      DATABASE_PATH: db,
      STORAGE_ROOT: root,
      TYPEORM_SYNC: 'true',
      NODE_ENV: 'test',
      JWT_ACCESS_SECRET: 'test-access-secret-min-32-characters!',
      MASTER_ENCRYPTION_KEY:
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ADMIN_BOOTSTRAP_USERNAME: 'admin',
      ADMIN_BOOTSTRAP_PASSWORD: 'E2eHarnessPassw0rd!Long',
      S3_THROTTLE_LIMIT: '100000',
      S3_THROTTLE_TTL_MS: '60000',
      ADMIN_THROTTLE_LIMIT: '10000',
      BROWSER_REDIRECT_URL: '',
      MIN_FREE_BYTES: '0',
    });
    await fs.rm(db, { force: true });
    await fs.rm(root, { recursive: true, force: true });
    await fs.mkdir(root, { recursive: true });
    const fixture = await Test.createTestingModule({
      imports: [AdminAppModule],
    }).compile();
    adminApp = fixture.createNestApplication();
    await adminApp.init();
    s3App = await NestFactory.create(S3AppModule, { bodyParser: false });
    await s3App.init();
    await s3App.listen(0, '127.0.0.1');
    port = (s3App.getHttpServer().address() as { port: number }).port;
    host = `127.0.0.1:${port}`;
    storage = adminApp.get(StorageService);
    const created = await adminApp
      .get(ServiceAccountsService, { strict: false })
      .create('presign-test', ['pbucket']);
    accessKey = created.accessKey;
    secretKey = created.secretKey;
    await storage.createBucket('pbucket');
    await storage.putObject(
      'pbucket',
      'dir/hello world (1).txt',
      Buffer.from('presigned body'),
    );
  }, 120000);

  afterAll(async () => {
    await adminApp.close();
    await s3App.close();
    await fs.rm(db, { force: true });
    await fs.rm(root, { recursive: true, force: true });
  });

  const sign = (over: Partial<Parameters<typeof presignUrl>[0]> = {}) =>
    presignUrl({
      method: 'GET',
      origin: `http://${host}`,
      bucket: 'pbucket',
      key: 'dir/hello world (1).txt',
      accessKey,
      secretKey,
      expiresSec: 300,
      now: new Date(),
      ...over,
    });

  it('a signed GET link is accepted by the real verifier and returns the object', async () => {
    const u = new URL(sign());
    const r = await get(port, host, u.pathname + u.search);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('presigned body');
  });

  it('a key with spaces, parentheses and unicode round-trips', async () => {
    await storage.putObject('pbucket', 'ünï/çode (2).txt', Buffer.from('uni'));
    const u = new URL(sign({ key: 'ünï/çode (2).txt' }));
    const r = await get(port, host, u.pathname + u.search);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('uni');
  });

  it('a signed PUT link writes the object', async () => {
    const u = new URL(sign({ method: 'PUT', key: 'uploads/new.txt' }));
    const r = await get(
      port,
      host,
      u.pathname + u.search,
      'PUT',
      Buffer.from('uploaded via presign'),
    );
    expect(r.status).toBe(200);
    const back = await storage.getObjectStream('pbucket', 'uploads/new.txt');
    const chunks: Buffer[] = [];
    for await (const c of back.stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('uploaded via presign');
  });

  it('the URL carries the access key id and a signature but never the secret key', () => {
    const url = sign();
    expect(url).toContain(accessKey);
    expect(url).toContain('X-Amz-Signature=');
    expect(url).not.toContain(secretKey);
  });

  it('a tampered key, method or signature is refused', async () => {
    const u = new URL(sign());
    const other = u.pathname.replace('hello', 'hellx');
    expect((await get(port, host, other + u.search)).status).toBe(403);
    const sig = u.searchParams.get('X-Amz-Signature')!;
    u.searchParams.set(
      'X-Amz-Signature',
      (sig[0] === '0' ? '1' : '0') + sig.slice(1),
    );
    expect((await get(port, host, u.pathname + u.search)).status).toBe(403);
    const put = new URL(sign());
    expect(
      (
        await get(
          port,
          host,
          put.pathname + put.search,
          'PUT',
          Buffer.from('x'),
        )
      ).status,
    ).toBe(403);
  });

  it('an expired link is refused', async () => {
    const old = new Date(Date.now() - 3600_000);
    const u = new URL(sign({ now: old, expiresSec: 60 }));
    expect((await get(port, host, u.pathname + u.search)).status).toBe(403);
  });

  it('the account scope still applies: another bucket is refused even with a valid signature', async () => {
    await storage.createBucket('otherbucket');
    await storage.putObject('otherbucket', 'x.txt', Buffer.from('nope'));
    const u = new URL(sign({ bucket: 'otherbucket', key: 'x.txt' }));
    expect((await get(port, host, u.pathname + u.search)).status).toBe(403);
  });

  it('rejects an expiry outside 1..604800 and hostile origins at signing time', () => {
    expect(() => sign({ expiresSec: 0 })).toThrow();
    expect(() => sign({ expiresSec: 604801 })).toThrow();
    expect(() => sign({ origin: 'http://evil.example/path?x=1' })).toThrow();
    expect(() => sign({ origin: 'file:///etc/passwd' })).toThrow();
  });
});
