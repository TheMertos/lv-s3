# Design

## Context

Routing in `S3Controller.handle` is by path segment count and a few query flags; unknown bucket-level queries fall into one `404 NoSuchBucket`.
Sealed format v1: `LVSE | ver=1 | u64 len | 16B IV | ciphertext | 32B HMAC(ver,len,iv,ciphertext)`. One MAC over everything: any range
read must first hash the whole file (`verifySealedObjectMac`) and then decrypt from byte 0 (`sliceStream`).

## Goals / Non-Goals

**Goals:** v1 list, DeleteObjects, location, multi-range, O(range) sealed reads, zero risk for existing sealed data.
**Non-Goals:** ListObjectVersions, ACL/policy APIs (explicit 501), SelectObjectContent, Torrent.

## Decisions

### Sealed v2: independent chunk MACs + a header MAC over the MAC table
Layout: `LVSE | 2 | u64 len | u32 chunkSize(65536) | 16B IV | chunks... | MAC table (32B x nChunks) | 32B tableMac | u32 nChunks`.
`chunkMac[i] = HMAC(macKey, "c" | u64 i | ciphertext chunk i)` binds index so chunks cannot be swapped. `tableMac = HMAC(macKey, version|len|chunkSize|IV|chunkMacs)` binds
length and truncation. Reading range [a,b]: read header + trailer (constant), read the MAC entries covering the chunks, read and verify those chunks, set CTR to
`IV + floor(a/16)` and discard `a mod 16` bytes. The `tableMac` is verified once per open by hashing only the MAC table (32 B per 64 KiB = 0.05 % of the object).
*Alternative considered:* AES-GCM per chunk (nonce = chunk index) - rejected: GCM tags are 16 B and the nonce discipline with random IV needs a derived key per object; CTR+HMAC reuses the existing, reviewed key schedule and only changes framing.
*Alternative considered:* keep one MAC and add an unauthenticated range read - rejected: would serve unauthenticated plaintext, defeating the point of sealing.

### Compatibility: v1 readable forever, v2 written only on opt-in
The reader dispatches on the version byte. 0.2.0 only knows v1 and would see a v2 file as "Invalid sealed object" (breaking the rollback line), so the default writer stays v1
(`AT_REST_FORMAT_VERSION=1`) and v2 is opt-in with a documented warning (rollback to 0.2.0 loses v2 objects). This honours "0.2.0 must still run on the migrated data".
Migration is explicit (`reseal`), restartable, one object at a time, temp + rename, guarded by size+mtime recheck.
*Alternative considered:* switch the default to v2 immediately and migrate at startup - rejected: irreversible with the previous image still the rollback target, and a startup rewrite of all data would extend the downtime window.
The production `corenty` buckets hold plain (non-sealed) objects, so v2 changes nothing for the live deployment.

### List v1/v2 share one walker
`walkBucketObjects` already returns ordered keys; v1 adds `marker` semantics (exclusive, lexicographic) and `NextMarker` only with a delimiter (S3 rule). Encoding applies at XML render time through one `maybeEncode` function.

### DeleteObjects parsing
A small bounded streaming XML tokenizer (no DTD, no entities beyond the five predefined, max 1 MiB, max 1000 keys) instead of a general XML library, to avoid entity-expansion risk and a new dependency.
Each key goes through `resolveSafe` + IAM per key.

### Multi-range
`parseRanges` returns an ordered, validated list or "ignore". Body is produced by a `Readable` that concatenates part headers and `getObjectStream` slices; `Content-Length` is computed up front.

## Risks / Trade-offs

- v2 code is crypto framing: covered by tamper/truncation/swap tests and mutation check of MAC verification.
- Opt-in default means the performance gain is not on by default; documented. The owner can flip it once 0.2.0 is no longer the rollback target.
