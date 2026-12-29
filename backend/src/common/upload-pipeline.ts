import { timingSafeEqual } from 'crypto';
import { Transform } from 'stream';
import type { IncomingHttpHeaders } from 'http';
import {
  createAwsChunkedDecoder,
  AwsChunkedError,
  type AwsChunkedDecoder,
  type AwsChunkedMode,
  type SigningContext,
} from './aws-chunked';
import {
  CHECKSUM_HEADERS,
  DigestError,
  createDigestTransform,
  decodeChecksumValue,
  parseChecksumHeaders,
  validateContentMd5Header,
  type ChecksumAlgorithm,
  type DeclaredChecksum,
  type DigestResult,
  type DigestTransform,
} from './checksums';

/** Error with the S3 error code, HTTP status and message to answer a failed upload with. */
export class UploadIntegrityError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type UploadVerification = {
  /** Digest facts of the stored payload. */
  digest: DigestResult;
  /** Checksum that was verified (header or trailer), to store and echo. */
  checksum?: { algorithm: ChecksumAlgorithm; value: string };
};

export type UploadPipeline = {
  /** Decoded, hashed payload; hand this to `streamToFile` instead of the request. */
  stream: Transform;
  /** Call when the stream has been fully written and BEFORE publishing; throws UploadIntegrityError. */
  verify(): UploadVerification;
  /** True when the request body used aws-chunked framing. */
  chunked: boolean;
};

const STREAMING_MODES: Record<string, AwsChunkedMode> = {
  'STREAMING-UNSIGNED-PAYLOAD-TRAILER': 'unsigned-trailer',
  'STREAMING-AWS4-HMAC-SHA256-PAYLOAD': 'signed',
  'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER': 'signed-trailer',
};

function header(h: IncomingHttpHeaders, name: string): string | undefined {
  const v = h[name];
  return typeof v === 'string' ? v : undefined;
}

/** Maps decoder/digest errors onto the S3 error to answer with. */
export function toIntegrityError(e: unknown): UploadIntegrityError | undefined {
  if (e instanceof UploadIntegrityError) return e;
  if (e instanceof AwsChunkedError) {
    return new UploadIntegrityError(e.status, e.code, e.message);
  }
  if (e instanceof DigestError) {
    return new UploadIntegrityError(e.status, e.code, e.message);
  }
  return undefined;
}

/** True when the payload hash header or encoding says the body is aws-chunked. */
export function isAwsChunkedRequest(h: IncomingHttpHeaders): boolean {
  const sha = header(h, 'x-amz-content-sha256') ?? '';
  const enc = (header(h, 'content-encoding') ?? '').toLowerCase();
  return (
    sha.startsWith('STREAMING-') ||
    enc
      .split(',')
      .map((s) => s.trim())
      .includes('aws-chunked')
  );
}

/** Removes `aws-chunked` from a Content-Encoding value; returns undefined when nothing is left. */
export function stripAwsChunked(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const rest = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'aws-chunked');
  return rest.length ? rest.join(', ') : undefined;
}

