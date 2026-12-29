import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service';
import { MalwareGate } from '../malware/malware-gate.service';
import type { MalwareScanner } from '../malware/malware-scanner';
import { StorageService } from './storage.service';

function createService(root: string): StorageService {
  const scanner: MalwareScanner = { scan: async () => 'clean' };
  const gate = new MalwareGate(scanner, {
    record: jest.fn(),
  } as unknown as AuditService);
  const config = {
    get: (key: string, d?: string) => (key === 'STORAGE_ROOT' ? root : d),
    getOrThrow: () => {
      throw new Error('no key');
    },
  } as unknown as ConfigService;
  return new StorageService(config, gate);
}

/**
 * Literal copy of how release 0.2.0 reads a sidecar (backend/src/modules/storage/storage.service.ts@bc50375,
 * readObjectMeta). The rollback line of 0.3.0 is "start 0.2.0 on the migrated data": this must keep working.
 */
function readSidecarLike020(raw: string): Record<string, string> {
  const j = JSON.parse(raw) as Record<string, unknown>;
  const out: Record<string, string> = {};
  if (typeof j.contentType === 'string') out.contentType = j.contentType;
  if (typeof j.contentDisposition === 'string')
    out.contentDisposition = j.contentDisposition;
  if (typeof j.cacheControl === 'string') out.cacheControl = j.cacheControl;
  return out;
}

describe('Object metadata sidecar (0.3.0 fields, 0.2.0 compatibility)', () => {
  let root: string;
  let svc: StorageService;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-metacompat-'));
    svc = createService(root);
    await svc.createBucket('bkt');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const sidecar = (key: string) =>
    path.join(
      root,
      'bkt',
      '.lv-s3',
      'meta',
      `${createHash('sha256').update(key).digest('hex')}.json`,
    );

  it('round-trips the new fields', async () => {
    await svc.putObject('bkt', 'doc.txt', Buffer.from('x'), {
      contentType: 'text/plain',
      contentEncoding: 'gzip',
      contentLanguage: 'de',
      expires: 'Wed, 21 Oct 2026 07:28:00 GMT',
      userMeta: { owner: 'mert', ticket: '42' },
    });
    expect(await svc.readObjectMeta('bkt', 'doc.txt')).toEqual({
      contentType: 'text/plain',
      contentEncoding: 'gzip',
      contentLanguage: 'de',
      expires: 'Wed, 21 Oct 2026 07:28:00 GMT',
      userMeta: { owner: 'mert', ticket: '42' },
    });
  });

  it('an overwrite replaces ALL metadata, including user metadata', async () => {
    await svc.putObject('bkt', 'o.txt', Buffer.from('1'), {
      userMeta: { a: '1' },
      contentLanguage: 'de',
    });
    await svc.putObject('bkt', 'o.txt', Buffer.from('2'), {
      contentType: 'text/plain',
    });
    expect(await svc.readObjectMeta('bkt', 'o.txt')).toEqual({
      contentType: 'text/plain',
    });
  });

  it('strips aws-chunked from a stored Content-Encoding and drops malformed values', async () => {
    await svc.putObject('bkt', 'e.txt', Buffer.from('x'), {
      contentEncoding: 'aws-chunked, gzip',
      contentLanguage: 'de\r\nX-Injected: 1',
      expires: 'not a date',
      userMeta: { good: 'v', bad: 'a\r\nb' },
    });
    expect(await svc.readObjectMeta('bkt', 'e.txt')).toEqual({
      contentEncoding: 'gzip',
      userMeta: { good: 'v' },
    });
  });

  it('a 0.3.0 sidecar is still read correctly by the 0.2.0 reader (rollback keeps working)', async () => {
    await svc.putObject('bkt', 'rb.pdf', Buffer.from('%PDF-1.4'), {
      contentType: 'application/pdf',
      contentDisposition: 'inline; filename="rb.pdf"',
      cacheControl: 'public, max-age=60',
      contentEncoding: 'gzip',
      contentLanguage: 'de',
      expires: 'Wed, 21 Oct 2026 07:28:00 GMT',
      userMeta: { owner: 'mert' },
    });
    const raw = await fs.readFile(sidecar('rb.pdf'), 'utf8');
    expect(readSidecarLike020(raw)).toEqual({
      contentType: 'application/pdf',
      contentDisposition: 'inline; filename="rb.pdf"',
      cacheControl: 'public, max-age=60',
    });
  });

  it('a sidecar written by 0.2.0 (only the three old keys) is read by 0.3.0', async () => {
    await svc.putObject('bkt', 'old.pdf', Buffer.from('x'));
    await fs.mkdir(path.dirname(sidecar('old.pdf')), { recursive: true });
    await fs.writeFile(
      sidecar('old.pdf'),
      JSON.stringify({
        contentType: 'application/pdf',
        contentDisposition: 'inline',
        cacheControl: 'no-cache',
      }),
    );
    expect(await svc.readObjectMeta('bkt', 'old.pdf')).toEqual({
      contentType: 'application/pdf',
      contentDisposition: 'inline',
      cacheControl: 'no-cache',
    });
  });

  it('a hand-edited sidecar cannot smuggle an unsafe header value into a response', async () => {
    await svc.putObject('bkt', 'h.txt', Buffer.from('x'));
    await fs.mkdir(path.dirname(sidecar('h.txt')), { recursive: true });
    await fs.writeFile(
      sidecar('h.txt'),
      JSON.stringify({
        contentLanguage: 'de\r\nSet-Cookie: x=1',
        userMeta: { evil: 'a\r\nSet-Cookie: x=1', ok: 'fine' },
      }),
    );
    expect(await svc.readObjectMeta('bkt', 'h.txt')).toEqual({
      userMeta: { ok: 'fine' },
    });
  });
});
