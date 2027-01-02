# Spec Delta

## Purpose
CopyObject and UploadPartCopy accept every spelling of `x-amz-copy-source` that AWS accepts.

## ADDED Requirements

### Requirement: Percent-encoded copy source
The `x-amz-copy-source` value SHALL also be accepted with the bucket/key separator percent-encoded (`bucket%2Fkey`), with or without a leading slash.

#### Scenario: Encoded separator
- **WHEN** a client sends `x-amz-copy-source: bucket%2Fdir%2Ffile`
- **THEN** the copy succeeds as for `bucket/dir/file`
