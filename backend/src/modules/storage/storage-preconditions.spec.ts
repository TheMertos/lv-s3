import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service';
import { MalwareGate } from '../malware/malware-gate.service';
import type { MalwareScanner } from '../malware/malware-scanner';
import { PreconditionError, StorageService } from './storage.service';

/** Gate whose scan takes `delayMs`, widening the window between "check" and "rename". */
function slowGate(delayMs: number): MalwareGate {
  const scanner: MalwareScanner = {
    scan: async () => {
      await new Promise((r) => setTimeout(r, delayMs));
      return 'clean';
    },
  };
  return new MalwareGate(scanner, {
    record: jest.fn(),
  } as unknown as AuditService);
}

function service(root: string, gate: MalwareGate): StorageService {
  const config = {
    get: (key: string, d?: string) => (key === 'STORAGE_ROOT' ? root : d),
    getOrThrow: (key: string) => {
      throw new Error(`Missing config: ${key}`);
    },
  } as unknown as ConfigService;
  return new StorageService(config, gate);
}

describe('StorageService write preconditions and stored ETags', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-precond-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('serialises check and publish per key: of N concurrent If-None-Match:* writers exactly one wins', async () => {
    const s = service(root, slowGate(60));
    await s.createBucket('b');
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        s.putObjectFromStream(
          'b',
          'race.txt',
          Readable.from(Buffer.from(`writer ${i}`)),
          1024,
          undefined,
          { preconditions: { ifNoneMatchAny: true } },
        ),
      ),
    );
    const won = attempts.filter((a) => a.status === 'fulfilled');
    const lost = attempts.filter(
      (a) => a.status === 'rejected' && a.reason instanceof PreconditionError,
    );
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(4);
  });

  it('never reports a multipart ETag for a file that was replaced behind the sidecar (size/mtime binding)', async () => {
    const s = service(root, slowGate(0));
    await s.createBucket('b');
    const first = path.join(root, 'b', '.first.tmp');
    await fs.writeFile(first, Buffer.from('original bytes'));
    await s.publishWithPreconditions(
      'b',
      'obj.bin',
      first,
      undefined,
      undefined,
      'a'.repeat(32) + '-3',
    );
    expect((await s.getObjectInfo('b', 'obj.bin')).etag).toBe(
      'a'.repeat(32) + '-3',
    );

    // Replace the file on disk without going through the service: the sidecar still holds md5-3.
    const full = path.join(root, 'b', 'obj.bin');
    await fs.writeFile(full, Buffer.from('replaced with different content'));
    const info = await s.getObjectInfo('b', 'obj.bin');
    expect(info.etag).not.toContain('-3');
    expect(info.etag).toMatch(/^[0-9a-f]{32}$/);
  });

  it('keeps a reported ETag stable across reads while the file is unchanged', async () => {
    const s = service(root, slowGate(0));
    await s.createBucket('b');
    const tmp = path.join(root, 'b', '.t.tmp');
    await fs.writeFile(tmp, Buffer.from('stable'));
    await s.publishWithPreconditions(
      'b',
      'k.bin',
      tmp,
      undefined,
      undefined,
      'b'.repeat(32) + '-2',
    );
    const a = (await s.getObjectInfo('b', 'k.bin')).etag;
    const b = (await s.getObjectInfo('b', 'k.bin')).etag;
    expect(a).toBe(b);
    expect(a).toBe('b'.repeat(32) + '-2');
  });
});
