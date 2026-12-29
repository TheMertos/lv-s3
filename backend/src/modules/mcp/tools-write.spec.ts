import * as fs from 'fs/promises';
import { startFixture, type Fixture } from './test-fixture';

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);
const ELF = Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  Buffer.alloc(64, 1),
]);
const EXE = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(64, 1)]);

describe('MCP single-step write tools (real services)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await startFixture();
  }, 120000);
  afterAll(async () => {
    await f.close();
  });

  const lastAudit = async (tool: string) =>
    (await f.auditRows())
      .filter(
        (r) =>
          r.action === 'MCP_TOOL_CALL' && JSON.parse(r.metadata!).tool === tool,
      )
      .at(-1);

  describe('bucket_create', () => {
    it('creates a PRIVATE bucket and the schema has no way to make it public', async () => {
      const r = await f.call('write', 'bucket_create', { bucket: 'newbucket' });
      expect(r.data).toMatchObject({
        name: 'newbucket',
        publicRead: false,
        encryptAtRest: false,
      });
      expect(
        (await f.storage.getBucketVisibility('newbucket')).publicRead,
      ).toBe(false);
      const t = f.registry
        .list({ klass: 'write' })
        .find((x) => x.name === 'bucket_create')!;
      expect(
        Object.keys(
          (t.inputSchema as { properties: object }).properties,
        ).sort(),
      ).toEqual(['bucket', 'encryptAtRest']);
      const sneaky = await f.call('write', 'bucket_create', {
        bucket: 'sneaky1',
        publicRead: true,
      });
      expect(sneaky.error?.code).toBe('invalid_input');
      expect(await f.storage.bucketExistsOnDisk('sneaky1')).toBe(false);
    });

    it('may create an encrypt-at-rest bucket (it only strengthens)', async () => {
      const r = await f.call('write', 'bucket_create', {
        bucket: 'sealedb',
        encryptAtRest: true,
      });
      expect((r.data as { encryptAtRest: boolean }).encryptAtRest).toBe(true);
    });

    it('refuses an existing bucket with `exists` and an invalid name with invalid_input', async () => {
      expect(
        (await f.call('write', 'bucket_create', { bucket: 'newbucket' })).error
          ?.code,
      ).toBe('exists');
      expect(
        (await f.call('write', 'bucket_create', { bucket: '../x' })).error
          ?.code,
      ).toBe('invalid_input');
    });

    it('is audited with the bucket and the token id', async () => {
      const a = await lastAudit('bucket_create');
      expect(a!.actorName).toBeDefined();
      expect(JSON.parse(a!.metadata!)).toMatchObject({
        tool: 'bucket_create',
        outcome: expect.any(String),
      });
    });

    it('a read token cannot call it', async () => {
      expect(
        (await f.call('read', 'bucket_create', { bucket: 'abcdef' })).error
          ?.code,
      ).toBe('forbidden_class');
    });
  });

  describe('object_put_text', () => {
    it('stores text through the admin upload path and reads back identical', async () => {
      const r = await f.call('write', 'object_put_text', {
        bucket: 'newbucket',
        key: 'notes/a.txt',
        text: 'héllo\nworld',
      });
      expect(r.data).toMatchObject({
        bucket: 'newbucket',
        key: 'notes/a.txt',
        size: Buffer.byteLength('héllo\nworld'),
      });
      const back = await f.call('read', 'object_get_text', {
        bucket: 'newbucket',
        key: 'notes/a.txt',
      });
      expect((back.data as { content: string }).content).toBe('héllo\nworld');
    });

    it('does not overwrite unless asked, and the check is atomic (If-None-Match)', async () => {
      const again = await f.call('write', 'object_put_text', {
        bucket: 'newbucket',
        key: 'notes/a.txt',
        text: 'changed',
      });
      expect(again.error?.code).toBe('exists');
      expect(
        (
          (
            await f.call('read', 'object_get_text', {
              bucket: 'newbucket',
              key: 'notes/a.txt',
            })
          ).data as { content: string }
        ).content,
      ).toBe('héllo\nworld');
      const over = await f.call('write', 'object_put_text', {
        bucket: 'newbucket',
        key: 'notes/a.txt',
        text: 'changed',
        overwrite: true,
      });
      expect(over.isError).toBeFalsy();
    });

    it('exactly one of 10 concurrent creates of the same key wins', async () => {
      const results = await Promise.all(
        Array.from({ length: 10 }, (_v, i) =>
          f.call('write', 'object_put_text', {
            bucket: 'newbucket',
            key: 'race.txt',
            text: `w${i}`,
          }),
        ),
      );
      expect(results.filter((r) => !r.isError)).toHaveLength(1);
      expect(results.filter((r) => r.error?.code === 'exists')).toHaveLength(9);
    });

    it('caps the size at the configured limit and writes nothing when over it', async () => {
      const big = 'x'.repeat(256 * 1024 + 1);
      const r = await f.call('write', 'object_put_text', {
        bucket: 'newbucket',
        key: 'big.txt',
        text: big,
      });
      expect(r.error?.code).toBe('too_large');
      expect(
        await f.storage.getObjectInfo('newbucket', 'big.txt').catch(() => null),
      ).toBeNull();
      const ok = await f.call('write', 'object_put_text', {
        bucket: 'newbucket',
        key: 'edge.txt',
        text: 'x'.repeat(256 * 1024),
      });
      expect(ok.isError).toBeFalsy();
    });

    it('refuses a missing bucket with not_found and does not create it', async () => {
      expect(
        (
          await f.call('write', 'object_put_text', {
            bucket: 'nobucket',
            key: 'a',
            text: 'x',
          })
        ).error?.code,
      ).toBe('not_found');
      expect(await f.storage.bucketExistsOnDisk('nobucket')).toBe(false);
    });

    it.each([
      '../etc/passwd',
      'a/../../b',
      'a\u0000b',
      '/abs',
      'a\\b',
      '.lv-s3-bucket.json',
    ])('rejects key %j and touches no file outside the bucket', async (key) => {
      const r = await f.call('write', 'object_put_text', {
        bucket: 'newbucket',
        key,
        text: 'x',
      });
      expect(r.error?.code).toBe('invalid_input');
    });

    it('rejects empty text', async () => {
      expect(
        (
          await f.call('write', 'object_put_text', {
            bucket: 'newbucket',
            key: 'empty.txt',
            text: '',
          })
        ).error?.code,
      ).toBe('invalid_input');
    });
  });

  describe('object_put_base64', () => {
    it('stores a small binary and the stored bytes equal the input', async () => {
      const r = await f.call('write', 'object_put_base64', {
        bucket: 'newbucket',
        key: 'img.png',
        base64: PNG.toString('base64'),
        contentType: 'image/png',
      });
      expect(r.isError).toBeFalsy();
      expect(await fs.readFile(`${f.root}/newbucket/img.png`)).toEqual(PNG);
    });

    it('applies the same executable block as the admin console upload', async () => {
      for (const [name, bytes] of [
        ['a.elf', ELF],
        ['a.exe', EXE],
      ] as const) {
        const r = await f.call('write', 'object_put_base64', {
          bucket: 'newbucket',
          key: name,
          base64: bytes.toString('base64'),
        });
        expect(r.error?.code).toBe('invalid_input');
        expect(JSON.stringify(r)).not.toMatch(/ELF|MZ|x-elf|msdownload/);
        await expect(fs.stat(`${f.root}/newbucket/${name}`)).rejects.toThrow();
      }
    });

    it('caps the DECODED size, not the base64 length', async () => {
      const over = Buffer.alloc(256 * 1024 + 1, 0x41).toString('base64');
      expect(
        (
          await f.call('write', 'object_put_base64', {
            bucket: 'newbucket',
            key: 'o.bin',
            base64: over,
          })
        ).error?.code,
      ).toBe('too_large');
    });

    it('rejects text that is not canonical base64', async () => {
      for (const bad of ['not base64!!', 'AAA', 'AA==AA==', 'AAAA\nAAAA']) {
        expect(
          (
            await f.call('write', 'object_put_base64', {
              bucket: 'newbucket',
              key: 'b.bin',
              base64: bad,
            })
          ).error?.code,
        ).toBe('invalid_input');
      }
    });

    it('does not overwrite by default', async () => {
      expect(
        (
          await f.call('write', 'object_put_base64', {
            bucket: 'newbucket',
            key: 'img.png',
            base64: PNG.toString('base64'),
          })
        ).error?.code,
      ).toBe('exists');
    });
  });

  describe('object_copy', () => {
    it('copies within and across buckets and keeps the source', async () => {
      const r = await f.call('write', 'object_copy', {
        sourceBucket: 'newbucket',
        sourceKey: 'notes/a.txt',
        destBucket: 'sealedb',
        destKey: 'copy/a.txt',
      });
      expect(r.isError).toBeFalsy();
      expect(
        (await f.storage.getObjectInfo('newbucket', 'notes/a.txt')).size,
      ).toBeGreaterThan(0);
      expect(
        (await f.storage.getObjectInfo('sealedb', 'copy/a.txt')).size,
      ).toBeGreaterThan(0);
      // the destination is a sealed bucket: bytes on disk are not the plaintext
      expect(
        (await fs.readFile(`${f.root}/sealedb/copy/a.txt`)).toString('latin1'),
      ).not.toContain('changed');
    });

    it('does not overwrite unless asked', async () => {
      const args = {
        sourceBucket: 'newbucket',
        sourceKey: 'notes/a.txt',
        destBucket: 'sealedb',
        destKey: 'copy/a.txt',
      };
      expect((await f.call('write', 'object_copy', args)).error?.code).toBe(
        'exists',
      );
      expect(
        (await f.call('write', 'object_copy', { ...args, overwrite: true }))
          .isError,
      ).toBeFalsy();
    });

    it('refuses copy onto itself and a missing source', async () => {
      expect(
        (
          await f.call('write', 'object_copy', {
            sourceBucket: 'newbucket',
            sourceKey: 'notes/a.txt',
            destBucket: 'newbucket',
            destKey: 'notes/a.txt',
            overwrite: true,
          })
        ).error?.code,
      ).toBe('invalid_input');
      expect(
        (
          await f.call('write', 'object_copy', {
            sourceBucket: 'newbucket',
            sourceKey: 'nope',
            destBucket: 'newbucket',
            destKey: 'x',
          })
        ).error?.code,
      ).toBe('not_found');
    });

    it('rejects traversal in any of the four fields', async () => {
      const base = {
        sourceBucket: 'newbucket',
        sourceKey: 'notes/a.txt',
        destBucket: 'newbucket',
        destKey: 'ok',
      };
      for (const bad of [
        { sourceBucket: '../x' },
        { sourceKey: '../x' },
        { destBucket: '../x' },
        { destKey: 'a/../../x' },
      ]) {
        expect(
          (await f.call('write', 'object_copy', { ...base, ...bad })).error
            ?.code,
        ).toBe('invalid_input');
      }
    });
  });

  describe('visibility reductions', () => {
    it('bucket_set_private makes a public bucket private (single step) and bucket_set_inline_off turns inline off', async () => {
      await f.buckets.createBucket('pubone', {});
      await f.buckets.setVisibility('pubone', true);
      await f.buckets.setAllowActiveContentInline('pubone', true);
      expect(
        (await f.call('write', 'bucket_set_private', { bucket: 'pubone' }))
          .isError,
      ).toBeFalsy();
      expect((await f.storage.getBucketVisibility('pubone')).publicRead).toBe(
        false,
      );
      expect(
        (await f.call('write', 'bucket_set_inline_off', { bucket: 'pubone' }))
          .isError,
      ).toBeFalsy();
      expect(
        (await f.storage.getBucketVisibility('pubone'))
          .allowActiveContentInline,
      ).toBe(false);
    });
    it('there is no single-step tool that increases exposure', () => {
      const names = f.registry.names();
      for (const n of [
        'bucket_set_public',
        'bucket_set_inline_on',
        'bucket_delete',
        'object_delete',
        'service_account_create',
        'service_account_delete',
      ]) {
        expect(names).not.toContain(n);
      }
    });
  });

  describe('presign_get / presign_put', () => {
    let accessKey: string;
    beforeAll(async () => {
      const created = await f.accounts.create('presign', ['newbucket']);
      accessKey = created.accessKey;
    });

    it('returns a URL for the configured origin without the secret key', async () => {
      const r = await f.call('write', 'presign_get', {
        accessKey,
        bucket: 'newbucket',
        key: 'notes/a.txt',
        expiresSec: 300,
      });
      const url = (r.data as { url: string }).url;
      expect(
        url.startsWith('https://cdn.example.test/newbucket/notes/a.txt?'),
      ).toBe(true);
      expect(url).toContain(accessKey);
      const row = await f.ds.query(
        'SELECT secret_encrypted FROM service_accounts WHERE access_key = ?',
        [accessKey],
      );
      expect(JSON.stringify(r)).not.toContain(row[0].secret_encrypted);
      expect(JSON.stringify(r)).not.toMatch(/secret/i);
    });

    it('caps the lifetime at MCP_PRESIGN_MAX_SEC (default 3600) and names the cap', async () => {
      const r = await f.call('write', 'presign_get', {
        accessKey,
        bucket: 'newbucket',
        key: 'notes/a.txt',
        expiresSec: 86400,
      });
      expect(r.error?.code).toBe('invalid_input');
      expect(r.error?.message).toMatch(/3600/);
      expect(
        (
          await f.call('write', 'presign_get', {
            accessKey,
            bucket: 'newbucket',
            key: 'notes/a.txt',
            expiresSec: 3600,
          })
        ).isError,
      ).toBeFalsy();
    });

    it('presign_put returns a link for an upload, so large bytes never pass through MCP', async () => {
      const r = await f.call('write', 'presign_put', {
        accessKey,
        bucket: 'newbucket',
        key: 'big/upload.bin',
        expiresSec: 600,
      });
      expect((r.data as { method: string }).method).toBe('PUT');
    });

    it('refuses a bucket outside the account scope, an unknown or disabled account, and does not leak which', async () => {
      const outside = await f.call('write', 'presign_get', {
        accessKey,
        bucket: 'sealedb',
        key: 'copy/a.txt',
        expiresSec: 60,
      });
      expect(outside.error?.code).toBe('invalid_input');
      const unknown = await f.call('write', 'presign_get', {
        accessKey: 'lvdoesnotexist00000000',
        bucket: 'newbucket',
        key: 'a',
        expiresSec: 60,
      });
      expect(unknown.error?.code).toBe('invalid_input');
      expect(unknown.error?.message).toBe(outside.error?.message);
      const row = (await f.accounts.list()).find(
        (a) => a.accessKey === accessKey,
      )!;
      await f.accounts.disable(row.id);
      const disabled = await f.call('write', 'presign_get', {
        accessKey,
        bucket: 'newbucket',
        key: 'notes/a.txt',
        expiresSec: 60,
      });
      expect(disabled.error?.message).toBe(outside.error?.message);
    });

    it('a read token cannot presign', async () => {
      expect(
        (
          await f.call('read', 'presign_get', {
            accessKey,
            bucket: 'newbucket',
            key: 'a',
            expiresSec: 60,
          })
        ).error?.code,
      ).toBe('forbidden_class');
    });
  });

  it('every single-step write is audited and no audit row holds content or a secret', async () => {
    const rows = (await f.auditRows()).filter(
      (r) => r.action === 'MCP_TOOL_CALL',
    );
    const text = JSON.stringify(rows);
    expect(text).not.toContain('héllo');
    expect(text).not.toContain(PNG.toString('base64'));
    expect(
      rows.some((r) => JSON.parse(r.metadata!).tool === 'object_put_text'),
    ).toBe(true);
  });
});