function safeEq(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Builds the receive pipeline of one PutObject / UploadPart body: aws-chunked decoding (with chunk
 * signature chaining), digest computation and, once the data is complete, verification of
 * Content-MD5, x-amz-checksum-* (header or trailer) and the signed x-amz-content-sha256.
 *
 * @param source request stream
 * @param headers request headers
 * @param signing signing context of a verified header signature (required for signed streaming)
 */
export function createUploadPipeline(
  source: NodeJS.ReadableStream,
  headers: IncomingHttpHeaders,
  signing?: SigningContext,
): UploadPipeline {
  const sha = header(headers, 'x-amz-content-sha256');
  const streamingMode = sha ? STREAMING_MODES[sha] : undefined;
  if (sha?.startsWith('STREAMING-') && !streamingMode) {
    throw new UploadIntegrityError(
      501,
      'NotImplemented',
      `${sha} is not supported`,
    );
  }
  const encodingSaysChunked = (header(headers, 'content-encoding') ?? '')
    .toLowerCase()
    .includes('aws-chunked');
  if (encodingSaysChunked && !streamingMode) {
    throw new UploadIntegrityError(
      400,
      'InvalidRequest',
      'Content-Encoding aws-chunked requires an x-amz-content-sha256 STREAMING-* value',
    );
  }
  if (
    streamingMode &&
    streamingMode !== 'unsigned-trailer' &&
    signing === undefined
  ) {
    // Chunk signatures chain from a verified header signature; presigned and anonymous requests have none.
    throw new UploadIntegrityError(
      400,
      'InvalidRequest',
      'Signed streaming payloads require header authentication',
    );
  }

  const md5Header = header(headers, 'content-md5');
  const expectedMd5 =
    md5Header !== undefined ? validateContentMd5Header(md5Header) : undefined;
  const declared: DeclaredChecksum | undefined = parseChecksumHeaders(headers);
  const signedSha256 =
    sha && /^[0-9a-f]{64}$/.test(sha) ? Buffer.from(sha, 'hex') : undefined;

  let decodedLength: number | undefined;
  const decodedHeader = header(headers, 'x-amz-decoded-content-length');
  if (decodedHeader !== undefined) {
    if (!/^\d+$/.test(decodedHeader)) {
      throw new UploadIntegrityError(
        400,
        'InvalidRequest',
        'x-amz-decoded-content-length is not a number',
      );
    }
    decodedLength = Number(decodedHeader);
  } else if (streamingMode) {
    throw new UploadIntegrityError(
      411,
      'MissingContentLength',
      'x-amz-decoded-content-length is required for aws-chunked uploads',
    );
  }

  // The trailer announces which checksum will follow; pick the algorithm up front so it is
  // computed while streaming.
  let trailerAlgorithm: ChecksumAlgorithm | undefined;
  const trailerHeader = (header(headers, 'x-amz-trailer') ?? '').toLowerCase();
  if (trailerHeader) {
    const names = trailerHeader.split(',').map((s) => s.trim());
    for (const algorithm of Object.keys(
      CHECKSUM_HEADERS,
    ) as ChecksumAlgorithm[]) {
      if (names.includes(CHECKSUM_HEADERS[algorithm]))
        trailerAlgorithm = algorithm;
    }
  }
  if (declared && trailerAlgorithm) {
    throw new UploadIntegrityError(
      400,
      'InvalidRequest',
      'Checksum was sent both as a header and as a trailer',
    );
  }

  const algorithm = declared?.algorithm ?? trailerAlgorithm;
  const digest: DigestTransform = createDigestTransform({
    md5: true,
    sha256: signedSha256 !== undefined,
    algorithm,
  });

  // The consumer (`pipeline` in streamToFile) removes its own listeners as soon as it has settled, but a
  // failure destroys this stream asynchronously. A permanent listener keeps that late 'error' event from
  // becoming an uncaught exception that would take the whole process down on a client's bad body.
  digest.on('error', () => undefined);

  // One readable that yields the decoded, hashed payload for every mode.
  let decoder: AwsChunkedDecoder | undefined;
  if (streamingMode) {
    decoder = createAwsChunkedDecoder({
      mode: streamingMode,
      signing: streamingMode === 'unsigned-trailer' ? undefined : signing,
      decodedLength,
    });
    // pipe() does not forward errors, so each hop forwards its own to the next one. After a decoder
    // failure the request is unpiped and drained, so no further bytes are written into dead streams.
    source.on('error', (e) => decoder!.destroy(e as Error));
    decoder.on('error', (e) => {
      source.unpipe(decoder);
      (source as NodeJS.ReadableStream & { resume(): void }).resume();
      digest.destroy(e);
    });
    source.pipe(decoder).pipe(digest);
  } else {
    source.on('error', (e) => digest.destroy(e as Error));
    source.pipe(digest);
  }

  const verify = (): UploadVerification => {
    const r = digest.result();
    if (decodedLength !== undefined && r.size !== decodedLength) {
      throw new UploadIntegrityError(
        400,
        'IncompleteBody',
        'You did not provide the number of bytes specified by the Content-Length HTTP header',
      );
    }
    if (expectedMd5 && !safeEq(r.md5!, expectedMd5)) {
      throw new UploadIntegrityError(
        400,
        'BadDigest',
        'The Content-MD5 you specified did not match what we received.',
      );
    }
    if (signedSha256 && !safeEq(r.sha256!, signedSha256)) {
      throw new UploadIntegrityError(
        400,
        'XAmzContentSHA256Mismatch',
        'The provided x-amz-content-sha256 header does not match what was computed.',
      );
    }
    let checksum: UploadVerification['checksum'];
    if (declared) {
      if (!safeEq(r.checksum!, declared.expected)) {
        throw new UploadIntegrityError(
          400,
          'BadDigest',
          `The ${declared.header} you specified did not match the calculated checksum.`,
        );
      }
      checksum = {
        algorithm: declared.algorithm,
        value: declared.expected.toString('base64'),
      };
    } else if (trailerAlgorithm) {
      const given = decoder?.trailers()[CHECKSUM_HEADERS[trailerAlgorithm]];
      if (given === undefined) {
        throw new UploadIntegrityError(
          400,
          'InvalidRequest',
          'The announced trailing checksum was not sent',
        );
      }
      let expected: Buffer;
      try {
        expected = decodeChecksumValue(trailerAlgorithm, given);
      } catch (e) {
        throw toIntegrityError(e) ?? e;
      }
      if (!safeEq(r.checksum!, expected)) {
        throw new UploadIntegrityError(
          400,
          'BadDigest',
          `The ${CHECKSUM_HEADERS[trailerAlgorithm]} you specified did not match the calculated checksum.`,
        );
      }
      checksum = { algorithm: trailerAlgorithm, value: given };
    }
    return { digest: r, checksum };
  };

  return {
    stream: digest,
    verify,
    chunked: streamingMode !== undefined,
  };
}
