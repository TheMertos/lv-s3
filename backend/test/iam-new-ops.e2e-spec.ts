import * as request from 'supertest';
import { createHash } from 'crypto';
import { signS3Request } from './helpers/sigv4-s3-sign';
import { startHarness, type Harness, type Res } from './helpers/s3-harness';

/**
 * Authorisation of the 0.3.0 operations for a service account with a PREFIX-scoped policy. A principal that
 * may only touch `team-a/` in bucket `iam-bkt` must not be able to reach anything else through the new
 * multi-key and cross-bucket operations (DeleteObjects, CopyObject, listing v1, sub-resources).
 */
const B = 'iam-bkt';
const OTHER = 'iam-other';
const code = (r: Res) => /<Code>([^<]+)<\/Code>/.exec(r.body.toString())?.[1];

describe('Prefix-scoped service account (e2e)', () => {
  let h: Harness;
  let saKey: string;
  let saSecret: string;
  let saId: number;

  const asSa = (
    method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD',
    p: string,
    opts: { body?: Buffer; headers?: Record<string, string> } = {},
  ): Promise<Res> => {
    const body = opts.body ?? Buffer.alloc(0);
    const headers = signS3Request({
      method,
      host: h.host,
      path: p, // aws4 takes the query string from the path
      body,
      accessKeyId: saKey,
      secretAccessKey: saSecret,
      extraHeaders: opts.headers,
    });
    delete headers.Host;
    delete headers.host;
    return h.raw(method, p, headers, body);
  };

  const exists = async (bucket: string, key: string) =>
    (await h.signed('HEAD', `/${bucket}/${key}`)).status === 200;

  beforeAll(async () => {
    h = await startHarness('iamnew');
    await h.createBucket(B);
    await h.createBucket(OTHER);
    for (const k of [
      'team-a/1.txt',
      'team-a/2.txt',
      'team-b/secret.txt',
      'root.txt',
    ]) {
      await h.signed('PUT', `/${B}/${k}`, { body: Buffer.from(`data ${k}`) });
    }
    await h.signed('PUT', `/${OTHER}/private.txt`, {
      body: Buffer.from('other bucket data'),
    });

    const created = await request(h.adminApp.getHttpServer())
      .post('/service-accounts')
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ label: 'prefix-scoped' })
      .expect(201);
    saKey = (created.body.accessKey ?? created.body.accessKeyId) as string;
    saSecret = (created.body.secretKey ??
      created.body.secretAccessKey) as string;
    const list = await request(h.adminApp.getHttpServer())
      .get('/service-accounts')
      .set('Authorization', `Bearer ${h.jwt}`)
      .expect(200);
    saId = (list.body as { id: number; accessKey: string }[]).find(
      (a) => a.accessKey === saKey,
    )!.id;

    const pol = await request(h.adminApp.getHttpServer())
      .post('/iam/policies')
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({
        name: 'team-a-only',
        document: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: ['s3:ListBucket'],
              Resource: [`arn:lv-s3:::${B}`],
            },
            {
              Effect: 'Allow',
              Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
              Resource: [`arn:lv-s3:::${B}/team-a/*`],
            },
          ],
        },
      })
      .expect(201);
    await request(h.adminApp.getHttpServer())
      .post(`/iam/policies/${pol.body.id as number}/attach`)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ serviceAccountId: saId })
      .expect(201);
  }, 120000);

  afterAll(async () => {
    await request(h.adminApp.getHttpServer())
      .delete(`/service-accounts/${saId}`)
      .set('Authorization', `Bearer ${h.jwt}`);
    await h.close();
  });

  const delBody = (keys: string[]) =>
    Buffer.from(
      `<Delete>${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>`,
    );
  const bulkDelete = (bucket: string, keys: string[]) => {
    const b = delBody(keys);
    return asSa('POST', `/${bucket}?delete`, {
      body: b,
      headers: {
        'Content-MD5': createHash('md5').update(b).digest('base64'),
        'Content-Type': 'application/xml',
      },
    });
  };

  it('sanity: the account can read and write inside its prefix', async () => {
    expect((await asSa('GET', `/${B}/team-a/1.txt`)).status).toBe(200);
    expect(
      (await asSa('PUT', `/${B}/team-a/new.txt`, { body: Buffer.from('x') }))
        .status,
    ).toBe(200);
  });

  it('sanity: outside the prefix single-object operations are denied', async () => {
    expect((await asSa('GET', `/${B}/team-b/secret.txt`)).status).toBe(403);
    expect((await asSa('DELETE', `/${B}/team-b/secret.txt`)).status).toBe(403);
    expect(await exists(B, 'team-b/secret.txt')).toBe(true);
  });

  describe('DeleteObjects', () => {
    it('deletes the keys inside its prefix and reports AccessDenied PER KEY for the others, which stay', async () => {
      await h.signed('PUT', `/${B}/team-a/del1.txt`, {
        body: Buffer.from('x'),
      });
      const r = await bulkDelete(B, [
        'team-a/del1.txt',
        'team-b/secret.txt',
        'root.txt',
      ]);
      expect(r.status).toBe(200);
      const xml = r.body.toString();
      expect(xml).toContain('<Deleted><Key>team-a/del1.txt</Key></Deleted>');
      expect(xml).toMatch(
        /<Error><Key>team-b\/secret\.txt<\/Key><Code>AccessDenied<\/Code>/,
      );
      expect(xml).toMatch(
        /<Error><Key>root\.txt<\/Key><Code>AccessDenied<\/Code>/,
      );
      expect(await exists(B, 'team-a/del1.txt')).toBe(false);
      expect(await exists(B, 'team-b/secret.txt')).toBe(true);
      expect(await exists(B, 'root.txt')).toBe(true);
    });

    it('cannot be used against another bucket at all', async () => {
      const r = await bulkDelete(OTHER, ['private.txt']);
      expect(r.status).toBe(403);
      expect(await exists(OTHER, 'private.txt')).toBe(true);
    });

    it('a traversal key that would land in the allowed prefix check is still a refused key', async () => {
      const r = await bulkDelete(B, ['team-a/../team-b/secret.txt']);
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<Error>');
      expect(await exists(B, 'team-b/secret.txt')).toBe(true);
    });
  });

  describe('CopyObject needs read access to the source', () => {
    it('copy from inside the prefix to inside the prefix works', async () => {
      const r = await asSa('PUT', `/${B}/team-a/copy.txt`, {
        headers: { 'x-amz-copy-source': `/${B}/team-a/1.txt` },
      });
      expect(r.status).toBe(200);
    });

    it('copy of a key outside the prefix INTO the prefix is denied and nothing is created', async () => {
      const r = await asSa('PUT', `/${B}/team-a/stolen.txt`, {
        headers: { 'x-amz-copy-source': `/${B}/team-b/secret.txt` },
      });
      expect(r.status).toBe(403);
      expect(await exists(B, 'team-a/stolen.txt')).toBe(false);
    });

    it('copy of another bucket into the prefix is denied', async () => {
      const r = await asSa('PUT', `/${B}/team-a/stolen2.txt`, {
        headers: { 'x-amz-copy-source': `/${OTHER}/private.txt` },
      });
      expect(r.status).toBe(403);
      expect(await exists(B, 'team-a/stolen2.txt')).toBe(false);
    });

    it('UploadPartCopy from a key outside the prefix is denied', async () => {
      const init = await asSa('POST', `/${B}/team-a/mp.bin?uploads`);
      expect(init.status).toBe(200);
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const r = await asSa(
        'PUT',
        `/${B}/team-a/mp.bin?partNumber=1&uploadId=${uploadId}`,
        {
          headers: { 'x-amz-copy-source': `/${B}/team-b/secret.txt` },
        },
      );
      expect(r.status).toBe(403);
    });
  });

  describe('bucket-level reads need ListBucket on THAT bucket (0.2.0 skipped IAM for them)', () => {
    it('ListObjects v1 on a bucket the policy does not cover is denied', async () => {
      const r = await asSa('GET', `/${OTHER}`);
      expect(r.status).toBe(403);
      expect(r.body.toString()).not.toContain('private.txt');
    });

    it('ListObjects v1 on its own bucket works', async () => {
      const r = await asSa('GET', `/${B}?prefix=team-a%2F`);
      expect(r.status).toBe(200);
    });

    it.each(['location', 'versioning', 'acl', 'policy'])(
      'GET ?%s on a bucket the policy does not cover is denied (no existence oracle)',
      async (sub) => {
        const r = await asSa('GET', `/${OTHER}?${sub}`);
        expect(r.status).toBe(403);
        expect(code(r)).toBe('AccessDenied');
      },
    );

    it('the answer for a bucket that does not exist is the same denial, not NoSuchBucket', async () => {
      const r = await asSa('GET', `/no-such-bucket-xyz?location`);
      expect(r.status).toBe(403);
    });
  });
});
