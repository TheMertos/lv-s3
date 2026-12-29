import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as request from 'supertest';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AdminAppModule } from '../../src/admin-app.module';
import { S3AppModule } from '../../src/s3-app.module';
import { StorageService } from '../../src/modules/storage/storage.service';
import { s3CorsOptionsDelegate } from '../../src/modules/s3-api/s3-cors';
import { presignQuery, signS3Request } from './sigv4-s3-sign';

export type Res = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** true when the server closed the connection before the declared body was complete (aborted response). */
  aborted?: boolean;
};

export type Harness = {
  adminApp: INestApplication;
  s3App: INestApplication;
  jwt: string;
  ak: string;
  sk: string;
  host: string;
  port: number;
  storageRoot: string;
  raw: (
    method: string,
    p: string,
    headers?: Record<string, string>,
    body?: Buffer,
  ) => Promise<Res>;
  signed: (
    method: 'GET' | 'PUT' | 'HEAD' | 'POST' | 'DELETE',
    p: string,
    opts?: {
      body?: Buffer;
      contentType?: string;
      headers?: Record<string, string>;
    },
  ) => Promise<Res>;
  presignedAt: (
    method: 'GET' | 'HEAD',
    p: string,
    opts?: {
      signedAt?: Date;
      expires?: number;
      expiresRaw?: string;
      extra?: Record<string, string>;
      style?: 'js' | 'boto3';
      querySha256?: string;
    },
  ) => Promise<Res>;
  createBucket: (
    name: string,
    opts?: { publicRead?: boolean; encryptAtRest?: boolean },
  ) => Promise<void>;
  close: () => Promise<void>;
};

const PASS = 'E2eHarnessPassw0rd!Long';

/**
 * Boots the admin and S3 apps on a scratch DB and storage root and returns helpers that talk
 * to the S3 port over real HTTP. `tag` keeps parallel spec files apart.
 */
export async function startHarness(
  tag: string,
  env: Record<string, string> = {},
): Promise<Harness> {
  const root = path.join(os.tmpdir(), `lv-s3-e2e-${tag}-storage`);
  const db = path.join(os.tmpdir(), `lv-s3-e2e-${tag}.sqlite`);
  Object.assign(process.env, {
    DATABASE_PATH: db,
    STORAGE_ROOT: root,
    TYPEORM_SYNC: 'true',
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: 'test-access-secret-min-32-characters!',
    MASTER_ENCRYPTION_KEY:
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ADMIN_BOOTSTRAP_USERNAME: 'admin',
    ADMIN_BOOTSTRAP_PASSWORD: PASS,
    ADMIN_THROTTLE_LIMIT: '10000',
    ADMIN_THROTTLE_TTL_MS: '60000',
    S3_THROTTLE_LIMIT: '100000',
    S3_THROTTLE_TTL_MS: '60000',
    BROWSER_REDIRECT_URL: '',
    ...env,
  });
  await fs.rm(db, { force: true });
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(root, { recursive: true });

  const fixture = await Test.createTestingModule({
    imports: [AdminAppModule],
  }).compile();
  const adminApp = fixture.createNestApplication();
  adminApp.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await adminApp.init();
  const s3App = await NestFactory.create(S3AppModule, { bodyParser: false });
  s3App.enableCors(
    s3CorsOptionsDelegate(s3App.get(StorageService), ['https://corenty.com']),
  );
  await s3App.init();
  await s3App.listen(0, '127.0.0.1');
  const port = (s3App.getHttpServer().address() as { port: number }).port;
  const host = `127.0.0.1:${port}`;

  const login = await request(adminApp.getHttpServer())
    .post('/auth/login')
    .send({ username: 'admin', password: PASS })
    .expect(200);
  const jwt = login.body.accessToken as string;
  const creds = await request(adminApp.getHttpServer())
    .get('/auth/s3-credentials')
    .set('Authorization', `Bearer ${jwt}`)
    .expect(200);
  const ak = creds.body.accessKey as string;
  const sk = creds.body.secretKey as string;

  const raw: Harness['raw'] = (method, p, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { hostname: '127.0.0.1', port, path: p, method, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
          // the server destroyed the socket mid-body (e.g. an integrity failure while streaming)
          res.on('aborted', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
              aborted: true,
            }),
          );
        },
      );
      // The server destroys the socket (no response at all) when a sealed object fails its integrity check
      // before the first byte: report that as an aborted response instead of rejecting.
      r.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'ECONNRESET' || /socket hang up/i.test(e.message)) {
          resolve({
            status: 0,
            headers: {},
            body: Buffer.alloc(0),
            aborted: true,
          });
        } else {
          reject(e);
        }
      });
      if (body?.length) r.write(body);
      r.end();
    });

  const signed: Harness['signed'] = (method, p, opts = {}) => {
    const body = opts.body ?? Buffer.alloc(0);
    const h = signS3Request({
      method,
      host,
      path: p,
      body,
      accessKeyId: ak,
      secretAccessKey: sk,
      contentType: opts.contentType,
      extraHeaders: opts.headers,
    });
    delete h.Host;
    delete h.host;
    return raw(method, p, h, body);
  };

  const presignedAt: Harness['presignedAt'] = (method, p, opts = {}) => {
    const q = presignQuery({
      method,
      host,
      path: p,
      accessKeyId: ak,
      secretAccessKey: sk,
      extraQuery: opts.extra,
      expires: opts.expires,
      expiresRaw: opts.expiresRaw,
      signedAt: opts.signedAt,
      style: opts.style,
      querySha256: opts.querySha256,
    });
    return raw(method, `${p}?${q}`, { Host: host });
  };

  const createBucket: Harness['createBucket'] = async (name, opts = {}) => {
    await request(adminApp.getHttpServer())
      .post('/buckets')
      .set('Authorization', `Bearer ${jwt}`)
      .send({
        name,
        ...(opts.encryptAtRest ? { encryptAtRest: true } : {}),
      })
      .expect(201);
    if (opts.publicRead) {
      await request(adminApp.getHttpServer())
        .put(`/buckets/${name}/visibility`)
        .set('Authorization', `Bearer ${jwt}`)
        .send({ publicRead: true })
        .expect(200);
    }
  };

  return {
    adminApp,
    s3App,
    jwt,
    ak,
    sk,
    host,
    port,
    storageRoot: root,
    raw,
    signed,
    presignedAt,
    createBucket,
    close: async () => {
      await adminApp.close();
      await s3App.close();
      await fs.rm(db, { force: true });
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
