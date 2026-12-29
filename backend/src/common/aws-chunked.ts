import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { Transform, type TransformCallback } from 'stream';

/** Everything needed to verify the chunk signature chain of a SigV4 streaming upload. */
export type SigningContext = {
  /** Derived signing key (date/region/s3/aws4_request). */
  kSigning: Buffer;
  /** `x-amz-date` of the request. */
  amzDate: string;
  /** Credential scope `date/region/s3/aws4_request`. */
  scope: string;
  /** Signature of the request itself (the seed of the chain). */
  seedSignature: string;
};

export type AwsChunkedMode = 'unsigned-trailer' | 'signed' | 'signed-trailer';

export type AwsChunkedOptions = {
  mode: AwsChunkedMode;
  /** Required for the signed modes. */
  signing?: SigningContext;
  /** `x-amz-decoded-content-length`: the payload size the client declares. */
  decodedLength?: number;
  /** Upper bound for a single chunk (default 64 MiB). */
  maxChunkBytes?: number;
};

/** Error with the S3 code to answer with. */
export class AwsChunkedError extends Error {
  readonly status: number;
  constructor(
    readonly code:
      | 'IncompleteBody'
      | 'InvalidRequest'
      | 'SignatureDoesNotMatch',
    message: string,
  ) {
    super(message);
    this.status = code === 'SignatureDoesNotMatch' ? 403 : 400;
  }
}

export type AwsChunkedDecoder = Transform & {
  /** Trailer headers (lower-case names) after the stream has ended. */
  trailers(): Record<string, string>;
};

const MAX_HEADER_LINE = 4096;
const MAX_TRAILER_BYTES = 8192;
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

const sha256hex = (b: Buffer | string): string =>
  createHash('sha256').update(b).digest('hex');

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

type State = 'header' | 'data' | 'data-crlf' | 'trailer' | 'done';

/**
 * Decodes an `aws-chunked` request body (STREAMING-UNSIGNED-PAYLOAD-TRAILER,
 * STREAMING-AWS4-HMAC-SHA256-PAYLOAD and STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER).
 * Emits only payload bytes. In the signed modes a chunk's data is held back until its
 * signature has been verified, so tampered bytes are never forwarded.
 */
