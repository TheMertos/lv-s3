# Spec Delta

## Purpose
The rate limiter and the admin lockout use the same address a reverse proxy vouches for, never a client-supplied one.

## ADDED Requirements

### Requirement: Trusted hop count
With `TRUST_PROXY=N` the server SHALL take the client address from `X-Forwarded-For` counted N entries from the right (the entries appended by the N trusted proxies) and MUST ignore everything to the left of it.

#### Scenario: Traefik adds one entry
- **WHEN** a request arrives with `X-Forwarded-For: 203.0.113.9` and `TRUST_PROXY=1`
- **THEN** the throttler key is `203.0.113.9`

#### Scenario: Client forges the header
- **WHEN** the client sends `X-Forwarded-For: 1.2.3.4` and Traefik appends `203.0.113.9` (`TRUST_PROXY=1`)
- **THEN** the key is `203.0.113.9`, not `1.2.3.4`

#### Scenario: Two trusted hops
- **WHEN** `X-Forwarded-For: 198.51.100.1, 203.0.113.9` and `TRUST_PROXY=2`
- **THEN** the key is `198.51.100.1`

### Requirement: Untrusted by default
When `TRUST_PROXY` is unset or `false` the server MUST use the socket peer address and SHALL ignore `X-Forwarded-For` and `Forwarded`.

#### Scenario: Direct access
- **WHEN** no TRUST_PROXY and a forged `X-Forwarded-For`
- **THEN** the key is the socket address

### Requirement: Malformed values
A missing, empty, non-IP or over-long forwarded entry MUST fall back to the socket peer address and SHALL NOT throw.

#### Scenario: Garbage header
- **WHEN** `X-Forwarded-For: <script>`
- **THEN** the socket address is used and the request is served

### Requirement: Same resolver everywhere
The S3 throttler, the admin throttler and the login lockout SHALL call one function so they cannot disagree.

#### Scenario: Throttler tracker
- **WHEN** two requests with different forwarded clients behind one proxy
- **THEN** they are counted separately
