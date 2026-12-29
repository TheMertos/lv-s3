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
- **WHEN** a PUT carries SSE-C headers
- **THEN** the response is 501 and nothing is stored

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
The server SHALL authenticate requests with AWS Signature Version 4 only; SigV2 (`AWSAccessKeyId`/`Signature`/`Expires` query authentication or `Authorization: AWS key:sig`) MUST be refused with `403 AccessDenied`, and the documentation SHALL tell boto3 users to set `signature_version='s3v4'` for presigned URLs.

#### Scenario: SigV2 presigned URL
- **WHEN** a client presigns a URL with the legacy SigV2 scheme (the boto3 default for us-east-1 without `s3v4`)
- **THEN** the response is 403 `AccessDenied`
