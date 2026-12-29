// Real-client interop with the newest @aws-sdk/client-s3 and DEFAULT settings (default checksum behaviour).
// Usage: node interop_js.mjs <endpoint> [ca-file]   (credentials from the environment; nothing secret is printed)
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand,
  ListObjectsV2Command, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';

const endpoint = process.argv[2];
const ca = process.argv[3] ? readFileSync(process.argv[3]) : undefined;
const B = 'interop-private';
const client = new S3Client({
  endpoint, region: 'us-east-1', forcePathStyle: true,
  requestHandler: ca ? new NodeHttpHandler({ httpsAgent: new https.Agent({ ca }) }) : undefined,
});
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`); };
const readAll = async (b) => Buffer.from(await b.transformToByteArray());
const md5 = (b) => createHash('md5').update(b).digest('hex');
const pkg = JSON.parse(readFileSync(new URL('./node_modules/@aws-sdk/client-s3/package.json', import.meta.url)));
console.log('@aws-sdk/client-s3', pkg.version, 'node', process.version, 'endpoint', endpoint);

const data = randomBytes(250_000);
try {
  const put = await client.send(new PutObjectCommand({ Bucket: B, Key: 'js/put.bin', Body: data }));
  check('PutObject default settings', put.$metadata.httpStatusCode === 200);
  check('ETag is md5 of payload', put.ETag === `"${md5(data)}"`, put.ETag);
  check('server returns ChecksumCRC32 (SDK default)', typeof put.ChecksumCRC32 === 'string', put.ChecksumCRC32);
  const got = await client.send(new GetObjectCommand({ Bucket: B, Key: 'js/put.bin', ChecksumMode: 'ENABLED' }));
  const body = await readAll(got.Body);
  check('GetObject byte-identical', Buffer.compare(body, data) === 0);
  check('GetObject returns stored ChecksumCRC32', got.ChecksumCRC32 === put.ChecksumCRC32);

  for (const algo of ['CRC32', 'CRC32C', 'SHA1', 'SHA256']) {
    try {
      const r = await client.send(new PutObjectCommand({ Bucket: B, Key: `js/${algo}.bin`, Body: data, ChecksumAlgorithm: algo }));
      check(`PutObject ChecksumAlgorithm=${algo}`, r.$metadata.httpStatusCode === 200 && !!r[`Checksum${algo}`]);
    } catch (e) { check(`PutObject ChecksumAlgorithm=${algo}`, false, e.name + ': ' + String(e.message).slice(0, 100)); }
  }

  try {
    await client.send(new PutObjectCommand({ Bucket: B, Key: 'js/bad.bin', Body: Buffer.from('hello'),
      ContentMD5: createHash('md5').update('other').digest('base64') }));
    check('wrong Content-MD5 -> BadDigest', false, 'no error');
  } catch (e) { check('wrong Content-MD5 -> BadDigest', e.name === 'BadDigest', e.name); }

  try {
    await client.send(new PutObjectCommand({ Bucket: B, Key: 'js/put.bin', Body: Buffer.from('x'), IfNoneMatch: '*' }));
    check('If-None-Match:* on existing -> 412', false, 'no error');
  } catch (e) { check('If-None-Match:* on existing -> 412', e.$metadata?.httpStatusCode === 412, e.name); }

  // multipart with explicit parts (SDK default checksum on each part)
  const init = await client.send(new CreateMultipartUploadCommand({ Bucket: B, Key: 'js/mp.bin' }));
  const parts = [randomBytes(8 * 1024 * 1024), randomBytes(8 * 1024 * 1024), randomBytes(500_000)];
  const done = [];
  for (let i = 0; i < parts.length; i++) {
    const r = await client.send(new UploadPartCommand({ Bucket: B, Key: 'js/mp.bin', UploadId: init.UploadId, PartNumber: i + 1, Body: parts[i] }));
    done.push({ PartNumber: i + 1, ETag: r.ETag, ChecksumCRC32: r.ChecksumCRC32 });
  }
  const comp = await client.send(new CompleteMultipartUploadCommand({ Bucket: B, Key: 'js/mp.bin', UploadId: init.UploadId, MultipartUpload: { Parts: done } }));
  const expected = createHash('md5').update(Buffer.concat(parts.map((p) => createHash('md5').update(p).digest()))).digest('hex') + '-3';
  check('multipart ETag is md5-N', comp.ETag === `"${expected}"`, comp.ETag);
  const mp = await readAll((await client.send(new GetObjectCommand({ Bucket: B, Key: 'js/mp.bin' }))).Body);
  check('multipart download byte-identical', Buffer.compare(mp, Buffer.concat(parts)) === 0);

  // presigned URL signed by the SDK itself (valid one day)
  const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: B, Key: 'js/put.bin' }), { expiresIn: 86400 });
  // plain GET of the presigned URL; honours the test CA (global fetch cannot take an https.Agent)
  const fetched = await new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    const opts = url.startsWith('https:') && ca ? { ca } : {};
    lib.get(url, opts, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(chunks) }));
    }).on('error', (e) => resolve({ status: String(e.code ?? e.message), body: Buffer.alloc(0) }));
  });
  check('presigned GET (SDK, 1 day)', fetched.status === 200 && Buffer.compare(fetched.body, data) === 0, String(fetched.status));
} finally {
  for (const k of ['put.bin', 'CRC32.bin', 'CRC32C.bin', 'SHA1.bin', 'SHA256.bin', 'mp.bin', 'bad.bin']) {
    await client.send(new DeleteObjectCommand({ Bucket: B, Key: `js/${k}` })).catch(() => {});
  }
}
console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
