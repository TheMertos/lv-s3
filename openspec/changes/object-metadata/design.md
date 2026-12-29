# Design

## Context

`ObjectMeta` (`contentType`, `contentDisposition`, `cacheControl`) lives in `.lv-s3/meta/<sha256(key)>.json`. `cleanMeta` whitelists
fields, so new fields must be added there or they are lost. CopyObject was a deliberate 501 in 0.2.0 because the PUT path would otherwise
treat it as an empty upload.

## Goals / Non-Goals

**Goals:** complete metadata round trip, server-side copy (same and cross bucket, plain and sealed), per-bucket inline flag, safe admin download.
**Non-Goals:** versioning (`versionId` is refused), object tagging, ACLs, storage classes other than STANDARD, SSE-KMS headers (ignored, not echoed).

## Decisions

### Metadata stays in the sidecar
Same file, extra keys: `contentEncoding`, `contentLanguage`, `expires`, `userMeta: {name: value}`. Strict whitelist and per-field validation
in `cleanMeta`. *Alternative considered:* DB table - rejected: needs a migration and 0.2.0 could not run on migrated data.

### Copy is a file operation, not a re-upload
Plain to plain: `fs.copyFile` into a sibling temp (reflink when the filesystem supports it), then the normal `publishPlaintextTemp`
(malware gate, sealing, atomic rename) so every policy applies to the copy. Sealed source: stream through the verified decrypt
into a plaintext temp, then publish. *Alternative considered:* hard link - rejected, overwrite of one name would affect the other and sealed buckets need re-keying per bucket.

### Authorisation of the copy source
`mapS3RequestToIam` maps the destination PUT to `s3:PutObject`; the middleware additionally maps the `x-amz-copy-source` to `s3:GetObject` on the source
bucket/key and also checks the service account's `allowedBuckets` for the source. Public-read does not authorise a copy source for an anonymous caller (anonymous PUT is refused anyway).

### Active content flag in bucket meta
`allowActiveContentInline?: boolean` in `.lv-s3-bucket.json`. Resolution: bucket flag if set, else env default. Admin API `PUT /buckets/:name/active-content` and a toggle in the bucket settings UI.
*Alternative considered:* a bucket-level CSP/header editor - rejected as a larger feature than the roadmap item.

### Admin download
Reuse `chooseStoredContentType`/`resolveObjectType` extracted from the S3 controller into `common/object-response.ts` so both ports share one function.

## Risks / Trade-offs

- Copying a large object duplicates disk usage (no dedupe): documented.
- User metadata is attacker-controlled text returned as headers: values restricted to printable ASCII, names to `[a-z0-9._-]`.
