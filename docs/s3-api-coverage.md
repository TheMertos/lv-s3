# S3 API coverage

Path-style, SigV4 only (header and presigned query). Bucket scoping of service accounts applies to every row: the
copy source of CopyObject / UploadPartCopy is checked as `s3:GetObject` on the SOURCE bucket as well as on the destination.

## Supported

| Operation | Notes |
|---|---|
| ListBuckets | only the buckets the account may list |
| CreateBucket / DeleteBucket / HeadBucket | DeleteBucket only when empty; `GetBucketLocation` answers the configured region |
| GetBucketVersioning | always "not enabled" |
| ListObjects (v1) / ListObjectsV2 | `prefix`, `delimiter`, `max-keys`, `marker`, `continuation-token`, `start-after`, `encoding-type=url`, `fetch-owner` |
| PutObject | plain, `aws-chunked` (`STREAMING-*`, trailers), `Content-MD5`, `x-amz-checksum-*`, `If-None-Match: *`, `If-Match`; streamed to disk, never buffered whole; ETag = MD5 hex |
| GetObject / HeadObject | `ETag`, `Last-Modified`, `Accept-Ranges`, single `Range` (`a-b`, `a-`, `-n`) answered 206 + `Content-Range`, several ranges as `multipart/byteranges`, 416 with `Content-Range: bytes */size`, `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`, `If-Range`, `response-*` overrides; also on encrypt-at-rest buckets |
| DeleteObject | idempotent (204) |
| DeleteObjects | up to 1000 keys, `Quiet`, per-key errors, per-key authorisation, `Content-MD5` / checksum header tolerated |
| CopyObject | same or other bucket of the account, `x-amz-copy-source` URL-encoded (also with `%2F` as separator), `x-amz-metadata-directive` COPY/REPLACE, `x-amz-copy-source-if-*`, `CopyObjectResult` with ETag and LastModified, `NoSuchKey` for a missing source |
| CreateMultipartUpload / UploadPart / CompleteMultipartUpload / AbortMultipartUpload | ETag of a multipart object is `md5(md5 of parts)-N`; abort removes the part files |
| UploadPartCopy | whole source or `x-amz-copy-source-range: bytes=a-b`, `CopyPartResult` |
| ListParts | `max-parts`, `part-number-marker` |
| ListMultipartUploads | `prefix`, `delimiter`, `key-marker`, `upload-id-marker`, `max-uploads`, `IsTruncated`, `NextKeyMarker`, `NextUploadIdMarker`, `CommonPrefixes`; needs list permission on the bucket |
| Presigned URLs | SigV4 query signing, up to 7 days; unchanged by this release |

Tested with the AWS SDK for JS v3, aws-sdk-go-v2, minio-go, AWS CLI v2, boto3, rclone and the CNCF Distribution
registry (`registry:3`, S3 storage driver with `forcepathstyle`).

## Not supported (answered `501 NotImplemented` unless noted)

Versioning and `versionId` (refused), ListObjectVersions, object and bucket tagging, ACLs, bucket policy, object lock and
retention, legal hold, replication, website hosting, POST form upload, S3 XML lifecycle (use the admin REST
`/lifecycle/{bucket}`), event notifications, SelectObjectContent, RestoreObject, GetObjectAttributes, SSE-C (refused; SSE-S3 /
KMS headers are accepted and ignored, encryption is the per-bucket `encryptAtRest` flag), virtual-hosted buckets, Signature
Version 2 (403). Keys with an empty path segment (`a//b`), `.` or `..` segments are refused (`InvalidArgument`) for path safety;
keys are UTF-8, at most 1024 bytes.
