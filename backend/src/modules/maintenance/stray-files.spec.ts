import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { cleanupStrayFiles, isLvS3TempName } from './stray-files';

const HOUR = 3_600_000;

describe('isLvS3TempName', () => {
  it.each([
    '.report.pdf.lv-s3-upload-0123456789abcdef0123456789abcdef.tmp',
    '.a.lv-s3-sealed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp',
    '.x.y.z.lv-s3-copy-ffffffffffffffffffffffffffffffff.tmp',
    '.名前.lv-s3-upload-0123456789abcdef0123456789abcdef.tmp',
  ])('recognises our own temp file %s', (n) => {
    expect(isLvS3TempName(n)).toBe(true);
  });

  it.each([
    'report.pdf',
    '.report.pdf',
    'report.tmp',
    '.report.lv-s3-upload.tmp', // no token
    '.report.lv-s3-upload-XYZ.tmp', // token not hex
    '.report.lv-s3-upload-0123456789abcdef0123456789abcdef', // no .tmp
    'lv-s3-upload-0123456789abcdef0123456789abcdef.tmp', // not hidden
    '.lv-s3-bucket.json',
    '..lv-s3-upload-0123456789abcdef0123456789abcdef.tmp',
  ])('does not claim a user file or other name: %s', (n) => {
    expect(isLvS3TempName(n)).toBe(false);
  });
});

describe('cleanupStrayFiles', () => {
  let root: string;
  const tmpName = (base: string, token = '0123456789abcdef0123456789abcdef') =>
    `.${base}.lv-s3-upload-${token}.tmp`;
  const touch = async (p: string, ageMs: number, body = 'x') => {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, body);
    const t = new Date(Date.now() - ageMs);
    await fs.utimes(p, t, t);
  };
  const exists = (p: string) =>
    fs.stat(p).then(
      () => true,
      () => false,
    );

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-stray-'));
    await fs.mkdir(path.join(root, 'bkt'), { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('removes an old temp file in a nested key directory', async () => {
    const f = path.join(root, 'bkt', 'a', 'b', tmpName('deep.bin'));
    await touch(f, 30 * HOUR);
    const r = await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(f)).toBe(false);
    expect(r.removed).toBe(1);
  });

  it('keeps a temp file that may still be being written (young)', async () => {
    const f = path.join(root, 'bkt', tmpName('live.bin'));
    await touch(f, 10 * 60_000);
    const r = await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(f)).toBe(true);
    expect(r.removed).toBe(0);
  });

  it('NEVER removes a user object, however old, even one that looks like a temp name without a valid token', async () => {
    const keep = [
      path.join(root, 'bkt', 'report.pdf'),
      path.join(root, 'bkt', '.hidden-user-file'),
      path.join(root, 'bkt', '.report.lv-s3-upload.tmp'),
      path.join(root, 'bkt', '.report.lv-s3-upload-NOTHEX.tmp'),
      path.join(root, 'bkt', 'x.tmp'),
    ];
    for (const k of keep) await touch(k, 400 * 24 * HOUR);
    const r = await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    for (const k of keep) expect(await exists(k)).toBe(true);
    expect(r.removed).toBe(0);
  });

  it('never touches bucket metadata or the sidecar folder', async () => {
    const meta = path.join(root, 'bkt', '.lv-s3-bucket.json');
    const side = path.join(root, 'bkt', '.lv-s3', 'meta', 'abc.json');
    await touch(meta, 400 * 24 * HOUR, '{}');
    await touch(side, 400 * 24 * HOUR, '{}');
    await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(meta)).toBe(true);
    expect(await exists(side)).toBe(true);
  });

  it('does not follow a symlink out of the storage root', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-outside-'));
    const victim = path.join(outside, tmpName('victim.bin'));
    await touch(victim, 400 * 24 * HOUR);
    await fs.symlink(outside, path.join(root, 'bkt', 'escape'));
    await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(victim)).toBe(true);
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('a symlink with a temp-like name is left alone and its target survives', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-outside-'));
    const target = path.join(outside, 'precious.bin');
    await touch(target, 400 * 24 * HOUR, 'do not delete');
    const link = path.join(root, 'bkt', tmpName('linked.bin'));
    await fs.symlink(target, link);
    // age the link itself too: a young link would be skipped by the age floor and prove nothing
    const old = new Date(Date.now() - 400 * 24 * HOUR);
    await fs.lutimes(link, old, old);
    const res = await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(target)).toBe(true);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(res.removed).toBe(0);
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('a stale temp-named file inside the sidecar folder is not walked or removed', async () => {
    const inside = path.join(
      root,
      'bkt',
      '.lv-s3',
      'meta',
      tmpName('meta.json'),
    );
    await touch(inside, 400 * 24 * HOUR, '{}');
    const res = await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(inside)).toBe(true);
    expect(res.removed).toBe(0);
  });

  it('does not remove a directory that merely has a temp-like name', async () => {
    const dir = path.join(root, 'bkt', tmpName('dir'));
    await fs.mkdir(dir, { recursive: true });
    await touch(path.join(dir, 'inside.txt'), 400 * 24 * HOUR);
    await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(path.join(dir, 'inside.txt'))).toBe(true);
  });

  it('removes orphan multipart directories (no database row) once old, keeps those of known uploads and young ones', async () => {
    const mp = path.join(root, '.lv-s3', 'multipart');
    await touch(path.join(mp, 'orphan-old', '1.part'), 30 * HOUR);
    await touch(path.join(mp, 'orphan-young', '1.part'), 60_000);
    await touch(path.join(mp, 'known-old', '1.part'), 30 * HOUR);
    // Creating a file refreshes its directory's mtime, and a directory modified just now counts as active
    // (that is the conservative behaviour wanted in production), so age the directories too.
    for (const d of ['orphan-old', 'known-old']) {
      const t = new Date(Date.now() - 30 * HOUR);
      await fs.utimes(path.join(mp, d), t, t);
    }
    const r = await cleanupStrayFiles(root, {
      maxAgeMs: 24 * HOUR,
      isKnownUpload: (id) => id === 'known-old',
    });
    expect(await exists(path.join(mp, 'orphan-old'))).toBe(false);
    expect(await exists(path.join(mp, 'orphan-young'))).toBe(true);
    expect(await exists(path.join(mp, 'known-old'))).toBe(true);
    expect(r.removedDirs).toBe(1);
  });

  it('a directory counts as young if ANY file in it is young (an upload that is still receiving parts)', async () => {
    const mp = path.join(root, '.lv-s3', 'multipart');
    await touch(path.join(mp, 'busy', '1.part'), 30 * HOUR);
    await touch(path.join(mp, 'busy', '2.part'), 1000);
    await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(await exists(path.join(mp, 'busy', '1.part'))).toBe(true);
  });

  it('is safe to run twice and reports nothing the second time', async () => {
    await touch(path.join(root, 'bkt', tmpName('once.bin')), 30 * HOUR);
    await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    const again = await cleanupStrayFiles(root, { maxAgeMs: 24 * HOUR });
    expect(again.removed).toBe(0);
  });

  it('tolerates a missing storage root', async () => {
    const r = await cleanupStrayFiles(path.join(root, 'nope'), {
      maxAgeMs: HOUR,
    });
    expect(r.removed).toBe(0);
  });
});
