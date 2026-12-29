import * as aws4 from 'aws4';
import { createHash, createHmac } from 'crypto';
import type { Request } from 'aws4';

/**
 * Produces SigV4 headers for path-style S3 requests against this server (same rules as `SigV4Middleware`).
 */
export function signS3Request(params: {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  host: string;
  path: string;
  body?: Buffer;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  contentType?: string;
  /** Extra signed request headers (e.g. Cache-Control, Content-Disposition). */
  extraHeaders?: Record<string, string>;
  /**
   * Streaming uploads (aws-chunked): the exact `x-amz-content-sha256` marker to sign
   * (e.g. STREAMING-UNSIGNED-PAYLOAD-TRAILER) and the length of the framed body that will be sent.
   */
  streaming?: { marker: string; framedLength: number };
}): Record<string, string> {
  const region = params.region ?? 'us-east-1';
  const body = params.body ?? Buffer.alloc(0);
  /** Must match `SigV4Middleware` default when this header is sent (SHA256 of empty body). */
  const payloadHash = params.streaming
    ? params.streaming.marker
    : createHash('sha256').update(body).digest('hex');
  const headers: Record<string, string> = {
    'X-Amz-Content-Sha256': payloadHash,
  };
  if (
    (params.method === 'PUT' || params.method === 'POST') &&
    body.length > 0
  ) {
    headers['Content-Type'] = params.contentType ?? 'application/octet-stream';
  }
  Object.assign(headers, params.extraHeaders ?? {});
  if (params.streaming) {
    // Sign the length of the framed body that is actually sent, and a stable content type.
    headers['Content-Length'] = String(params.streaming.framedLength);
    headers['Content-Type'] = params.contentType ?? 'application/octet-stream';
  }
  const req: Request = {
    method: params.method,
    host: params.host,
    path: params.path,
    headers,
    body,
    service: 's3',
    region,
  };
  aws4.sign(req, {
    accessKeyId: params.accessKeyId,
    secretAccessKey: params.secretAccessKey,
  });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (v === undefined || v === null) continue;
    out[k] = Array.isArray(v) ? v.join(',') : String(v);
  }
  return out;
}

/**
 * Builds a presigned URL query (SigV4, UNSIGNED-PAYLOAD, signed header `host`) for a GET/HEAD.
 * Same canonicalisation as the SDKs and `SigV4Middleware`.
 */
export function presignQuery(params: {
  method: 'GET' | 'HEAD';
  host: string;
  path: string;
  accessKeyId: string;
  secretAccessKey: string;
  extraQuery?: Record<string, string>;
  expires?: number;
  /** Signing time (default: now). Lets tests build links signed hours or days ago. */
  signedAt?: Date;
  /** Raw X-Amz-Expires value (e.g. 'abc'); overrides `expires`. */
  expiresRaw?: string;
  /**
   * Query style of the signer. `js` (default) puts X-Amz-Content-Sha256=UNSIGNED-PAYLOAD in the query like
   * the AWS SDK for JavaScript; `boto3` omits it like boto3 and aws-cli. Both sign UNSIGNED-PAYLOAD.
   */
  style?: 'js' | 'boto3';
  /** Value for X-Amz-Content-Sha256 in the query (js style) instead of UNSIGNED-PAYLOAD; signature stays over UNSIGNED-PAYLOAD. */
  querySha256?: string;
}): string {
  const enc = (v: string) =>
    encodeURIComponent(v).replace(
      /[!'()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
    );
  const now = params.signedAt ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'us-east-1';
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const q: Record<string, string> = {
    ...(params.extraQuery ?? {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${params.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': params.expiresRaw ?? String(params.expires ?? 300),
    'X-Amz-SignedHeaders': 'host',
    ...(params.style === 'boto3'
      ? {}
      : { 'X-Amz-Content-Sha256': params.querySha256 ?? 'UNSIGNED-PAYLOAD' }),
  };
  const canonicalQuery = Object.keys(q)
    .sort()
    .map((k) => `${enc(k)}=${enc(q[k])}`)
    .join('&');
  const canonicalUri = params.path
    .split('/')
    .map((seg) => enc(decodeURIComponent(seg)))
    .join('/');
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    `host:${params.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const sts = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const h = (k: Buffer | string, d: string) =>
    createHmac('sha256', k).update(d).digest();
  const sig = createHmac(
    'sha256',
    h(
      h(h(h('AWS4' + params.secretAccessKey, dateStamp), region), 's3'),
      'aws4_request',
    ),
  )
    .update(sts)
    .digest('hex');
  return `${canonicalQuery}&X-Amz-Signature=${sig}`;
}

/** Presigned PUT query (SigV4, UNSIGNED-PAYLOAD, signed header `host`). */
export function presignPutQuery(params: {
  host: string;
  path: string;
  accessKeyId: string;
  secretAccessKey: string;
  expires?: number;
}): string {
  const enc = (v: string) =>
    encodeURIComponent(v).replace(
      /[!'()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
    );
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/us-east-1/s3/aws4_request`;
  const q: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${params.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(params.expires ?? 300),
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Content-Sha256': 'UNSIGNED-PAYLOAD',
  };
  const canonicalQuery = Object.keys(q)
    .sort()
    .map((k) => `${enc(k)}=${enc(q[k])}`)
    .join('&');
  const canonicalUri = params.path
    .split('/')
    .map((seg) => enc(decodeURIComponent(seg)))
    .join('/');
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    `host:${params.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const sts = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const hm = (k: Buffer | string, d: string) =>
    createHmac('sha256', k).update(d).digest();
  const sig = createHmac(
    'sha256',
    hm(
      hm(hm(hm('AWS4' + params.secretAccessKey, dateStamp), 'us-east-1'), 's3'),
      'aws4_request',
    ),
  )
    .update(sts)
    .digest('hex');
  return `${canonicalQuery}&X-Amz-Signature=${sig}`;
}
