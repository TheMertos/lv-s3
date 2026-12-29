# Proposal

## Why

0.2.0 stores only Content-Type, Content-Disposition and Cache-Control. `x-amz-meta-*`, `Content-Encoding`,
`Content-Language` and `Expires` are dropped silently, so applications that keep their own metadata (file names,
ids, checksums) lose it. CopyObject and UploadPartCopy answer `501`, which breaks tools that rename or move objects
(`aws s3 mv`, `rclone move`, console "rename"). The inline-active-content switch is global, and the admin download
endpoint always sends `application/octet-stream`.

## What Changes

- Store and return `x-amz-meta-*` (case-folded, size limited like S3: 2 KiB total), `Content-Encoding`, `Content-Language`, `Expires`
  on PutObject / CreateMultipartUpload and return them on GET/HEAD, plus `x-amz-missing-meta` when metadata cannot be returned.
- Implement `CopyObject` (`x-amz-copy-source`, `x-amz-metadata-directive: COPY|REPLACE`, `x-amz-copy-source-if-*`) and
  `UploadPartCopy` (`x-amz-copy-source-range`), across buckets, with IAM checks on both source and destination.
- Per-bucket flag `allowActiveContentInline` (admin API + UI) replacing the global env as the primary switch (the env stays as a default).
- Admin download endpoint uses the stored content type with the same safety rule as the S3 port.

## Capabilities

### New Capabilities
- `object-metadata`: user metadata and standard representation headers stored with an object and returned on read.
- `object-copy`: server-side CopyObject and UploadPartCopy with metadata directives.
- `active-content-policy`: per-bucket policy for serving active content inline, shared by the S3 port and the admin download.

### Modified Capabilities

## Impact

- `s3.controller.ts` (metadata parsing, copy), `storage.service.ts` (sidecar fields, `copyObject`), `multipart.service.ts`
  (`uploadPartCopy`), `iam-s3-action.ts` (copy source needs `s3:GetObject`), buckets controller + DTO + frontend bucket settings,
  `buckets` admin download route.
- Sidecar JSON gains `contentEncoding`, `contentLanguage`, `expires`, `userMeta`; 0.2.0 ignores unknown keys.
- Bucket meta file gains optional `allowActiveContentInline`; 0.2.0 ignores it (it then keeps the global behaviour).