export function createAwsChunkedDecoder(
  opts: AwsChunkedOptions,
): AwsChunkedDecoder {
  const signed = opts.mode !== 'unsigned-trailer';
  const withTrailer = opts.mode !== 'signed';
  const maxChunk = opts.maxChunkBytes ?? 64 * 1024 * 1024;
  if (signed && !opts.signing) {
    throw new AwsChunkedError('InvalidRequest', 'signing context missing');
  }
  const signing = opts.signing;

  let state: State = 'header';
  let line: Buffer = Buffer.alloc(0);
  let chunkLeft = 0;
  let chunkSize = 0;
  let chunkSig = '';
  let chunkHash = createHash('sha256');
  let held: Buffer[] = [];
  let prevSig = signing?.seedSignature ?? '';
  let total = 0;
  let sawFinal = false;
  let failed = false;
  let trailerRaw = '';
  const trailerMap: Record<string, string> = {};

  const fail = (
    code: 'IncompleteBody' | 'InvalidRequest' | 'SignatureDoesNotMatch',
    msg: string,
  ): never => {
    throw new AwsChunkedError(code, msg);
  };

  const verifyChunk = (): void => {
    if (!signed || !signing) return;
    const sts = [
      'AWS4-HMAC-SHA256-PAYLOAD',
      signing.amzDate,
      signing.scope,
      prevSig,
      EMPTY_SHA256,
      chunkHash.digest('hex'),
    ].join('\n');
    const expected = createHmac('sha256', signing.kSigning)
      .update(sts, 'utf8')
      .digest('hex');
    if (!safeEqualHex(chunkSig, expected)) {
      fail('SignatureDoesNotMatch', 'The chunk signature does not match');
    }
    prevSig = expected;
  };

  const parseHeaderLine = (text: string): void => {
    const semi = text.indexOf(';');
    const sizeText = semi === -1 ? text : text.slice(0, semi);
    if (!/^[0-9a-fA-F]{1,16}$/.test(sizeText)) {
      fail('InvalidRequest', 'Malformed chunk header');
    }
    const size = parseInt(sizeText, 16);
    if (!Number.isSafeInteger(size) || size > maxChunk) {
      fail('InvalidRequest', 'Chunk size is not acceptable');
    }
    if (signed) {
      const m = /^chunk-signature=([0-9a-fA-F]{64})$/.exec(
        semi === -1 ? '' : text.slice(semi + 1),
      );
      if (!m) fail('SignatureDoesNotMatch', 'Chunk signature missing');
      chunkSig = m![1].toLowerCase();
    }
    chunkSize = size;
    chunkLeft = size;
    chunkHash = createHash('sha256');
    held = [];
    if (size === 0) {
      sawFinal = true;
      verifyChunk();
      state = withTrailer ? 'trailer' : 'done';
      if (!withTrailer) state = 'trailer'; // consume the closing CRLF
    } else {
      state = 'data';
    }
  };

  const finishTrailer = (): void => {
    const text = trailerRaw;
    const lines = text.split('\r\n').filter((l) => l.length > 0);
    const sigLines = lines.filter((l) =>
      l.toLowerCase().startsWith('x-amz-trailer-signature:'),
    );
    const dataLines = lines.filter(
      (l) => !l.toLowerCase().startsWith('x-amz-trailer-signature:'),
    );
    for (const l of dataLines) {
      const i = l.indexOf(':');
      if (i < 1) fail('InvalidRequest', 'Malformed trailer');
      trailerMap[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
    }
    if (opts.mode === 'signed-trailer' && signing) {
      if (sigLines.length !== 1) {
        fail('SignatureDoesNotMatch', 'Trailer signature missing');
      }
      const given = sigLines[0].slice(sigLines[0].indexOf(':') + 1).trim();
      const canonical = dataLines.map((l) => `${l}\n`).join('');
      const sts = [
        'AWS4-HMAC-SHA256-TRAILER',
        signing.amzDate,
        signing.scope,
        prevSig,
        sha256hex(canonical),
      ].join('\n');
      const expected = createHmac('sha256', signing.kSigning)
        .update(sts, 'utf8')
        .digest('hex');
      if (!safeEqualHex(given.toLowerCase(), expected)) {
        fail('SignatureDoesNotMatch', 'The trailer signature does not match');
      }
    }
    if (opts.decodedLength !== undefined && total !== opts.decodedLength) {
      fail(
        'IncompleteBody',
        'The request body is shorter or longer than x-amz-decoded-content-length',
      );
    }
    state = 'done';
  };

  const dec = new Transform({
    transform(chunk: Buffer, _enc: string, cb: TransformCallback) {
      // After a failure the stream is being torn down; later writes must not raise a second error.
      if (failed) {
        cb();
        return;
      }
      try {
        let pos = 0;
        while (pos < chunk.length) {
          if (state === 'done') {
            // Anything after the terminator is not part of the body.
            fail('InvalidRequest', 'Unexpected data after the final chunk');
          }
          if (state === 'header' || state === 'trailer') {
            const nl = chunk.indexOf(0x0a, pos);
            const end = nl === -1 ? chunk.length : nl + 1;
            line = Buffer.concat([line, chunk.subarray(pos, end)]);
            pos = end;
            const limit =
              state === 'header' ? MAX_HEADER_LINE : MAX_TRAILER_BYTES;
            if (line.length > limit && nl === -1) {
              fail('InvalidRequest', 'Header line too long');
            }
            if (nl === -1) continue;
            if (state === 'header') {
              const text = line.toString('latin1');
              line = Buffer.alloc(0);
              if (!text.endsWith('\r\n')) {
                fail('InvalidRequest', 'Chunk header must end with CRLF');
              }
              parseHeaderLine(text.slice(0, -2));
              continue;
            }
            // trailer: accumulate lines until an empty line
            const text = line.toString('latin1');
            line = Buffer.alloc(0);
            if (text === '\r\n') {
              finishTrailer();
              continue;
            }
            trailerRaw += text;
            if (trailerRaw.length > MAX_TRAILER_BYTES) {
              fail('InvalidRequest', 'Trailer too large');
            }
            continue;
          }
          if (state === 'data') {
            const take = Math.min(chunkLeft, chunk.length - pos);
            const piece = chunk.subarray(pos, pos + take);
            pos += take;
            chunkLeft -= take;
            total += take;
            if (
              opts.decodedLength !== undefined &&
              total > opts.decodedLength
            ) {
              fail(
                'IncompleteBody',
                'More data than x-amz-decoded-content-length',
              );
            }
            if (signed) {
              chunkHash.update(piece);
              held.push(Buffer.from(piece));
            } else {
              this.push(piece);
            }
            if (chunkLeft === 0) state = 'data-crlf';
            continue;
          }
          if (state === 'data-crlf') {
            // exactly CRLF after the data
            const need = 2 - line.length;
            const take = Math.min(need, chunk.length - pos);
            line = Buffer.concat([line, chunk.subarray(pos, pos + take)]);
            pos += take;
            if (line.length < 2) continue;
            if (line[0] !== 0x0d || line[1] !== 0x0a) {
              fail('InvalidRequest', 'Chunk data must be followed by CRLF');
            }
            line = Buffer.alloc(0);
            if (signed) {
              verifyChunk();
              for (const h of held) this.push(h);
              held = [];
            }
            void chunkSize;
            state = 'header';
          }
        }
        cb();
      } catch (e) {
        failed = true;
        cb(e as Error);
      }
    },
    flush(cb: TransformCallback) {
      if (failed) {
        cb();
        return;
      }
      if (state !== 'done' || !sawFinal) {
        cb(
          new AwsChunkedError('IncompleteBody', 'The request body ended early'),
        );
        return;
      }
      cb();
    },
  }) as AwsChunkedDecoder;
  dec.trailers = () => ({ ...trailerMap });
  return dec;
}
