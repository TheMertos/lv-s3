# Spec Delta

## Purpose
A presigned URL stays usable for exactly the lifetime its signer chose, up to the 7 day AWS maximum, while request signatures sent in headers stay tied to the server clock.

## ADDED Requirements

### Requirement: Presigned URL lives until its expiry
A presigned request whose `X-Amz-Date` is in the past MUST be accepted while `now <= X-Amz-Date + X-Amz-Expires`, independent of `S3_SIGV4_MAX_SKEW_SEC`.

#### Scenario: Signed one hour ago, valid for one day
- **WHEN** a correctly signed URL has `X-Amz-Date` = now - 3600 s and `X-Amz-Expires=86400`
- **THEN** the request is accepted (200)

#### Scenario: Signed six days ago, valid for seven
- **WHEN** `X-Amz-Date` = now - 6 days and `X-Amz-Expires=604800`
- **THEN** the request is accepted

#### Scenario: Expired
- **WHEN** `now > X-Amz-Date + X-Amz-Expires`
- **THEN** the response is 403 `AccessDenied` with message `Request has expired`

### Requirement: Future-dated presigns are refused beyond the skew
A presigned request whose `X-Amz-Date` is later than `now + S3_SIGV4_MAX_SKEW_SEC` MUST be refused with `RequestTimeTooSkewed`.

#### Scenario: Future date
- **WHEN** `X-Amz-Date` = now + 1 h
- **THEN** the response is 403 `RequestTimeTooSkewed`

#### Scenario: Small forward skew
- **WHEN** `X-Amz-Date` = now + 60 s
- **THEN** the request is accepted

### Requirement: Expires bounds
`X-Amz-Expires` MUST be an integer between 1 and `min(S3_PRESIGN_MAX_EXPIRES_SEC, 604800)`, otherwise the server SHALL answer `AuthorizationQueryParametersError`.

#### Scenario: Eight days
- **WHEN** `X-Amz-Expires=691200`
- **THEN** the response is 400 `AuthorizationQueryParametersError`

#### Scenario: Zero or non-numeric
- **WHEN** `X-Amz-Expires` is `0`, negative or `abc`
- **THEN** the response is 400 `AuthorizationQueryParametersError`

### Requirement: Header-signed requests keep the symmetric skew window
A request signed in headers MUST be refused with `RequestTimeTooSkewed` when `x-amz-date` differs from the server clock by more than `S3_SIGV4_MAX_SKEW_SEC` in either direction.

#### Scenario: Old header signature
- **WHEN** a header-signed request carries `x-amz-date` 20 minutes in the past
- **THEN** the response is 403 `RequestTimeTooSkewed`

#### Scenario: Tampered date in a presign
- **WHEN** `X-Amz-Date` or `X-Amz-Expires` of a valid presigned URL is altered
- **THEN** the response is 403 `SignatureDoesNotMatch` (both are part of the signed query)
