# Spec Delta

## Purpose
Only a holder of a valid token on a private network can reach the MCP server, with the least privilege that token class allows.

## ADDED Requirements

### Requirement: Transports
The server SHALL support stdio (`node dist/mcp-stdio.js`, no listening socket) and Streamable HTTP on a dedicated listener that is disabled unless `MCP_HTTP_PORT` is set.

#### Scenario: Default off
- **WHEN** the application starts without `MCP_HTTP_PORT`
- **THEN** no MCP listener exists and the admin and S3 ports answer 404 on `/mcp`

### Requirement: Token required to start
The HTTP transport MUST refuse to start when no token is configured or a token is shorter than 32 characters, and the process SHALL exit with a message that does not contain the token.

#### Scenario: Short token
- **WHEN** `MCP_HTTP_PORT=9100` and `MCP_TOKENS` holds a 20-character token
- **THEN** start-up fails with a fixed message and exit code 1

### Requirement: Bearer authentication
The HTTP transport SHALL accept a token only in the `Authorization: Bearer` header, compare it in constant time against every configured token, and MUST reject a missing, malformed, short, prefix, duplicated or wrong token with the same 401 status, the same body and the same `WWW-Authenticate` header.

#### Scenario: Token in the query string
- **WHEN** a request carries `?access_token=<valid token>` and no header
- **THEN** it is answered 401 identically to a request without a token, and the query is never logged

#### Scenario: Identical rejection
- **WHEN** a missing token, a wrong token of the same length, a prefix of the valid token and two `Authorization` headers are sent
- **THEN** all four responses have equal status, headers and body bytes

### Requirement: Token classes and ids
Each configured token SHALL carry an id (the part before the first colon in `MCP_TOKENS=id:class:token;...`) and a class `read`, `write` or `admin`, and a tool SHALL be callable only when the class covers the tool.

#### Scenario: Read token calls a write tool
- **WHEN** a `read` token calls `object_put_text`
- **THEN** the call fails with `forbidden_class` and an audit entry records the denial

#### Scenario: Write token calls an approval-gated tool
- **WHEN** a `write` token calls `bucket_delete_prepare`
- **THEN** the call fails with `forbidden_class` because approval-gated tools need class `admin`

### Requirement: Rotation and revocation
Tokens SHALL be reloaded from the environment on `SIGHUP` so that a new token can be added and an old one removed without dropping stdio sessions, and a removed token MUST be rejected on the next request.

#### Scenario: Rotate
- **WHEN** `MCP_TOKENS` gains token `n2` and loses `n1` and the process receives `SIGHUP`
- **THEN** `n1` is rejected and `n2` is accepted without a restart

### Requirement: Failed-auth lockout
The server MUST count failed authentications per client address (the `TRUST_PROXY`-correct address) and SHALL answer 429 after `MCP_AUTH_FAIL_LIMIT` (default 10) failures within `MCP_AUTH_FAIL_WINDOW_SEC` (default 300) without evaluating the token.

#### Scenario: Brute force
- **WHEN** one address sends 11 wrong tokens in a minute
- **THEN** the 11th is answered 429 and a valid token from that address is also answered 429 until the window ends

#### Scenario: Spoofed forwarded header
- **WHEN** `TRUST_PROXY` is off and requests carry changing `X-Forwarded-For`
- **THEN** all are counted against the socket address

### Requirement: Host and Origin validation
The HTTP transport SHALL reject a request whose `Host` is not in `MCP_ALLOWED_HOSTS` or whose `Origin` header is present and not in `MCP_ALLOWED_ORIGINS`, and MUST NOT send any CORS allow header.

#### Scenario: DNS rebinding
- **WHEN** a browser page on `evil.example` rebinds its name to the MCP address and sends `Host: evil.example`
- **THEN** the request is answered 403 before authentication

### Requirement: Per-token rate limit
Every tool call SHALL count against a per-token limit (`MCP_RATE_LIMIT_PER_MIN`, default 120) and MUST be answered with a `rate_limited` tool error when it is exceeded.

#### Scenario: Flood
- **WHEN** one token sends 500 calls in a minute
- **THEN** at most 120 are executed and the rest fail with `rate_limited`

### Requirement: Global read-only mode
With `MCP_READ_ONLY=true` the server SHALL NOT register any tool that mutates state and MUST answer `tools/call` for one with an unknown-tool error.

#### Scenario: Read-only
- **WHEN** `MCP_READ_ONLY=true`
- **THEN** `tools/list` holds only read tools and `object_put_text` is unknown

### Requirement: No public route
The public ingress SHALL NOT route `/mcp` and the MCP listener MUST NOT be exposed by an Ingress; it SHALL be reachable only through a ClusterIP Service on the tailnet or by port-forward.

#### Scenario: Public host
- **WHEN** `https://cdn.corenty.com/mcp` is requested from the internet
- **THEN** the answer is 404 or 403 and never an MCP response

#### Scenario: Manifest check
- **WHEN** the repository manifests are parsed by a test
- **THEN** no Ingress references the MCP port or a `/mcp` path
