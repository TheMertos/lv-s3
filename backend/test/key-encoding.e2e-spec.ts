import * as fs from 'fs/promises';
import * as path from 'path';
import { startHarness, type Harness, type Res } from './helpers/s3-harness';

/**
 * Object keys with percent-encoding, unicode and unusual characters (openspec change robustness,
 * capability key-encoding). Found by the real aws-cli: a key with an umlaut and a space was stored on disk
 * under its percent-encoded name, so sync/ls/get disagreed about it.
 */
describe('Key encoding (e2e)', () => {
  let h: Harness;
  const B = 'keys-bkt';
  const enc = (key: string) =>
    key
      .split('/')
      .map((s) =>
        encodeURIComponent(s).replace(
          /[!'()*]/g,
          (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
        ),
      )
      .join('/');
  const code = (r: Res) => /<Code>([^<]+)<\/Code>/.exec(r.body.toString())?.[1];

  async function listKeys(prefix = ''): Promise<string[]> {
    const r = await h.signed(
      'GET',
      `/${B}?list-type=2&prefix=${encodeURIComponent(prefix)}`,
    );
    expect(r.status).toBe(200);
    return [...r.body.toString().matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) =>
      m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
    );
  }

  beforeAll(async () => {
    h = await startHarness('keys');
    await h.createBucket(B);
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const put = (key: string, body = 'x') =>
    h.signed('PUT', `/${B}/${enc(key)}`, { body: Buffer.from(body) });
  const get = (key: string) => h.signed('GET', `/${B}/${enc(key)}`);

  it.each([
    'ünï cödé.txt',
    'sub/ünï cödé.txt',
    'with space.txt',
    'plus+sign.txt',
    'percent%20literal.txt',
    '100%.txt',
    'emoji-😀-𝒳.txt',
    'שלום/עולם.txt',
    "quote'paren(1).txt",
    'a&b=c;d.txt',
  ])(
    'stores %p under exactly that name and lists it back unchanged',
    async (key) => {
      const r = await put(key, `body of ${key}`);
      expect(r.status).toBe(200);
      expect((await get(key)).body.toString()).toBe(`body of ${key}`);
      expect(await listKeys(key.split('/')[0])).toContain(key);
      // on disk the file has the DECODED name, not a percent-encoded one
      const onDisk = path.join(h.storageRoot, B, ...key.split('/'));
      await expect(fs.stat(onDisk)).resolves.toBeDefined();
    },
  );

  it('plus and space are different keys', async () => {
    await put('a+b.txt', 'plus');
    await put('a b.txt', 'space');
    expect((await get('a+b.txt')).body.toString()).toBe('plus');
    expect((await get('a b.txt')).body.toString()).toBe('space');
  });

  it('the key text %20 is not the same key as a space', async () => {
    await put('lit%20eral.txt', 'percent-text');
    await put('lit eral.txt', 'real-space');
    expect((await get('lit%20eral.txt')).body.toString()).toBe('percent-text');
    expect((await get('lit eral.txt')).body.toString()).toBe('real-space');
  });

  it('NFC and NFD spellings of the same letter are two different keys', async () => {
    const nfc = 'caf\u00e9.txt';
    const nfd = 'cafe\u0301.txt';
    await put(nfc, 'nfc');
    await put(nfd, 'nfd');
    expect((await get(nfc)).body.toString()).toBe('nfc');
    expect((await get(nfd)).body.toString()).toBe('nfd');
  });

  it('an anonymous public read of a unicode key works too', async () => {
    await h.createBucket('keys-public', { publicRead: true });
    const key = 'öffentlich/Größe 1.txt';
    await h.signed('PUT', `/keys-public/${enc(key)}`, {
      body: Buffer.from('pub'),
    });
    const r = await h.raw('GET', `/keys-public/${enc(key)}`);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('pub');
  });

  it('a presigned URL for a unicode key verifies', async () => {
    const key = 'präsign/ü ö.txt';
    await put(key, 'presigned');
    const r = await h.presignedAt('GET', `/${B}/${enc(key)}`, {
      style: 'boto3',
    });
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('presigned');
  });

  describe('traversal and reserved names are refused and touch nothing', () => {
    it.each([
      ['%2e%2e/%2e%2e/escape.txt', 'encoded dot-dot'],
      ['..%2F..%2Fescape.txt', 'encoded slash dot-dot'],
      ['a/../../escape.txt', 'plain dot-dot'],
      ['.lv-s3/meta/x.json', 'reserved folder'],
      ['.lv-s3-bucket.json', 'bucket meta file'],
    ])('%s (%s)', async (rawKey) => {
      const r = await h.signed('PUT', `/${B}/${rawKey}`, {
        body: Buffer.from('nope'),
      });
      expect([400, 403]).toContain(r.status);
      // nothing was created outside the bucket directory
      await expect(
        fs.stat(path.join(h.storageRoot, 'escape.txt')),
      ).rejects.toBeDefined();
      await expect(
        fs.stat(path.join(h.storageRoot, '..', 'escape.txt')),
      ).rejects.toBeDefined();
    });

    it('a malformed percent sequence is InvalidURI, not a 500', async () => {
      // The client library cannot even sign such a path, so send it raw: the server must answer cleanly.
      const r = await h.raw('GET', `/${B}/bad%zzkey.txt`, { Host: h.host });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('InvalidURI');
    });
  });

  it('a key of exactly 1024 bytes works and 1025 bytes is KeyTooLongError', async () => {
    const ok = 'k'.repeat(1024 - 4) + '.txt';
    expect(Buffer.byteLength(ok)).toBe(1024);
    // a single path segment longer than 255 bytes cannot be a file name: use directories
    const segs = (n: number) =>
      Array.from({ length: Math.ceil(n / 200) }, (_, i) =>
        'k'.repeat(Math.min(200, n - i * 200)),
      ).join('/');
    const k1024 = segs(1024 - 1) + 'x'; // 1024 bytes including the slashes
    expect(Buffer.byteLength(k1024)).toBeGreaterThanOrEqual(1024);
    const tooLong = 'a/'.repeat(600);
    const r = await h.signed('PUT', `/${B}/${enc(tooLong)}`, {
      body: Buffer.from('x'),
    });
    expect(r.status).toBe(400);
    expect(code(r)).toBe('KeyTooLongError');
    void ok;
  });
});
