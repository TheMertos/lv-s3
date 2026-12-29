import type { Readable } from 'stream';
import type { StorageService } from '../storage/storage.service';
import { ToolError } from './tool-registry';
import { escapeForDisplay } from './validate';

/**
 * Reads at most `max` bytes of an object through the SAME `StorageService.getObjectStream` the admin download uses
 * (so a sealed bucket is decrypted by exactly that code). The size is checked BEFORE a single byte is read, and the
 * stream is destroyed the moment it exceeds the cap, so memory stays bounded even if the object grew in between.
 */
export async function readBounded(
  storage: StorageService,
  bucket: string,
  key: string,
  max: number,
  tooLargeMessage: string,
): Promise<{ data: Buffer; size: number }> {
  let info: { size: number };
  try {
    info = await storage.headObject(bucket, key);
  } catch {
    throw new ToolError('not_found', 'object not found');
  }
  if (info.size > max) throw new ToolError('too_large', tooLargeMessage);
  let opened: { stream: Readable; size: number };
  try {
    opened = await storage.getObjectStream(bucket, key);
  } catch {
    throw new ToolError('not_found', 'object not found');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of opened.stream) {
      const b = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as Uint8Array);
      total += b.length;
      if (total > max) {
        opened.stream.destroy();
        throw new ToolError('too_large', tooLargeMessage);
      }
      chunks.push(b);
    }
  } catch (e) {
    if (e instanceof ToolError) throw e;
    // a sealed object that fails its integrity check, or a read error: no detail to the client
    throw new ToolError('not_found', 'object could not be read');
  }
  return { data: Buffer.concat(chunks, total), size: total };
}

/** True when the bytes are valid UTF-8 with no NUL, so they can be shown as text without mojibake. */
export function decodeUtf8Strict(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

/** Object listing entry with the key as a plain JSON string (control characters stay escaped by JSON itself). */
export type ListedKey = { key: string; size: number; lastModified: string };

/**
 * Enumerates keys under a prefix, stopping after `cap + 1`. Returns whether the cap was exceeded so a caller can
 * refuse instead of walking a bucket of millions of keys. Pages through `listObjects` with its own continuation.
 */
export async function enumerateBounded(
  storage: StorageService,
  bucket: string,
  prefix: string,
  cap: number,
): Promise<{ keys: ListedKey[]; totalBytes: number; exceeded: boolean }> {
  const keys: ListedKey[] = [];
  let totalBytes = 0;
  let after: string | undefined;
  // `listForS3` collects keys only and reads size/mtime/ETag for the returned page, unlike `listObjects`, which
  // hashes every file of the bucket before it paginates.
  const page = Math.min(1000, cap + 1);
  for (;;) {
    const res = await storage.listForS3(bucket, {
      prefix,
      maxKeys: page,
      after,
    });
    for (const o of res.objects) {
      if (keys.length >= cap) return { keys, totalBytes, exceeded: true };
      keys.push({
        key: o.key,
        size: o.size,
        lastModified: o.lastModified.toISOString(),
      });
      totalBytes += o.size;
    }
    if (!res.isTruncated || !res.nextMarker) {
      return { keys, totalBytes, exceeded: false };
    }
    after = res.nextMarker;
  }
}

/** Short, escaped list of example keys for an approval summary (what the human actually reads). */
export function exampleKeys(keys: { key: string }[], n = 20): string[] {
  return keys.slice(0, n).map((k) => escapeForDisplay(k.key, 200));
}

export function untrusted<T extends Record<string, unknown>>(
  body: T,
): { untrusted: true } & T {
  return { untrusted: true, ...body };
}
