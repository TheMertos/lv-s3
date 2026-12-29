import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * CompleteMultipartUpload bodies exactly as real clients write them. rclone (Go encoding/xml) writes the quotes of
 * an ETag as the character reference &#34;, the AWS SDK for JavaScript as &quot;, the AWS CLI and boto3 as a
 * literal quote. All of them must complete; a genuinely wrong ETag must still be InvalidPart.
 * Found by a real rclone 1.76.1 run that failed with InvalidPart on an upload the unit tests had "covered".
 */
describe('CompleteMultipartUpload ETag spellings (e2e)', () => {
  let h: Harness;
  const B = 'etag-forms-bkt';
  const MIN = process.env.S3_MULTIPART_MIN_PART_BYTES;

  beforeAll(async () => {
    process.env.S3_MULTIPART_MIN_PART_BYTES = '1';
    h = await startHarness('etagforms');
    await h.createBucket(B);
  }, 120000);
  afterAll(async () => {
    if (MIN === undefined) delete process.env.S3_MULTIPART_MIN_PART_BYTES;
    else process.env.S3_MULTIPART_MIN_PART_BYTES = MIN;
    await h.close();
  });

  async function upload(key: string) {
    const init = await h.signed('POST', `/${B}/${key}?uploads`);
    const id = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
    const bodies = [Buffer.alloc(700, 1), Buffer.alloc(800, 2)];
    const etags: string[] = [];
    for (let i = 0; i < bodies.length; i++) {
      const r = await h.signed(
        'PUT',
        `/${B}/${key}?partNumber=${i + 1}&uploadId=${id}`,
        { body: bodies[i] },
      );
      expect(r.status).toBe(200);
      etags.push(String(r.headers.etag).replace(/"/g, ''));
    }
    return { id, etags, whole: Buffer.concat(bodies) };
  }

  const complete = (key: string, id: string, xml: string) =>
    h.signed('POST', `/${B}/${key}?uploadId=${id}`, { body: Buffer.from(xml) });

  const forms: [string, (e: string) => string][] = [
    ['literal quotes (aws-cli, boto3)', (e) => `"${e}"`],
    ['&quot; (AWS SDK for JavaScript)', (e) => `&quot;${e}&quot;`],
    ['&#34; (rclone, Go encoding/xml)', (e) => `&#34;${e}&#34;`],
    ['&#x22; (hexadecimal reference)', (e) => `&#x22;${e}&#x22;`],
    ['unquoted', (e) => e],
  ];

  it.each(forms)('completes with ETags written as %s', async (name, wrap) => {
    const key = `forms/${name.replace(/\W+/g, '-')}.bin`;
    const { id, etags, whole } = await upload(key);
    const xml =
      '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      etags
        .map(
          (e, i) =>
            `<Part><ETag>${wrap(e)}</ETag><PartNumber>${i + 1}</PartNumber></Part>`,
        )
        .join('') +
      '</CompleteMultipartUpload>';
    const r = await complete(key, id, xml);
    expect(r.status).toBe(200);
    expect((await h.signed('GET', `/${B}/${key}`)).body.equals(whole)).toBe(
      true,
    );
  });

  it('a genuinely wrong ETag is still InvalidPart whatever the spelling, and the upload stays usable', async () => {
    const key = 'forms/wrong.bin';
    const { id, etags } = await upload(key);
    const wrong = '0'.repeat(32);
    for (const wrap of [
      (e: string) => `"${e}"`,
      (e: string) => `&#34;${e}&#34;`,
      (e: string) => `&quot;${e}&quot;`,
    ]) {
      const xml =
        `<CompleteMultipartUpload><Part><ETag>${wrap(wrong)}</ETag><PartNumber>1</PartNumber></Part>` +
        `<Part><ETag>${wrap(etags[1])}</ETag><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>`;
      const r = await complete(key, id, xml);
      expect(r.status).toBe(400);
      expect(r.body.toString()).toContain('<Code>InvalidPart</Code>');
    }
    // still completable with the right ETags afterwards (the failed attempts did not consume the upload)
    const ok =
      `<CompleteMultipartUpload><Part><ETag>&#34;${etags[0]}&#34;</ETag><PartNumber>1</PartNumber></Part>` +
      `<Part><ETag>&#34;${etags[1]}&#34;</ETag><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>`;
    expect((await complete(key, id, ok)).status).toBe(200);
  });

  it('an ETag that only DECODES to a valid one by double unescaping is refused (&amp;#34;)', async () => {
    const key = 'forms/double.bin';
    const { id, etags } = await upload(key);
    const xml =
      `<CompleteMultipartUpload><Part><ETag>&amp;#34;${etags[0]}&amp;#34;</ETag><PartNumber>1</PartNumber></Part>` +
      `<Part><ETag>"${etags[1]}"</ETag><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>`;
    const r = await complete(key, id, xml);
    expect(r.status).toBe(400);
  });
});
