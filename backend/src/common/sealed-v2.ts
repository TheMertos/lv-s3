import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import { createReadStream } from 'fs';
import { Readable } from 'stream';
import {
  AT_REST_MAGIC,
  openVerifiedPlaintextReadStream,
} from './object-at-rest';

/**
 * Sealed object format v2: AES-256-CTR with an independent HMAC per 64 KiB chunk, so a ranged read touches only
 * the chunks that cover the range instead of hashing and decrypting the whole file (format v1).
 *
 *   LVSE | 0x02 | u64 plaintextLen | u32 chunkSize | 16B IV |
 *   chunk 0 .. chunk n-1 (ciphertext, chunkSize bytes each, the last one shorter) |
 *   chunkMac 0 .. n-1 (32 B each) | 32B tableMac | u32 n
 *
 *   chunkMac[i] = HMAC(macKey, "c" | u64 i | ciphertext chunk i)          binds the chunk to its position
 *   tableMac    = HMAC(macKey, "t" | 0x02 | u64 len | u32 chunkSize | IV | chunkMac 0..n-1)
 *                                                                          binds length, truncation and the table
 *
 * v1 files stay readable forever: {@link openSealedRange} dispatches on the version byte. The writer for v1 is
 * unchanged, and v2 is opt-in (see openspec/changes/api-compat/design.md: 0.2.0 cannot read v2).
 */
export const SEALED_V2_VERSION = 2;
export const SEALED_V2_CHUNK_SIZE = 65536;

const MAC_LEN = 32;
const FIXED_HEADER = 4 + 1 + 8 + 4 + 16; // magic, version, len, chunkSize, IV
const TRAILER_FIXED = MAC_LEN + 4; // tableMac, u32 n

export class SealedIntegrityError extends Error {
  constructor(message = 'Sealed object integrity check failed') {
    super(message);
  }
}

type Header = {
  version: 1 | 2;
  size: number;
  chunkSize: number;
  iv: Buffer;
  chunks: number;
};

export type ReadObserver = {
  onRead?: (offset: number, length: number) => void;
};

async function readAt(
  fh: fs.FileHandle,
  offset: number,
  length: number,
  obs?: ReadObserver,
): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  if (length === 0) return buf;
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  obs?.onRead?.(offset, bytesRead);
  if (bytesRead !== length)
    throw new SealedIntegrityError('Sealed object is truncated');
  return buf;
}

const chunkCount = (size: number, chunkSize: number) =>
  size === 0 ? 0 : Math.ceil(size / chunkSize);

/** Version byte of a sealed file, or undefined when it is not sealed. */
export async function sealedVersionOf(
  file: string,
): Promise<1 | 2 | undefined> {
  const fh = await fs.open(file, 'r');
  try {
    const b = Buffer.alloc(5);
    const { bytesRead } = await fh.read(b, 0, 5, 0);
    if (bytesRead < 5 || !b.subarray(0, 4).equals(AT_REST_MAGIC))
      return undefined;
    return b[4] === 1 ? 1 : b[4] === 2 ? 2 : undefined;
  } finally {
    await fh.close();
  }
}

/** Logical (plaintext) size from the header only. */
export async function sealedLogicalSize(file: string): Promise<number> {
  const fh = await fs.open(file, 'r');
  try {
    const b = Buffer.alloc(13);
    await fh.read(b, 0, 13, 0);
    return Number(b.readBigUInt64BE(5));
  } finally {
    await fh.close();
  }
}

function tableMacOf(
  macKey: Buffer,
  h: Pick<Header, 'size' | 'chunkSize' | 'iv'>,
  macs: Buffer,
): Buffer {
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(h.size));
  const cs = Buffer.alloc(4);
  cs.writeUInt32BE(h.chunkSize);
  return crypto
    .createHmac('sha256', macKey)
    .update('t')
    .update(Buffer.from([SEALED_V2_VERSION]))
    .update(lenBuf)
    .update(cs)
    .update(h.iv)
    .update(macs)
    .digest();
}

