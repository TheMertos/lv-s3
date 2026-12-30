# server-temp-files Specification

## Purpose
The server's own temporary upload files are internal: they are never listed, read, copied, accepted as keys or left behind after a failed upload.

## Requirements

### Requirement: Server temporary files are not objects
Files named exactly `.<basename>.lv-s3-<purpose>-<32 lowercase hex>.tmp` (in-flight or crashed uploads, copies, seals and reseals) MUST NOT be listed, read, written, copied from, or counted as folder content, on the S3 port and in the admin console.

#### Scenario: Listing
- **WHEN** a client lists a prefix that contains such a file next to real objects
- **THEN** only the real objects are returned, with ListObjects v1 and v2 and in the admin browser

#### Scenario: Reading a half-written upload
- **WHEN** anyone, including an anonymous client of a public bucket, requests such a name with GET, HEAD or Range
- **THEN** the answer is 404 NoSuchKey and no byte of the file is sent

#### Scenario: Copy source
- **WHEN** CopyObject names such a file as its source
- **THEN** the request is refused with 400 and nothing is copied

#### Scenario: A client key with the same grammar
- **WHEN** a client PUTs a key that matches the grammar
- **THEN** the request is refused with 400 InvalidArgument, because such a name would be invisible and swept by the maintenance job

#### Scenario: Look-alike user keys
- **WHEN** a client stores a key that only resembles the grammar (not hex, wrong shape, `.hidden.tmp`)
- **THEN** it is an ordinary object, listed and readable

#### Scenario: Folder delete
- **WHEN** an admin deletes a folder that holds only such a file
- **THEN** the folder is deleted and the file is removed with it
