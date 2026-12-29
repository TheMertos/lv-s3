# Spec Delta

## Purpose
Object keys with encodings, unicode and unusual characters are stored and found exactly as S3 would.

## ADDED Requirements

### Requirement: Percent-encoding
A path segment MUST be decoded exactly once; a literal `%2520` in the URL denotes the key text `%20`, `+` in the path denotes a plus (not a space), and invalid percent sequences SHALL be answered with `InvalidURI`.

#### Scenario: Double encoding
- **WHEN** a key `100%.txt` is PUT as `100%25.txt` and read back
- **THEN** the same key lists and is served

#### Scenario: Literal percent text
- **WHEN** a key containing the text `%20` is uploaded
- **THEN** it is stored and listed as `%20`, not as a space

#### Scenario: Plus sign
- **WHEN** key `a+b.txt` and `a b.txt`
- **THEN** they are two different objects

### Requirement: Unicode
Keys SHALL be treated as opaque UTF-8 byte sequences: NFC and NFD forms of the same text are different keys, emoji and RTL text round trip, and invalid UTF-8 MUST be refused with `InvalidArgument`.

#### Scenario: NFC vs NFD
- **WHEN** the NFC and the NFD form of the same letter are uploaded
- **THEN** two objects exist

#### Scenario: Emoji key
- **WHEN** a key with an emoji and a 4-byte character
- **THEN** PUT, GET, list and signed access work

### Requirement: Traversal and reserved names
Keys containing `..` segments, empty segments (`//`), NUL, or the reserved prefix `.lv-s3/` and the bucket meta file name MUST NOT escape the bucket directory and SHALL be refused, never touching other files.

#### Scenario: Dot-dot
- **WHEN** key `../../etc/x`
- **THEN** the request is refused and no file outside the bucket is created

#### Scenario: Reserved
- **WHEN** key `.lv-s3/meta/x.json`
- **THEN** refused with `InvalidArgument`

#### Scenario: Long key
- **WHEN** a 1024-byte key and a 1025-byte key
- **THEN** the first works, the second is `KeyTooLongError`
