# bucket-listing Specification

## Purpose
Both generations of the list API and bucket discovery calls behave like Amazon S3 so any SDK can enumerate and locate a bucket.

## Requirements

### Requirement: ListObjects v1
`GET /bucket` without `list-type` SHALL return `ListBucketResult` with `Marker`, `NextMarker` (when truncated and a delimiter is used), `IsTruncated`, `Contents`, `CommonPrefixes`, honouring `prefix`, `delimiter`, `marker` and `max-keys`.

#### Scenario: Pagination with marker
- **WHEN** a bucket holds 5 keys and the client lists with `max-keys=2` and then the returned `NextMarker`/last key as `marker`
- **THEN** it receives 2, 2 and 1 keys in order with `IsTruncated` true, true, false

#### Scenario: Anonymous v1 listing
- **WHEN** an anonymous client lists a public-read bucket
- **THEN** the response is 403 `AccessDenied` as for v2

### Requirement: Encoding type
With `encoding-type=url` the server MUST percent-encode keys, prefixes, markers and delimiter in the response and return `EncodingType` url; invalid values yield `InvalidArgument`.

#### Scenario: Unicode and space keys
- **WHEN** keys `ä ö/ü.txt` and `a b.txt` are listed with `encoding-type=url`
- **THEN** the response contains `%C3%A4%20%C3%B6/%C3%BC.txt` and `a%20b.txt`

### Requirement: v2 parameters
ListObjectsV2 SHALL distinguish `continuation-token` from `start-after`, return `StartAfter` and `ContinuationToken` echoes, honour `fetch-owner`, and clamp `max-keys` to 0..1000 (0 returns an empty, non-truncated page).

#### Scenario: start-after
- **WHEN** `start-after=b` is given
- **THEN** only keys greater than `b` are returned and `StartAfter` echoes `b`

### Requirement: GetBucketLocation and region header
`GET /bucket?location` SHALL return `LocationConstraint` with the configured region (default `us-east-1`, rendered empty for us-east-1 as S3 does), and HEAD/GET bucket responses MUST carry `x-amz-bucket-region`.

#### Scenario: Location
- **WHEN** an authorised client asks for the location of an existing bucket
- **THEN** the response is 200 with the `LocationConstraint` element

#### Scenario: Missing bucket
- **WHEN** the bucket does not exist
- **THEN** the response is 404 `NoSuchBucket`

### Requirement: Unsupported bucket sub-resources are explicit
Bucket sub-resources the server does not implement (`?acl`, `?policy`, `?versioning`, `?tagging`, `?cors`, `?lifecycle`, ...) MUST answer `501 NotImplemented` (or the documented empty default for `?versioning` and `?acl`), never `404 NoSuchBucket`.

#### Scenario: acl
- **WHEN** a client GETs `/bucket?acl`
- **THEN** the response is not `NoSuchBucket` for an existing bucket