function chunkMacOf(macKey: Buffer, index: number, ciphertext: Buffer): Buffer {
  const idx = Buffer.alloc(8);
  idx.writeBigUInt64BE(BigInt(index));
  return crypto
    .createHmac('sha256', macKey)
    .update('c')
    .update(idx)
    .update(ciphertext)
    .digest();
}

/** AES-CTR counter block for byte `offset` of the stream that starts at `iv`. */
function counterAt(iv: Buffer, blockIndex: number): Buffer {
  const out = Buffer.from(iv);
  // 128-bit big-endian add (the counter of AES-CTR in node/OpenSSL)
  let carry = BigInt(blockIndex);
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(out[i]) + (carry & 0xffn);
    out[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return out;
}

/** Writes `plainPath` to `outPath` as a v2 sealed file. */
export async function sealPlaintextFileV2(
  plainPath: string,
  outPath: string,
  encKey: Buffer,
  macKey: Buffer,
): Promise<void> {
  const st = await fs.stat(plainPath);
  const iv = crypto.randomBytes(16);
  const n = chunkCount(st.size, SEALED_V2_CHUNK_SIZE);
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(st.size));
  const cs = Buffer.alloc(4);
  cs.writeUInt32BE(SEALED_V2_CHUNK_SIZE);
  const out = await fs.open(outPath, 'w');
  try {
    await out.write(
      Buffer.concat([
        AT_REST_MAGIC,
        Buffer.from([SEALED_V2_VERSION]),
        lenBuf,
        cs,
        iv,
      ]),
    );
    // one CTR stream over the whole plaintext: chunk boundaries are multiples of 16, so the keystream is seekable
    const cipher = crypto.createCipheriv('aes-256-ctr', encKey, iv);
    const macs: Buffer[] = [];
    const src = createReadStream(plainPath, {
      highWaterMark: SEALED_V2_CHUNK_SIZE,
    });
    let pending = Buffer.alloc(0);
    let index = 0;
    const flush = async (plain: Buffer) => {
      const ct = cipher.update(plain);
      macs.push(chunkMacOf(macKey, index++, ct));
      await out.write(ct);
    };
    for await (const piece of src) {
      pending = Buffer.concat([pending, piece as Buffer]);
      while (pending.length >= SEALED_V2_CHUNK_SIZE) {
        await flush(pending.subarray(0, SEALED_V2_CHUNK_SIZE));
        pending = pending.subarray(SEALED_V2_CHUNK_SIZE);
      }
    }
    if (pending.length > 0) await flush(pending);
    cipher.final();
    const table = Buffer.concat(macs);
    const nBuf = Buffer.alloc(4);
    nBuf.writeUInt32BE(n);
    await out.write(
      Buffer.concat([
        table,
        tableMacOf(
          macKey,
          { size: st.size, chunkSize: SEALED_V2_CHUNK_SIZE, iv },
          table,
        ),
        nBuf,
      ]),
    );
  } finally {
    await out.close();
  }
}

async function readHeader(
  fh: fs.FileHandle,
  fileSize: number,
  obs?: ReadObserver,
): Promise<Header> {
  const b = await readAt(fh, 0, Math.min(FIXED_HEADER, fileSize), obs).catch(
    () => {
      throw new SealedIntegrityError('Sealed object is truncated');
    },
  );
  if (b.length < 5 || !b.subarray(0, 4).equals(AT_REST_MAGIC)) {
    throw new Error('Not a sealed object');
  }
  if (b[4] === 1) {
    return {
      version: 1,
      size: Number(b.readBigUInt64BE(5)),
      chunkSize: 0,
      iv: Buffer.alloc(16),
      chunks: 0,
    };
  }
  if (b[4] !== 2 || b.length < FIXED_HEADER)
    throw new SealedIntegrityError('Unsupported sealed object version');
  const size = Number(b.readBigUInt64BE(5));
  const chunkSize = b.readUInt32BE(13);
  if (chunkSize < 16 || chunkSize % 16 !== 0 || chunkSize > 16 * 1024 * 1024) {
    throw new SealedIntegrityError('Invalid chunk size');
  }
  return {
    version: 2,
    size,
    chunkSize,
    iv: Buffer.from(b.subarray(17, 33)),
    chunks: chunkCount(size, chunkSize),
  };
}

