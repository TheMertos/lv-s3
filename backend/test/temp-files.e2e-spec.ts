import * as fs from 'fs/promises';
import * as path from 'path';
import * as request from 'supertest';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * Our own temporary files (`.<name>.lv-s3-<purpose>-<32 hex>.tmp`: in-flight or crashed uploads, copies, seals) are
 * not objects: they must not be listed, fetched, or block deleting a folder, whoever asks.
 */
describe('server temp files are not objects (e2e)', () => {
  let h: Harness;
  const PUB = 'tmpfiles-pub';
  const PRIV = 'tmpfiles-priv';
  const TMP = `.report.pdf.lv-s3-upload-${'b'.repeat(32)}.tmp`;

  beforeAll(async () => {
    h = await startHarness('tmpfiles');
    await h.createBucket(PUB);
    await request(h.adminApp.getHttpServer())
      .put(`/buckets/${PUB}/visibility`)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ publicRead: true })
      .expect(200);
    await h.createBucket(PRIV);
    for (const b of [PUB, PRIV]) {
      await h.signed('PUT', `/${b}/docs/report.pdf`, {
        body: Buffer.from('%PDF-1.4 real'),
        contentType: 'application/pdf',
      });
      await fs.writeFile(
        path.join(h.storageRoot, b, 'docs', TMP),
        'half written secret',
      );
      await fs.mkdir(path.join(h.storageRoot, b, 'only-temp'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(h.storageRoot, b, 'only-temp', TMP),
        'half written',
      );
    }
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  it('S3 ListObjects v2 and v1 do not list it, but list the real object', async () => {
    for (const q of ['list-type=2&prefix=docs%2F', 'prefix=docs%2F']) {
      const r = await h.signed('GET', `/${PRIV}?${q}`);
      const xml = r.body.toString();
      expect(xml).toContain('<Key>docs/report.pdf</Key>');
      expect(xml).not.toContain('lv-s3-upload');
    }
  });

  it('a delimiter listing does not invent a folder for a directory that holds only a temp file as an object', async () => {
    const r = await h.signed('GET', `/${PRIV}?list-type=2&prefix=only-temp%2F`);
    expect(r.body.toString()).toContain('<KeyCount>0</KeyCount>');
  });

  it('GET of the temp name is 404 NoSuchKey for the owner and anonymous on a public bucket', async () => {
    const own = await h.signed('GET', `/${PRIV}/docs/${TMP}`);
    expect(own.status).toBe(404);
    expect(own.body.toString()).toContain('NoSuchKey');
    const anon = await h.raw('GET', `/${PUB}/docs/${TMP}`);
    expect(anon.status).toBe(404);
    expect(anon.body.toString()).not.toContain('half written');
  });

  it('HEAD and Range of the temp name are 404 too', async () => {
    expect((await h.signed('HEAD', `/${PRIV}/docs/${TMP}`)).status).toBe(404);
    expect(
      (
        await h.signed('GET', `/${PRIV}/docs/${TMP}`, {
          headers: { range: 'bytes=0-3' },
        })
      ).status,
    ).toBe(404);
  });

  it('CopyObject cannot use a temp file as its source (400 like any reserved key, and nothing is copied)', async () => {
    const r = await h.signed('PUT', `/${PRIV}/stolen.bin`, {
      headers: { 'x-amz-copy-source': `/${PRIV}/docs/${TMP}` },
    });
    expect(r.status).toBe(400);
    expect(r.body.toString()).not.toContain('half written');
    expect((await h.signed('HEAD', `/${PRIV}/stolen.bin`)).status).toBe(404);
  });

  it('a client cannot PUT a key with our temp grammar (it would be invisible and later swept)', async () => {
    const r = await h.signed(
      'PUT',
      `/${PRIV}/docs/.mine.txt.lv-s3-upload-${'c'.repeat(32)}.tmp`,
      { body: Buffer.from('x') },
    );
    expect(r.status).toBe(400);
    expect(r.body.toString()).toMatch(/InvalidArgument|KeyReserved|InvalidKey/);
  });

  it('a user key that merely resembles the grammar is a normal object', async () => {
    const key = `docs/.n.lv-s3-upload-${'g'.repeat(32)}.tmp`; // not hex: not ours
    expect(
      (await h.signed('PUT', `/${PRIV}/${key}`, { body: Buffer.from('mine') }))
        .status,
    ).toBe(200);
    expect((await h.signed('GET', `/${PRIV}/${key}`)).body.toString()).toBe(
      'mine',
    );
    expect(
      (
        await h.signed('GET', `/${PRIV}?list-type=2&prefix=docs%2F`)
      ).body.toString(),
    ).toContain(`<Key>${key}</Key>`);
  });

  it('the admin file browser does not show it either', async () => {
    const r = await request(h.adminApp.getHttpServer())
      .post(`/buckets/${PRIV}/objects/list`)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ prefix: 'docs/' });
    expect(JSON.stringify(r.body)).not.toContain(TMP);
    expect(JSON.stringify(r.body)).toContain('docs/report.pdf');
  });

  it('deleting a folder that holds only a server temp file works (it is swept with the folder)', async () => {
    const r = await request(h.adminApp.getHttpServer())
      .delete(`/buckets/${PRIV}/objects/folder`)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ path: 'only-temp' });
    expect([200, 204]).toContain(r.status);
    await expect(
      fs.stat(path.join(h.storageRoot, PRIV, 'only-temp')),
    ).rejects.toThrow();
  });
});
