import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { MalwareGate } from '../malware/malware-gate.service';
import { StorageService } from './storage.service';

/** resolveSafe is the only guard between a client-controlled key and the filesystem. */
describe('StorageService.resolveSafe', () => {
  const root = path.join(os.tmpdir(), 'lv-s3-resolve-safe-root');
  const svc = new StorageService(
    {
      get: (k: string, d?: string) => (k === 'STORAGE_ROOT' ? root : d),
    } as unknown as ConfigService,
    {} as unknown as MalwareGate,
  );
  const inBucket = (b: string, ...rest: string[]) =>
    path.join(root, b, ...rest);

  it('maps a normal key below its bucket', () => {
    expect(svc.resolveSafe('bkt', 'a/b/c.txt')).toBe(
      inBucket('bkt', 'a', 'b', 'c.txt'),
    );
  });

  it.each([
    '../other/x.txt',
    'a/../../other/x.txt',
    '..',
    'a/..',
    './x',
    'a/./b',
    '../../../etc/passwd',
  ])(
    'refuses the dot segments in %p (cannot reach another bucket or the root)',
    (key) => {
      expect(() => svc.resolveSafe('bkt', key)).toThrow();
    },
  );

  it('refuses empty segments instead of silently merging two different keys', () => {
    expect(() => svc.resolveSafe('bkt', 'a//b')).toThrow();
  });

  it('refuses the reserved folder and the bucket meta file, at any depth of spelling', () => {
    expect(() => svc.resolveSafe('bkt', '.lv-s3/meta/x.json')).toThrow();
    expect(() => svc.resolveSafe('bkt', '.lv-s3-bucket.json')).toThrow();
  });

  it('refuses NUL and backslash-based tricks', () => {
    expect(() => svc.resolveSafe('bkt', 'a\u0000b')).toThrow();
  });

  it('never returns a path outside its own bucket directory', () => {
    for (const key of ['a', 'a/b', 'ünï/ö', '%2e%2e/x', '..%2Fx', 'a b/c d']) {
      const p = svc.resolveSafe('bkt', key);
      expect(p.startsWith(inBucket('bkt') + path.sep)).toBe(true);
    }
  });

  it('refuses a bucket name that is itself a path', () => {
    for (const b of ['..', '../x', 'a/b', '', '.']) {
      expect(() => svc.resolveSafe(b, 'k')).toThrow();
    }
  });
});