/**
 * Opens a verified plaintext stream of a sealed file (v1 or v2), optionally restricted to an inclusive byte range.
 * v1: whole-file MAC then slice (as before). v2: only the chunks that cover the range are read and verified.
 */
export async function openSealedRange(
  file: string,
  encKey: Buffer,
  macKey: Buffer,
  range?: { start: number; end: number },
  obs?: ReadObserver,
): Promise<{ stream: Readable; size: number; mtime: Date }> {
  const st = await fs.stat(file);
  const fh = await fs.open(file, 'r');
  let h: Header;
  try {
    h = await readHeader(fh, st.size, obs);
  } catch (e) {
    await fh.close();
    throw e;
  }
  if (h.version === 1) {
    await fh.close();
    const opened = await openVerifiedPlaintextReadStream(file, encKey, macKey);
    if (!range) return opened;
    return {
      ...opened,
      stream: sliceV1(opened.stream, range.start, range.end),
    };
  }

  try {
    const expectedLen =
      FIXED_HEADER + h.size + h.chunks * MAC_LEN + TRAILER_FIXED;
    if (st.size !== expectedLen)
      throw new SealedIntegrityError('Sealed object has the wrong length');
    const trailer = await readAt(
      fh,
      st.size - TRAILER_FIXED,
      TRAILER_FIXED,
      obs,
    );
    if (trailer.readUInt32BE(MAC_LEN) !== h.chunks)
      throw new SealedIntegrityError();
    const tableOffset = FIXED_HEADER + h.size;
    const table = await readAt(fh, tableOffset, h.chunks * MAC_LEN, obs);
    const want = tableMacOf(macKey, h, table);
    if (!crypto.timingSafeEqual(want, trailer.subarray(0, MAC_LEN)))
      throw new SealedIntegrityError();
  } catch (e) {
    await fh.close();
    throw e;
  }

  const start = range ? range.start : 0;
  const end = range ? Math.min(range.end, h.size - 1) : h.size - 1;
  if (h.size === 0 || start > end) {
    await fh.close();
    return {
      stream: Readable.from([] as Buffer[]),
      size: h.size,
      mtime: st.mtime,
    };
  }
  const first = Math.floor(start / h.chunkSize);
  const last = Math.floor(end / h.chunkSize);
  const tableOffset = FIXED_HEADER + h.size;

  async function* generate(): AsyncGenerator<Buffer> {
    try {
      for (let i = first; i <= last; i++) {
        const ctLen = Math.min(h.chunkSize, h.size - i * h.chunkSize);
        const ct = await readAt(fh, FIXED_HEADER + i * h.chunkSize, ctLen, obs);
        const mac = await readAt(fh, tableOffset + i * MAC_LEN, MAC_LEN, obs);
        if (!crypto.timingSafeEqual(chunkMacOf(macKey, i, ct), mac))
          throw new SealedIntegrityError();
        const decipher = crypto.createDecipheriv(
          'aes-256-ctr',
          encKey,
          counterAt(h.iv, (i * h.chunkSize) / 16),
        );
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
        const from = i === first ? start - i * h.chunkSize : 0;
        const to = i === last ? end - i * h.chunkSize + 1 : plain.length;
        yield plain.subarray(from, to);
      }
    } finally {
      await fh.close();
    }
  }
  return {
    stream: Readable.from(generate(), { objectMode: false }),
    size: h.size,
    mtime: st.mtime,
  };
}

/** Plain inclusive slice of a v1 plaintext stream. */
function sliceV1(source: Readable, start: number, end: number): Readable {
  let pos = 0;
  async function* gen(): AsyncGenerator<Buffer> {
    for await (const chunk of source) {
      const buf = chunk as Buffer;
      const from = Math.max(start - pos, 0);
      const to = Math.min(end - pos + 1, buf.length);
      if (to > from) yield buf.subarray(from, to);
      pos += buf.length;
      if (pos > end) {
        source.destroy();
        return;
      }
    }
  }
  return Readable.from(gen(), { objectMode: false });
}
