import { createHash, createHmac } from 'crypto';
import { awsUriEncode } from '../s3-api/sigv4.middleware';

export const PRESIGN_MIN_SEC = 1;
export const PRESIGN_ABSOLUTE_MAX_SEC = 604800;

/**
 * SigV4 query-string presigning (UNSIGNED-PAYLOAD, signed header `host`, region us-east-1), the same recipe the AWS SDKs
 * use and `SigV4Middleware.verifyPresigned` checks. It reuses the verifier's own `awsUriEncode`, so the two cannot drift
 * on how a key is encoded.
 *
 * The origin comes from operator configuration, never from tool input. The secret key is used in memory to derive the
 * signature and is not part of the URL.
 */
export function presignUrl(p: {
  method: 'GET' | 'PUT';
  origin: string;
  bucket: string;
  key: string;
  accessKey: string;
  secretKey: string;
  expiresSec: number;
  now: Date;
}): string {
  if (
    !Number.isInteger(p.expiresSec) ||
    p.expiresSec < PRESIGN_MIN_SEC ||
    p.expiresSec > PRESIGN_ABSOLUTE_MAX_SEC
  ) {
    throw new Error('expiresSec out of range');
  }
  let origin: URL;
  try {
    origin = new URL(p.origin);
  } catch {
    throw new Error('invalid origin');
  }
  if (
    (origin.protocol !== 'https:' && origin.protocol !== 'http:') ||
    origin.pathname !== '/' ||
    origin.search !== '' ||
    origin.hash !== '' ||
    origin.username !== '' ||
    origin.password !== ''
  ) {
    throw new Error('invalid origin');
  }
  const region = 'us-east-1';
  const amzDate = p.now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Content-Sha256': 'UNSIGNED-PAYLOAD',
    'X-Amz-Credential': `${p.accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(p.expiresSec),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${awsUriEncode(k)}=${awsUriEncode(query[k]!)}`)
    .join('&');
  const canonicalPath =
    '/' +
    [p.bucket, ...p.key.split('/')].map((seg) => awsUriEncode(seg)).join('/');
  const canonicalRequest = [
    p.method,
    canonicalPath,
    canonicalQuery,
    `host:${origin.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');
  const h = (k: Buffer | string, d: string) =>
    createHmac('sha256', k).update(d, 'utf8').digest();
  const kSigning = h(
    h(h(h(`AWS4${p.secretKey}`, dateStamp), region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');
  return `${origin.origin}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
