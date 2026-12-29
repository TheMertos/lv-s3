# Spec Delta

## Purpose
Operators and client authors know exactly which S3 features are absent and what the server answers for them.

## ADDED Requirements

### Requirement: Object versioning is not supported
The server SHALL NOT implement versioning; `?versioning` GET MUST answer an empty `VersioningConfiguration`, PUT versioning and any `versionId` parameter MUST answer `501 NotImplemented`.

#### Scenario: versionId
- **WHEN** a GET carries `?versionId=x`
- **THEN** the response is 501 `NotImplemented`

### Requirement: ACLs, bucket policies, tagging, object lock, replication are not supported
Requests for `?acl`, `?policy`, `?tagging`, `?object-lock`, `?replication`, `?website`, `?notification`, `?inventory`, `?analytics` SHALL answer `501 NotImplemented` with a message naming the feature (access is governed by IAM policies and bucket visibility).

#### Scenario: Tagging
- **WHEN** a client PUTs `/bucket/key?tagging`
- **THEN** the response is 501 `NotImplemented` and the object is untouched

### Requirement: SSE-C, SSE-KMS and storage classes are not supported
Requests with `x-amz-server-side-encryption-customer-*` MUST be refused with `NotImplemented`; `x-amz-server-side-encryption` and `x-amz-storage-class` values SHALL be ignored without echo (encryption is the per-bucket `encryptAtRest` flag).

#### Scenario: SSE-C
- **WHEN** a PUT, CreateMultipartUpload, UploadPart, CopyObject (destination or copy-source variant), GET or HEAD carries SSE-C headers
- **THEN** the response is 501 `NotImplemented`, nothing is stored or changed, and the answer does not echo the headers

#### Scenario: SSE-C is not a feature probe
- **WHEN** an unauthenticated request carries SSE-C headers
- **THEN** the answer is the normal authentication error (403), not 501

#### Scenario: Plain SSE and storage class
- **WHEN** a PUT carries `x-amz-server-side-encryption: aws:kms` or `x-amz-storage-class`
- **THEN** it succeeds and neither header is echoed on the response or on HEAD

### Requirement: Multi-replica operation is not supported
The server is single-replica by design (in-process locks, SQLite on one volume) and the manifest SHALL keep `replicas: 1` with strategy `Recreate`.

#### Scenario: Manifest
- **WHEN** the deployment is rendered
- **THEN** it has one replica and strategy Recreate

### Requirement: Docker Hub multi-arch publishing is out of scope for 0.3.0
Publishing multi-arch images to Docker Hub SHALL NOT be restored in this release (owner decision pending); Jenkins builds the amd64 image for the cluster only.

#### Scenario: Pipeline
- **WHEN** the Jenkins job runs
- **THEN** it pushes only to the in-cluster registry

### Requirement: Only Signature Version 4 is supported
The server SHALL authenticate requests with AWS Signature Version 4 only. Signature Version 2 (query authentication with `AWSAccessKeyId`, `Signature` and `Expires`, or an `Authorization` header using the legacy `AWS` scheme) MUST be refused with `403 AccessDenied`, and the documentation SHALL tell boto3 users to set `signature_version='s3v4'` for presigned URLs.

#### Scenario: SigV2 presigned URL
- **WHEN** a client presigns a URL with the legacy SigV2 scheme (the boto3 default for us-east-1 without `s3v4`)
- **THEN** the response is 403 `AccessDenied`

### Requirement: Response compression is not implemented
The server SHALL NOT compress object or listing responses. TLS termination and any compression of text belong to the reverse proxy in front of the service, which can apply it per route without knowing about ranges, validators or stored encodings.

#### Scenario: Accept-Encoding
- **WHEN** a client sends `Accept-Encoding: gzip, br` for any object
- **THEN** the response carries the stored bytes unchanged and no `Content-Encoding` other than one stored with the object

#### Scenario: Reason
- **WHEN** the question is why a text object is not compressed by the server
- **THEN** the documented answer is: the production objects are PDF, images and video (never compressible), compression would have to coexist with Range, weak ETags and stored `Content-Encoding`, and that logic is a regression risk on every response for no benefit to the current deployment
