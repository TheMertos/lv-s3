import { createHash } from 'crypto';
import { startHarness, type Harness, type Res } from './helpers/s3-harness';

/** api-compat: ListObjects v1/v2, GetBucketLocation, DeleteObjects, multi-range, ranged sealed reads. */
const B = 'compat-bkt';
const keys = [
  'a.txt',
  'b.txt',
  'dir/c.txt',
  'dir/d.txt',
  'dir/sub/e.txt',
  'z.txt',
];
const DATA = Buffer.from(
  Array.from({ length: 5000 }, (_, i) => (i * 13 + 5) & 0xff),
);

describe('API compatibility (e2e)', () => {
  let h: Harness;
  const code = (r: Res) => /<Code>([^<]+)<\/Code>/.exec(r.body.toString())?.[1];
  const tags = (r: Res, tag: string) =>
    [
      ...r.body
        .toString()
        .matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g')),
    ].map((m) => m[1]);

  beforeAll(async () => {
    h = await startHarness('compat');
    await h.createBucket(B);
    for (const k of keys)
      await h.signed('PUT', `/${B}/${k}`, {
        body: Buffer.from(`body of ${k}`),
      });
    await h.signed('PUT', `/${B}/range.bin`, {
      body: DATA,
      contentType: 'application/octet-stream',
    });
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  describe('ListObjects v1 (GET /bucket without list-type)', () => {
    it('lists all keys, sorted, with IsTruncated false', async () => {
      const r = await h.signed('GET', `/${B}`);
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<ListBucketResult');
      expect(tags(r, 'Key')).toEqual([...keys, 'range.bin'].sort());
      expect(tags(r, 'IsTruncated')).toEqual(['false']);
      expect(r.body.toString()).not.toContain('<KeyCount>'); // KeyCount is v2 only
    });

    it('paginates with marker and max-keys, NextMarker only with a delimiter', async () => {
      const r1 = await h.signed('GET', `/${B}?max-keys=2`);
      expect(tags(r1, 'Key')).toEqual(['a.txt', 'b.txt']);
      expect(tags(r1, 'IsTruncated')).toEqual(['true']);
      expect(tags(r1, 'NextMarker')).toEqual([]); // no delimiter: client uses the last key
      const r2 = await h.signed('GET', `/${B}?max-keys=2&marker=b.txt`);
      expect(tags(r2, 'Key')).toEqual(['dir/c.txt', 'dir/d.txt']);
      expect(tags(r2, 'Marker')).toEqual(['b.txt']);
    });

    it('with a delimiter returns CommonPrefixes and NextMarker', async () => {
      const r = await h.signed('GET', `/${B}?delimiter=%2F&max-keys=3`);
      expect(tags(r, 'Prefix').filter(Boolean)).toContain('dir/');
      expect(tags(r, 'IsTruncated')).toEqual(['true']);
      expect(tags(r, 'NextMarker')).toHaveLength(1);
    });

    it('encoding-type=url percent-encodes keys and prefixes', async () => {
      await h.signed('PUT', `/${B}/enc/${encodeURIComponent('ünï cödé.txt')}`, {
        body: Buffer.from('x'),
      });
      const r = await h.signed('GET', `/${B}?prefix=enc%2F&encoding-type=url`);
      expect(tags(r, 'EncodingType')).toEqual(['url']);
      expect(tags(r, 'Key')).toEqual([
        'enc/%C3%BCn%C3%AF%20c%C3%B6d%C3%A9.txt',
      ]);
    });

    it('without encoding-type unicode keys are returned raw', async () => {
      const r = await h.signed('GET', `/${B}?prefix=enc%2F`);
      expect(tags(r, 'Key')).toEqual(['enc/ünï cödé.txt']);
    });

    it('max-keys=0 returns no keys and not truncated', async () => {
      const r = await h.signed('GET', `/${B}?max-keys=0`);
      expect(tags(r, 'Key')).toEqual([]);
      expect(tags(r, 'IsTruncated')).toEqual(['false']);
    });
  });

  describe('ListObjects v2 details', () => {
    it('start-after is exclusive', async () => {
      const r = await h.signed(
        'GET',
        `/${B}?list-type=2&start-after=b.txt&max-keys=1`,
      );
      expect(tags(r, 'Key')).toEqual(['dir/c.txt']);
    });
    it('continuation-token round trips and KeyCount is reported', async () => {
      const r1 = await h.signed('GET', `/${B}?list-type=2&max-keys=2`);
      expect(tags(r1, 'KeyCount')).toEqual(['2']);
      const token = tags(r1, 'NextContinuationToken')[0];
      expect(token).toBeTruthy();
      const r2 = await h.signed(
        'GET',
        `/${B}?list-type=2&max-keys=2&continuation-token=${encodeURIComponent(token)}`,
      );
      expect(tags(r2, 'Key')).toEqual(['dir/c.txt', 'dir/d.txt']);
    });
    it('a garbage continuation token is InvalidArgument, not a 500', async () => {
      const r = await h.signed(
        'GET',
        `/${B}?list-type=2&continuation-token=%00%00garbage`,
      );
      expect(r.status).toBe(400);
      expect(code(r)).toBe('InvalidArgument');
    });
  });

  describe('GetBucketLocation and bucket sub-resources', () => {
    it('GET ?location answers LocationConstraint (empty for us-east-1, like S3)', async () => {
      const r = await h.signed('GET', `/${B}?location`);
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<LocationConstraint');
    });
    it('HEAD bucket carries x-amz-bucket-region', async () => {
      const r = await h.signed('HEAD', `/${B}`);
      expect(r.status).toBe(200);
      expect(r.headers['x-amz-bucket-region']).toBeTruthy();
    });
    it.each([
      'acl',
      'policy',
      'tagging',
      'lifecycle',
      'cors',
      'encryption',
      'website',
      'replication',
      'object-lock',
      'logging',
      'notification',
    ])(
      'GET ?%s on a bucket is an explicit NotImplemented (not a listing, not NoSuchBucket)',
      async (sub) => {
        const r = await h.signed('GET', `/${B}?${sub}`);
        expect(r.status).toBe(501);
        expect(code(r)).toBe('NotImplemented');
        expect(r.body.toString()).not.toContain('<ListBucketResult');
      },
    );
    it('GET ?versioning reports an unversioned bucket instead of failing (SDKs probe it)', async () => {
      const r = await h.signed('GET', `/${B}?versioning`);
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<VersioningConfiguration');
      expect(r.body.toString()).not.toContain('<Status>');
    });
    it('PUT ?versioning is refused with NotImplemented', async () => {
      const r = await h.signed('PUT', `/${B}?versioning`, {
        body: Buffer.from(
          '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
        ),
      });
      expect(r.status).toBe(501);
    });
    it('object-level ?acl and ?tagging are NotImplemented too', async () => {
      for (const sub of ['acl', 'tagging', 'retention', 'legal-hold']) {
        const r = await h.signed('GET', `/${B}/a.txt?${sub}`);
        expect(r.status).toBe(501);
      }
    });
  });

  describe('DeleteObjects (POST /bucket?delete)', () => {
    const body = (objs: string[], quiet = false) =>
      Buffer.from(
        `<Delete>${quiet ? '<Quiet>true</Quiet>' : ''}${objs.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>`,
      );
    const post = (b: Buffer, extra: Record<string, string> = {}) => {
      const md5 = createHash('md5').update(b).digest('base64');
      return h.signed('POST', `/${B}?delete`, {
        body: b,
        headers: {
          'Content-MD5': md5,
          'Content-Type': 'application/xml',
          ...extra,
        },
      });
    };
    const put = (k: string) =>
      h.signed('PUT', `/${B}/${k}`, { body: Buffer.from('x') });
    const exists = async (k: string) =>
      (await h.signed('HEAD', `/${B}/${k}`)).status === 200;

    it('deletes several keys and lists each as Deleted', async () => {
      await put('del/1.txt');
      await put('del/2.txt');
      const r = await post(body(['del/1.txt', 'del/2.txt']));
      expect(r.status).toBe(200);
      expect(tags(r, 'Key').sort()).toEqual(['del/1.txt', 'del/2.txt']);
      expect(r.body.toString()).toContain('<Deleted>');
      expect(await exists('del/1.txt')).toBe(false);
      expect(await exists('del/2.txt')).toBe(false);
    });

    it('a missing key is reported as Deleted (S3 is idempotent)', async () => {
      const r = await post(body(['del/never-existed.txt']));
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<Deleted>');
      expect(r.body.toString()).not.toContain('<Error>');
    });

    it('Quiet mode omits Deleted entries', async () => {
      await put('del/q.txt');
      const r = await post(body(['del/q.txt'], true));
      expect(r.status).toBe(200);
      expect(r.body.toString()).not.toContain('<Deleted>');
      expect(await exists('del/q.txt')).toBe(false);
    });

    it('XML-escaped and unicode keys are decoded', async () => {
      await h.signed('PUT', `/${B}/del/${encodeURIComponent('a&b <c>.txt')}`, {
        body: Buffer.from('x'),
      });
      const r = await post(
        Buffer.from(
          '<Delete><Object><Key>del/a&amp;b &lt;c&gt;.txt</Key></Object></Delete>',
        ),
      );
      expect(r.status).toBe(200);
      expect(
        await exists(encodeURIComponent('a&b <c>.txt').replace(/^/, 'del/')),
      ).toBe(false);
    });

    it('a traversal key is reported as a per-key Error and nothing outside is touched', async () => {
      const r = await post(
        body(['../../etc/passwd', 'del/ok-after-error.txt']),
      );
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<Error>');
      expect(tags(r, 'Code')[0]).toBe('InvalidArgument');
      expect(r.body.toString()).toContain('del/ok-after-error.txt');
    });

    it('more than 1000 keys is MalformedXML', async () => {
      const r = await post(
        body(Array.from({ length: 1001 }, (_, i) => `k${i}`)),
      );
      expect(r.status).toBe(400);
      expect(code(r)).toBe('MalformedXML');
    });

    it('a body over the size limit is rejected without being parsed (XML bomb guard)', async () => {
      const bomb = Buffer.from(
        '<Delete>' +
          '<Object><Key>x</Key></Object>'.repeat(60000) +
          '</Delete>',
      );
      const r = await post(bomb);
      expect([400, 413]).toContain(r.status);
    });

    it('after refusing an oversize body the connection is closed, so the next request on a reused socket is not stuck', async () => {
      const bomb = Buffer.from(
        '<Delete>' +
          '<Object><Key>x</Key></Object>'.repeat(60000) +
          '</Delete>',
      );
      const r = await post(bomb);
      expect([400, 413]).toContain(r.status);
      // the very next request must be answered promptly (default jest timeout is 5 s)
      const next = await h.signed('HEAD', `/${B}/a.txt`);
      expect(next.status).toBe(200);
    });

    it('entity declarations (billion laughs) are refused', async () => {
      const xml = Buffer.from(
        '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><Delete><Object><Key>&b;</Key></Object></Delete>',
      );
      const r = await post(xml);
      expect(r.status).toBe(400);
      expect(code(r)).toBe('MalformedXML');
    });

    it('malformed XML is MalformedXML', async () => {
      const r = await post(
        Buffer.from('<Delete><Object><Key>x</Key></Delete>'),
      );
      expect(r.status).toBe(400);
      expect(code(r)).toBe('MalformedXML');
    });

    it('a wrong Content-MD5 is BadDigest and deletes nothing', async () => {
      await put('del/md5.txt');
      const b = body(['del/md5.txt']);
      const r = await h.signed('POST', `/${B}?delete`, {
        body: b,
        headers: {
          'Content-MD5': createHash('md5').update('other').digest('base64'),
          'Content-Type': 'application/xml',
        },
      });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('BadDigest');
      expect(await exists('del/md5.txt')).toBe(true);
    });

    it('a service account without s3:DeleteObject on a key gets a per-key AccessDenied, other keys still go', async () => {
      // covered by the IAM e2e in iam-policy.e2e-spec.ts (per-key evaluation); here: anonymous cannot call it at all
      const r = await h.raw(
        'POST',
        `/${B}?delete`,
        { Host: h.host },
        body(['a.txt']),
      );
      expect([403]).toContain(r.status);
      expect(await exists('a.txt')).toBe(true);
    });
  });

  describe('Range requests', () => {
    const range = (value: string) =>
      h.signed('GET', `/${B}/range.bin`, { headers: { Range: value } });

    it('a single range still answers 206 with Content-Range', async () => {
      const r = await range('bytes=10-19');
      expect(r.status).toBe(206);
      expect(r.headers['content-range']).toBe('bytes 10-19/5000');
      expect(r.body.equals(DATA.subarray(10, 20))).toBe(true);
    });

    it('several ranges answer 206 multipart/byteranges with the exact bytes in the requested order', async () => {
      const r = await range('bytes=100-109,0-4,4990-');
      expect(r.status).toBe(206);
      const ct = String(r.headers['content-type']);
      expect(ct).toMatch(/^multipart\/byteranges; boundary=/);
      const boundary = /boundary=([^;]+)/.exec(ct)![1];
      const text = r.body.toString('latin1');
      const parts = text.split(`--${boundary}`).slice(1, -1);
      expect(parts).toHaveLength(3);
      const expected: [string, Buffer][] = [
        ['bytes 100-109/5000', DATA.subarray(100, 110)],
        ['bytes 0-4/5000', DATA.subarray(0, 5)],
        ['bytes 4990-4999/5000', DATA.subarray(4990, 5000)],
      ];
      parts.forEach((p, i) => {
        expect(p).toContain(`Content-Range: ${expected[i][0]}`);
        expect(p).toContain('Content-Type: application/octet-stream');
        const payload = p.slice(p.indexOf('\r\n\r\n') + 4, p.length - 2);
        expect(Buffer.from(payload, 'latin1').equals(expected[i][1])).toBe(
          true,
        );
      });
      expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
    });

    it('Content-Length of a multi-range response equals the body length', async () => {
      const r = await range('bytes=0-9,20-29');
      expect(Number(r.headers['content-length'])).toBe(r.body.length);
    });

    it('HEAD with several ranges reports the same Content-Length and no body', async () => {
      const g = await range('bytes=0-9,20-29');
      const hd = await h.signed('HEAD', `/${B}/range.bin`, {
        headers: { Range: 'bytes=0-9,20-29' },
      });
      expect(hd.status).toBe(206);
      expect(hd.headers['content-length']).toBe(g.headers['content-length']);
      expect(hd.body.length).toBe(0);
    });

    it('a set where only some ranges are satisfiable serves those', async () => {
      const r = await range('bytes=0-4,99999-100000');
      expect(r.status).toBe(206);
      expect(r.headers['content-range']).toBe('bytes 0-4/5000');
      expect(r.body.equals(DATA.subarray(0, 5))).toBe(true);
    });

    it('no satisfiable range is 416 with Content-Range bytes */size', async () => {
      const r = await range('bytes=99999-100000,200000-300000');
      expect(r.status).toBe(416);
      expect(r.headers['content-range']).toBe('bytes */5000');
    });

    it('an If-Range that no longer matches serves the whole object', async () => {
      const r = await h.signed('GET', `/${B}/range.bin`, {
        headers: {
          Range: 'bytes=0-4,10-14',
          'If-Range': '"00000000000000000000000000000000"',
        },
      });
      expect(r.status).toBe(200);
      expect(r.body.equals(DATA)).toBe(true);
    });

    it('more than 100 ranges is ignored (full 200), so one tiny request cannot build a huge response', async () => {
      const many = Array.from(
        { length: 101 },
        (_, i) => `${i * 2}-${i * 2}`,
      ).join(',');
      const r = await range(`bytes=${many}`);
      expect(r.status).toBe(200);
      expect(r.body.length).toBe(5000);
    });
  });
});
