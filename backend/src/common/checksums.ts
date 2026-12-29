import { createHash, type Hash } from 'crypto';
import { Transform } from 'stream';

/** Checksum algorithms S3 accepts in `x-amz-checksum-*` headers and trailers. */
export type ChecksumAlgorithm = 'crc32' | 'crc32c' | 'sha1' | 'sha256';

export const CHECKSUM_HEADERS: Record<ChecksumAlgorithm, string> = {
  crc32: 'x-amz-checksum-crc32',
  crc32c: 'x-amz-checksum-crc32c',
  sha1: 'x-amz-checksum-sha1',
  sha256: 'x-amz-checksum-sha256',
};

const RAW_LENGTH: Record<ChecksumAlgorithm, number> = {
  crc32: 4,
  crc32c: 4,
  sha1: 20,
  sha256: 32,
};

/** S3 error raised while validating digests; `code` is the S3 error code. */
export class DigestError extends Error {
  readonly status = 400;
  constructor(
    readonly code:
      | 'InvalidDigest'
      | 'BadDigest'
      | 'InvalidRequest'
      | 'XAmzContentSHA256Mismatch',
    message: string,
  ) {
    super(message);
  }
}

function makeCrcTable(poly: number): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ poly : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

/** Reflected CRC with a table; instances are incremental. */
class Crc {
  private crc = 0xffffffff;
  constructor(private readonly table: Uint32Array) {}
  update(chunk: Buffer): void {
    let c = this.crc;
    const t = this.table;
    for (let i = 0; i < chunk.length; i++) {
      c = t[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
    }
    this.crc = c;
  }
  /** Big-endian 4 byte digest, the encoding S3 uses before base64. */
  digest(): Buffer {
    const out = Buffer.alloc(4);
    out.writeUInt32BE((this.crc ^ 0xffffffff) >>> 0);
    return out;
  }
}

const CRC32_TABLE = makeCrcTable(0xedb88320);
const CRC32C_TABLE = makeCrcTable(0x82f63b78);

export class Crc32 extends Crc {
  constructor() {
    super(CRC32_TABLE);
  }
}

export class Crc32c extends Crc {
  constructor() {
    super(CRC32C_TABLE);
  }
}

/** Decodes `Content-MD5` (base64 of the 16 byte digest); throws `InvalidDigest` otherwise. */
export function validateContentMd5Header(value: string): Buffer {
  const trimmed = value.trim();
  if (
    !/^[A-Za-z0-9+/]{22}==$/.test(trimmed) ||
    Buffer.from(trimmed, 'base64').length !== 16
  ) {
    throw new DigestError(
      'InvalidDigest',
      'The Content-MD5 you specified is not valid.',
    );
  }
  return Buffer.from(trimmed, 'base64');
}

export type DeclaredChecksum = {
  algorithm: ChecksumAlgorithm;
  header: string;
  /** Decoded expected digest. */
  expected: Buffer;
};

/** Decodes one `x-amz-checksum-*` value, checking encoding and length for its algorithm. */
export function decodeChecksumValue(
  algorithm: ChecksumAlgorithm,
  value: string,
): Buffer {
  const trimmed = value.trim();
  const raw = Buffer.from(trimmed, 'base64');
  if (
    !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) ||
    raw.length !== RAW_LENGTH[algorithm] ||
    raw.toString('base64') !== trimmed
  ) {
    throw new DigestError(
      'InvalidRequest',
      `Value for ${CHECKSUM_HEADERS[algorithm]} header is invalid.`,
    );
  }
  return raw;
}

/**
 * Finds the checksum a request declares in its headers (at most one is allowed).
 * Headers such as `x-amz-sdk-checksum-algorithm` only name an algorithm and declare no value.
 */
export function parseChecksumHeaders(
  headers: Record<string, string | string[] | undefined>,
): DeclaredChecksum | undefined {
  const found: DeclaredChecksum[] = [];
  for (const algorithm of Object.keys(
    CHECKSUM_HEADERS,
  ) as ChecksumAlgorithm[]) {
    const header = CHECKSUM_HEADERS[algorithm];
    const v = headers[header];
    if (typeof v === 'string' && v.length > 0) {
      found.push({
        algorithm,
        header,
        expected: decodeChecksumValue(algorithm, v),
      });
    }
  }
  if (found.length > 1) {
    throw new DigestError(
      'InvalidRequest',
      'Expecting a single x-amz-checksum- header. Multiple checksum Types are not allowed.',
    );
  }
  return found[0];
}

export type DigestOptions = {
  md5?: boolean;
  sha256?: boolean;
  algorithm?: ChecksumAlgorithm;
};

export type DigestResult = {
  size: number;
  md5?: Buffer;
  sha256?: Buffer;
  checksum?: Buffer;
  algorithm?: ChecksumAlgorithm;
};

export type DigestTransform = Transform & { result(): DigestResult };

type Updatable = { update(b: Buffer): unknown };

/** Pass-through transform that computes the requested digests in one pass over the data. */
export function createDigestTransform(opts: DigestOptions): DigestTransform {
  const md5: Hash | undefined = opts.md5 ? createHash('md5') : undefined;
  const sha256: Hash | undefined = opts.sha256
    ? createHash('sha256')
    : undefined;
  let checksum: (Updatable & { digest(): Buffer }) | undefined;
  switch (opts.algorithm) {
    case 'crc32':
      checksum = new Crc32();
      break;
    case 'crc32c':
      checksum = new Crc32c();
      break;
    case 'sha1': {
      const h = createHash('sha1');
      checksum = { update: (b) => h.update(b), digest: () => h.digest() };
      break;
    }
    case 'sha256': {
      const h = createHash('sha256');
      checksum = { update: (b) => h.update(b), digest: () => h.digest() };
      break;
    }
    default:
      checksum = undefined;
  }
  let size = 0;
  let done: DigestResult | undefined;
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      md5?.update(chunk);
      sha256?.update(chunk);
      checksum?.update(chunk);
      cb(null, chunk);
    },
  }) as DigestTransform;
  t.result = () => {
    done ??= {
      size,
      md5: md5?.digest(),
      sha256: sha256?.digest(),
      checksum: checksum?.digest(),
      algorithm: opts.algorithm,
    };
    return done;
  };
  return t;
}
