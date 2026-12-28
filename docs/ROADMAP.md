# Roadmap / known gaps (after 0.2.0)

Differences from Amazon S3 that were found while fixing object serving and were **not** changed. Ordered by how likely they bite.

| Gap | Effect today | Idea |
|---|---|---|
| aws-chunked uploads (`STREAMING-*`, trailing checksums) | `501 NotImplemented`; recent AWS SDKs send them by default over TLS | decode unsigned-trailer chunks; verify chunk signatures for `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` |
| `Content-MD5` / `x-amz-checksum-*` on PutObject are not verified | a corrupted upload is stored | verify while streaming, refuse with `BadDigest` before publishing |
| Presigned URLs die after the clock-skew window (`S3_SIGV4_MAX_SKEW_SEC`, 900 s) even with a longer `X-Amz-Expires` | links signed more than 15 min ago fail with `RequestTimeTooSkewed` | for query auth apply the skew check to future dates only; expiry stays the limit |
| `ListObjects` v1 (`GET /bucket` without `list-type=2`) answers `404 NoSuchBucket` | old clients fail | implement v1 or answer a clear `NotImplemented` |
| `DeleteObjects` (`POST ?delete`), `GetBucketLocation` | `404 NoSuchBucket` | answer `NotImplemented` first, then implement as needed |
| CopyObject / UploadPartCopy | `501 NotImplemented` (was a misleading `400 Upload file is empty`) | server-side copy incl. metadata |
| User metadata `x-amz-meta-*`, `Content-Encoding`, `Content-Language`, `Expires` are not stored | dropped silently | extend the metadata sidecar |
| Conditional writes (`If-None-Match: *` on PUT) | ignored | compare against the existing object |
| Multi-range requests | whole object returned | `multipart/byteranges` |
| Multipart ETag is the MD5 of the whole object, not `md5-N` | clients that recompute the multipart ETag disagree | compute `md5(md5 parts)-N` |
| Range on a sealed (encrypt-at-rest) object verifies and decrypts from byte 0 | CPU cost for large objects | seek the AES-CTR counter, MAC per chunk |
| `S3_ALLOW_ACTIVE_CONTENT_INLINE` is global | cannot allow HTML inline for one bucket only | per-bucket flag in the bucket metadata |
| Admin download endpoint always sends `application/octet-stream` | fine for downloads | use the stored type with the same safety rule |
