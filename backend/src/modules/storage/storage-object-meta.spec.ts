import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service';
import { MalwareGate } from '../malware/malware-gate.service';
import type { MalwareScanner } from '../malware/malware-scanner';
import { StorageService } from './storage.service';

const MASTER =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createService(root: string): StorageService {
  const scanner: MalwareScanner = { scan: async () => 'clean' };
  const gate = new MalwareGate(scanner, {
    record: jest.fn(),
  } as unknown as AuditService);
  const config = {
    get: (key: string, d?: string) => (key === 'STORAGE_ROOT' ? root : d),
    getOrThrow: (key: string) => {
      if (key === 'MASTER_ENCRYPTION_KEY') return MASTER;
      throw new Error(`Missing config: ${key}`);
    },
  } as ConfigService;
  return new StorageService(config, gate);
}

async function read(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}

describe('StorageService object metadata, ETag and ranges', () => {
  let root: string;
  let svc: StorageService;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-meta-'));
    svc = createService(root);
    await svc.createBucket('bkt');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('round-trips metadata, replaces it on overwrite and clears it when empty', async () => {
    await svc.putObject('bkt', 'a/b.pdf', Buffer.from('x'), {
      contentType: 'application/pdf',
      cacheControl: 'max-age=5',
    });
    expect(await svc.readObjectMeta('bkt', 'a/b.pdf')).toEqual({
      contentType: 'application/pdf',
      cacheControl: 'max-age=5',
    });
    await svc.putObject('bkt', 'a/b.pdf', Buffer.from('y'));
    expect(await svc.readObjectMeta('bkt', 'a/b.pdf')).toEqual({});
  });

  it('stores nothing but a hashed sidecar file inside the hidden folder, never listed', async () => {
    await svc.putObject('bkt', 'k.txt', Buffer.from('x'), {
      contentType: 'text/plain',
    });
    const digest = createHash('sha256').update('k.txt').digest('hex');
    await expect(
      fs.stat(path.join(root, 'bkt', '.lv-s3', 'meta', `${digest}.json`)),
    ).resolves.toBeDefined();
    const listed = await svc.listObjects('bkt', {});
    expect(listed.objects.map((o) => o.key)).toEqual(['k.txt']);
    expect(await svc.isBucketEmpty('bkt')).toBe(false);
    await svc.deleteObject('bkt', 'k.txt');
    expect(await svc.isBucketEmpty('bkt')).toBe(true);
    await expect(
      fs.stat(path.join(root, 'bkt', '.lv-s3', 'meta', `${digest}.json`)),
    ).rejects.toThrow();
  });

  it('objects that were stored before this feature (no sidecar) read as empty metadata', async () => {
    await fs.writeFile(path.join(root, 'bkt', 'legacy.bin'), 'old');
    expect(await svc.readObjectMeta('bkt', 'legacy.bin')).toEqual({});
    const info = await svc.getObjectInfo('bkt', 'legacy.bin');
    expect(info.size).toBe(3);
    expect(info.etag).toBe(createHash('md5').update('old').digest('hex'));
  });

  it('reads the content-type sidecar of the 0.1.5-patched image as a fallback', async () => {
    const digest = createHash('sha256').update('p.pdf').digest('hex');
    await fs.mkdir(path.join(root, 'bkt', '.lv-s3', 'content-type'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(root, 'bkt', '.lv-s3', 'content-type', digest),
      'application/pdf',
    );
    await fs.writeFile(path.join(root, 'bkt', 'p.pdf'), '%PDF-');
    expect(await svc.readObjectMeta('bkt', 'p.pdf')).toEqual({
      contentType: 'application/pdf',
    });
  });

  it('ignores a corrupt sidecar instead of failing the request', async () => {
    await svc.putObject('bkt', 'c.txt', Buffer.from('x'), {
      contentType: 'text/plain',
    });
    const digest = createHash('sha256').update('c.txt').digest('hex');
    await fs.writeFile(
      path.join(root, 'bkt', '.lv-s3', 'meta', `${digest}.json`),
      '{not json',
    );
    expect(await svc.readObjectMeta('bkt', 'c.txt')).toEqual({});
  });

  it('keeps multipart metadata pending until taken, and discards it on abort', async () => {
    await svc.setPendingUploadMeta('bkt', 'abc123', {
      contentType: 'video/mp4',
    });
    expect(await svc.takePendingUploadMeta('bkt', 'abc123')).toEqual({
      contentType: 'video/mp4',
    });
    expect(await svc.takePendingUploadMeta('bkt', 'abc123')).toEqual({});
    await svc.setPendingUploadMeta('bkt', 'def456', {
      contentType: 'video/mp4',
    });
    await svc.discardPendingUploadMeta('bkt', 'def456');
    expect(await svc.takePendingUploadMeta('bkt', 'def456')).toEqual({});
  });

  it('refuses path-like upload ids (no traversal through the id)', async () => {
    await svc.setPendingUploadMeta('bkt', '../../evil', {
      contentType: 'text/plain',
    });
    await expect(fs.stat(path.join(root, 'evil.json'))).rejects.toThrow();
    expect(await svc.takePendingUploadMeta('bkt', '../../evil')).toEqual({});
  });

  it('reserved keys can neither carry nor read metadata', async () => {
    await expect(
      svc.writeObjectMeta('bkt', '.lv-s3/meta/x', { contentType: 'a/b' }),
    ).rejects.toThrow();
  });

  it('ETag is the MD5 of the content and changes with the content even for the same size and path', async () => {
    await svc.putObject('bkt', 'e.txt', Buffer.from('aaaa'));
    const a = (await svc.getObjectInfo('bkt', 'e.txt')).etag;
    expect(a).toBe(createHash('md5').update('aaaa').digest('hex'));
    await new Promise((r) => setTimeout(r, 15));
    await svc.putObject('bkt', 'e.txt', Buffer.from('bbbb'));
    expect((await svc.getObjectInfo('bkt', 'e.txt')).etag).toBe(
      createHash('md5').update('bbbb').digest('hex'),
    );
  });

  it('streams exactly the requested byte range, plain and sealed', async () => {
    const payload = Buffer.from(
      Array.from({ length: 5000 }, (_, i) => i % 251),
    );
    await svc.putObject('bkt', 'r.bin', payload);
    const plain = await svc.getObjectStream('bkt', 'r.bin', {
      start: 100,
      end: 4199,
    });
    expect((await read(plain.stream)).equals(payload.subarray(100, 4200))).toBe(
      true,
    );

    await svc.createBucket('sealed', { encryptAtRest: true });
    await svc.putObject('sealed', 'r.bin', payload);
    const sealed = await svc.getObjectStream('sealed', 'r.bin', {
      start: 100,
      end: 4199,
    });
    expect(
      (await read(sealed.stream)).equals(payload.subarray(100, 4200)),
    ).toBe(true);
    const tail = await svc.getObjectStream('sealed', 'r.bin', {
      start: 4990,
      end: 4999,
    });
    expect((await read(tail.stream)).equals(payload.subarray(4990))).toBe(true);
    const info = await svc.getObjectInfo('sealed', 'r.bin');
    expect(info.size).toBe(5000);
  });

  it('peeks the first bytes of plaintext objects only', async () => {
    await svc.putObject('bkt', 'p.bin', Buffer.from('%PDF-1.4 rest'));
    expect((await svc.peekObjectPrefix('bkt', 'p.bin', 5))?.toString()).toBe(
      '%PDF-',
    );
    await svc.createBucket('sealed2', { encryptAtRest: true });
    await svc.putObject('sealed2', 'p.bin', Buffer.from('%PDF-1.4 rest'));
    expect(await svc.peekObjectPrefix('sealed2', 'p.bin', 5)).toBeUndefined();
  });
});
