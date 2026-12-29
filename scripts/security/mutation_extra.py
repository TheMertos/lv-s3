# Extra mutations, loaded by mutation-check.py. Same tuple shape: (name, [(file key, regex, replacement)], jest args).
# File keys are registered in mutation-check.py FILES; the claim files are added there below.
CLAIMS = 'test/claims'
UNIT = 'src/modules/service-accounts/claims'
E2E = '--config test/jest-e2e.json'

MUTATIONS = [
    ('claims: single-winner (affected rows) check removed', [('claims', r"if \(!del\.affected\) return null;[^\n]*", '')], UNIT),
    ('claims: expiry check removed', [('claims', r"if \(row\.expiresAt < now\) return null;", '')], UNIT),
    ('claims: id format check removed', [('claims', r"if \(typeof id !== 'string' \|\| !ID_RE\.test\(id\)\) return null;", '')], UNIT),
    ('claims: admin guard removed from the controller', [('claimsctl', r"@UseGuards\(JwtAuthGuard, RolesGuard\)", '')], f'{E2E} {CLAIMS}'),
    ('claims: Cache-Control no-store removed', [('claimsctl', r"res\.setHeader\('Cache-Control', 'no-store'\);", '')], f'{E2E} {CLAIMS}'),
    ('claims: redemption audit removed', [('claimsctl', r"action: 'SERVICE_ACCOUNT_CLAIM_REDEEM',", "action: 'SOMETHING_ELSE',")], f'{E2E} {CLAIMS}'),
]

HTTP = 'src/modules/mcp/http-listener src/modules/mcp/auth-lockout src/modules/mcp/host-origin'
MUTATIONS += [
    ('http: Host allow-list check removed', [('hostchk', r"if \(!allowedHosts\.has\(host\.toLowerCase\(\)\)\) return false;", '')], HTTP),
    ('http: Origin allow-list check removed', [('hostchk', r"return cfg\.allowedOrigins[^;]*;", 'return true;')], HTTP),
    ('http: duplicate Host header allowed', [('http', r"countRaw\(req, 'host'\) !== 1 \|\|", '')], HTTP),
    ('http: lockout check before token removed', [('http', r"if \(deps\.lockout\.isLocked\(ip\)\) \{", 'if (false as boolean) {')], HTTP),
    ('http: failures never recorded', [('http', r"if \(deps\.lockout\.recordFailure\(ip\)\.justLocked\) \{", 'if (false as boolean) {')], HTTP),
    ('http: duplicate Authorization header allowed', [('http', r"const dup = countRaw\(req, 'authorization'\) > 1;", 'const dup = false;')], HTTP),
    ('http: trust proxy setting ignored (forged XFF counts)', [('http', r"if \(deps\.trustProxy !== false\) app\.set\('trust proxy', deps\.trustProxy\);", "app.set('trust proxy', true);")], HTTP),
    ('http: non-POST allowed on /mcp', [('http', r"if \(req\.method !== 'POST'\)", 'if (false as boolean)')], HTTP),
    ('http: content type not checked', [('http', r"if \(!req\.is\('application/json'\)\)", 'if (false as boolean)')], HTTP),
    ('http: body size limit raised', [('http', r"limit: cfg\.limits\.bodyMaxBytes", "limit: '1gb'")], HTTP),
    ('http: batch cap removed', [('http', r"if \(batch && \(body as unknown\[\]\)\.length > MAX_BATCH\)", 'if (false as boolean)')], HTTP),
    ('http: no-store header removed', [('http', r"'Cache-Control': 'no-store',", '')], HTTP),
    ('http: nosniff header removed', [('http', r"'X-Content-Type-Options': 'nosniff',", '')], HTTP),
    ('http: WWW-Authenticate removed from the 401', [('http', r", \{\s*'WWW-Authenticate': 'Bearer realm=\"lv-s3-mcp\"',?\s*\}", '')], HTTP),
    ('http: stateful sessions (session id generator on)', [('http', r"sessionIdGenerator: undefined", "sessionIdGenerator: () => 'fixed-session'")], HTTP),
    ('lockout: limit never reached', [('lockout', r"if \(e\.failures >= this\.opts\.limit\) \{", 'if (false as boolean) {')], HTTP),
    ('lockout: map unbounded', [('lockout', r"if \(this\.map\.size < max\) return;", 'if (true as boolean) return;')], HTTP),
    ('lockout: window never ends', [('lockout', r"if \(e\.lockedUntil > this\.clock\(\)\) return true;", 'if (true as boolean) return true;')], HTTP),
]

REG = 'src/modules/mcp/tool-registry'
MUTATIONS += [
    ('registry: unknown caller class fails open', [('reg', r"if \(\s*typeof caller !== 'string' \|\|\s*!Object\.prototype\.hasOwnProperty\.call\(RANK, caller\)\s*\)\s*return false;", 'if (false as boolean) return false;'), ('reg', r"return RANK\[caller as McpClass\] >= RANK\[needed\];", 'return !(RANK[caller as McpClass] < RANK[needed]);')], REG),
]

CFG = 'src/modules/mcp/mcp-config'
MUTATIONS += [
    ('config: MCP trust proxy follows any value', [('cfg', r"if \(!/\^\[1-9\]\$/\.test\(raw\)\)\s*throw new McpConfigError\('MCP_TRUST_PROXY must be a hop count from 1 to 9'\);", '')], CFG),
    ('config: MCP trust proxy defaults on', [('cfg', r"if \(raw === '' \|\| raw === '0' \|\| raw\.toLowerCase\(\) === 'false'\) return false;", '')], CFG),
]

FB = 'src/common/first-byte-timeout'
MUTATIONS += [
    ('first-byte: also closes connections that sent bytes', [('fb', r"if \(socket\.bytesRead === 0\)", 'if (true as boolean)')], FB),
    ('first-byte: never closes', [('fb', r"if \(socket\.bytesRead === 0\)", 'if (false as boolean)')], FB),
]
