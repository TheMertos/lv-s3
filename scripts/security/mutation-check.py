#!/usr/bin/env python3
"""Mutation check of the MCP security guards (OpenSpec mcp-server, task 8.10).

For every guard: neutralise it with ONE edit (or several, for a redundant pair), run the named test suites in the Node 20
dev container, and require at least one failing test. The source files are restored in `finally` and compared with `cmp`.

Ground truth is jest's own `Tests:` line:
  KILLED    `N failed` with N > 0
  SURVIVED  all tests passed
  INVALID   no `Tests:` line, a compile error, or `0 total` (the suite never ran: not a kill and not a survivor)
A pattern that does not match exactly once aborts that mutation loudly (prettier rewraps code, never guess whitespace).

Usage: scripts/security/mutation-check.py <report-file> [name-filter]
"""
import filecmp
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SRC = os.path.join(ROOT, 'backend', 'src')
CONTAINER = os.environ.get('LVS3_DEV_CONTAINER', 'lvs3-dev-node20')
M = os.path.join(SRC, 'modules', 'mcp')

FILES = {
    'gated': os.path.join(M, 'tools-gated.ts'),
    'appr': os.path.join(M, 'approval.service.ts'),
    'hash': os.path.join(M, 'payload-hash.ts'),
    'auth': os.path.join(M, 'token-auth.ts'),
    'reg': os.path.join(M, 'tool-registry.ts'),
    'read': os.path.join(M, 'tools-read.ts'),
    'help': os.path.join(M, 'tool-helpers.ts'),
    'write': os.path.join(M, 'tools-write.ts'),
    'presign': os.path.join(M, 'presign.ts'),
    'valid': os.path.join(M, 'validate.ts'),
    'cfg': os.path.join(M, 'mcp-config.ts'),
    'limit': os.path.join(M, 'rate-limiter.ts'),
    'upload': os.path.join(SRC, 'common', 'upload-validation.ts'),
}
# extra files are added by later tasks (http listener, lockout, host check, claims); they are skipped when absent
SA = os.path.join(SRC, 'modules', 'service-accounts')
FILES['claims'] = os.path.join(SA, 'claims.service.ts')
FILES['claimsctl'] = os.path.join(SA, 'service-accounts.controller.ts')
FILES['fb'] = os.path.join(SRC, 'common', 'first-byte-timeout.ts')
for key, rel in {
    'http': 'http-listener.ts',
    'lockout': 'auth-lockout.ts',
    'hostchk': 'host-origin.ts',
    'claims': 'claims.service.ts',
}.items():
    path = os.path.join(M, rel)
    if os.path.exists(path):
        FILES[key] = path

APPROVAL = 'src/modules/mcp/tools-approval src/modules/mcp/approval.service'
READ = 'src/modules/mcp/tools-read'
WRITE = 'src/modules/mcp/tools-write'
REG = 'src/modules/mcp/tool-registry'
AUTH = 'src/modules/mcp/token-auth src/modules/mcp/mcp-config'
PRESIGN = 'src/modules/mcp/presign'
VALID = 'src/modules/mcp/validate'

# Redundant pairs are listed with BOTH edits; the single-edit rows next to them document that one alone survives.
TOK_MEM = ('appr', r"row\.tokenId !== tokenId", 'false as boolean')
TOK_DEL = ('appr', r"\.where\('id_hash = :hash AND token_id = :tokenId', \{ hash, tokenId \}\)", ".where('id_hash = :hash', { hash })")
IDFMT = ('appr', r"if \(typeof id !== 'string' \|\| !ID_RE\.test\(id\)\)", 'if (false as boolean)')

MUTATIONS = [
    # --- approvals ---
    ('approval: token binding (in-memory check only) [expected: redundant]', [TOK_MEM], APPROVAL),
    ('approval: token binding (DELETE predicate only) [expected: redundant]', [TOK_DEL], APPROVAL),
    ('approval: token binding, BOTH layers', [TOK_MEM, TOK_DEL], APPROVAL),
    ('approval: payload hash comparison removed', [('appr', r"if \(!sameHex\(row\.payloadHash, payloadHash\(payload\)\)\)", 'if (false as boolean)')], APPROVAL),
    ('approval: expiry check removed', [('appr', r"if \(row\.expiresAt < now\)", 'if (false as boolean)')], APPROVAL),
    ('approval: single-winner (affected rows) check removed', [('appr', r"if \(!del\.affected\) throw new ApprovalError\('approval_invalid'\);", '')], APPROVAL),
    ('approval: pending cap removed', [('appr', r"if \(pending >= this\.opts\.maxPending\)", 'if (false as boolean)')], APPROVAL),
    ('approval: id format check removed', [IDFMT], APPROVAL),
    ('approval: expired rows not purged on create', [('appr', r"\.where\('expires_at < :now', \{ now \}\)", ".where('1 = 0')")], APPROVAL),
    ('approval: payload hash ignores values', [('hash', r"\$\{JSON\.stringify\(k\)\}:\$\{canonicalJson\(obj\[k\]\)\}", '${JSON.stringify(k)}')], APPROVAL),
    ('pairs: tool name dropped from the bound payload', [('gated', r"approved = await d\.approvals\.consume\(\s*ctx\.tokenId,\s*approvalId,\s*\{\s*tool: g\.action,\s*\.\.\.g\.payload", 'approved = await d.approvals.consume(ctx.tokenId, approvalId, {...g.payload')], APPROVAL),
    ('pairs: execute does not consume the approval', [('gated', r"approved = await d\.approvals\.consume\(\s*ctx\.tokenId,\s*approvalId,\s*\{\s*tool: g\.action,\s*\.\.\.g\.payload\(args as unknown as I\),\s*\},?\s*\);", 'approved = { summary: undefined as unknown };')], APPROVAL),
    ('pairs: live state comparison removed', [('gated', r"if \(stableSummary\(approved\.summary\) !== stableSummary\(live\.summary\)\)", 'if (false as boolean)')], APPROVAL),
    ('pairs: recompute failure does not become state_changed', [('gated', r"if \(e instanceof ToolError && e\.code !== 'not_found'\)", 'if (false as boolean)')], APPROVAL),
    # --- gated actions ---
    ('bucket delete: non-empty check removed', [('gated', r"if \(found\.keys\.length > 0\) \{", 'if (false as boolean) {')], APPROVAL),
    ('object delete: empty prefix (whole bucket) guard removed', [('gated', r"if \(hasPrefix && a\.prefix === ''\)", 'if (false as boolean)')], APPROVAL),
    ('object delete: exactly-one-of key/prefix guard removed', [('gated', r"if \(hasKey === hasPrefix\)", 'if (false as boolean)')], APPROVAL),
    ('object delete: count cap (too_many_objects) removed', [('gated', r"if \(found\.exceeded\) \{(\s*)throw new ToolError\(\s*'too_many_objects'", r"if (false as boolean) {\1throw new ToolError('too_many_objects'")], APPROVAL),
    ('set public: sealed bucket allowed', [('gated', r"if \(v\.encryptAtRest\) \{(\s*)throw new ToolError\(\s*'invalid_input',\s*'an encrypt-at-rest", r"if (false as boolean) {\1throw new ToolError('invalid_input', 'an encrypt-at-rest")], APPROVAL),
    ('service account: secret returned in the create result', [('gated', r"allowedBuckets: created\.allowedBuckets,\s*claim,\s*\};\s*\},\s*\};\s*const saDelete", 'allowedBuckets: created.allowedBuckets, claim, secretKey: created.secretKey };},};const saDelete')], APPROVAL),
    ('service account: claim id stored in the clear', [('gated', r"idHash: createHash\('sha256'\)\.update\(id, 'utf8'\)\.digest\('hex'\),", 'idHash: id,')], APPROVAL),
    ('service account: scope may be empty (unscoped)', [('gated', r"const scopeIn = z\.array\(bucketIn\)\.min\(1\)\.max\(50\);", 'const scopeIn = z.array(bucketIn).max(50);')], APPROVAL),
    ('effects: BUCKET_DELETE audit not written', [('gated', r"await recordEffect\(d, ctx, 'BUCKET_DELETE', 'bucket', a\.bucket\);", '')], APPROVAL),
    ('effects: audit actorType not mcp', [('gated', r"actorType: 'mcp',\s*actorName: ctx\.tokenId,\s*resourceType,", "actorType: 'admin', actorName: ctx.tokenId, resourceType,")], APPROVAL),
    # --- registry pipeline ---
    ('registry: class check removed', [('reg', r"if \(!allows\(who\.klass, tool\.klass\)\)", 'if (false as boolean)')], REG),
    ('registry: rate limit removed', [('reg', r"if \(!this\.deps\.rate\.allow\(who\.id\)\)", 'if (false as boolean)')], REG),
    ('registry: read-only does not remove mutating tools', [('reg', r"if \(this\.deps\.readOnly && d\.mutating\) continue;", '')], REG),
    ('registry: strict schema not enforced (validation failure ignored, raw args passed on)', [('reg', r"if \(!parsed\.success\) \{", 'if (false as boolean && !parsed.success) {'), ('reg', r"const data = await tool\.handler\(ctx, parsed\.data\);", 'const data = await tool.handler(ctx, (parsed.success ? parsed.data : args) as never);')], REG),
    ('registry: list ignores the class', [('reg', r"\.filter\(\(t\) => allows\(who\.klass, t\.klass\)\)", '')], REG),
    ('registry: internal error detail returned to the client', [('reg', r"return finish\('error', fail\('internal_error', 'internal error', true\)\);", "return finish('error', fail('internal_error', String(e), true));")], REG),
    ('registry: request arguments written to the audit row', [('reg', r"requestId,\s*\.\.\.extra,", 'requestId, args: JSON.stringify(args), ...extra,')], REG),
    ('registry: unregistered tool name written to audit', [('reg', r"tool: this\.tools\.has\(name\) \? name : 'unknown',", 'tool: name,')], REG),
    # --- token auth ---
    ('auth: early exit on first match', [('auth', r"if \(same && m && hit === null\) hit = \{ id: e\.id, klass: e\.klass \};", 'if (same && m && hit === null) { hit = { id: e.id, klass: e.klass }; break; }')], AUTH),
    ('auth: malformed header still matches (regex not enforced)', [('auth', r"const m = value === undefined \? null : HEADER_RE\.exec\(value\);", 'const m = value === undefined ? null : /^(?:Bearer )?(.+)$/.exec(value);')], AUTH),
    ('config: minimum token length lowered', [('cfg', r"const TOKEN_MIN = 32;", 'const TOKEN_MIN = 1;')], AUTH),
    # --- reads ---
    ('read: sealed bucket refusal removed', [('read', r"if \(await d\.storage\.isBucketEncryptAtRest\(bucket\)\) \{", 'if (false as boolean) {')], READ),
    ('read: up-front size check only [expected: redundant]', [('help', r"if \(info\.size > max\) throw new ToolError\('too_large', tooLargeMessage\);", 'if (false as boolean) throw new ToolError(\'too_large\', tooLargeMessage);')], READ),
    ('read: BOTH size nets (up-front + stream)', [('help', r"if \(info\.size > max\) throw new ToolError\('too_large', tooLargeMessage\);", 'if (false as boolean) throw new ToolError(\'too_large\', tooLargeMessage);'), ('help', r"if \(total > max\) \{", 'if (false as boolean) {')], READ),
    ('read: binary returned as text (UTF-8 strictness removed)', [('help', r"if \(data\.includes\(0\)\) return null;", '')], READ),
    ('read: untrusted flag missing on object_get_text', [('read', r"return \{\s*untrusted: true,\s*encoding: 'utf8',", "return { encoding: 'utf8',")], READ),
    # --- writes ---
    ('write: overwrite protection removed', [('write', r"\{ preconditions: overwrite \? undefined : \{ ifNoneMatchAny: true \} \},", '{ preconditions: undefined },')], WRITE),
    ('write: put size cap removed', [('write', r"if \(data\.length > d\.cfg\.limits\.putMaxBytes\) \{", 'if (false as boolean) {')], WRITE),
    ('write: presign TTL cap removed', [('write', r"if \(a\.expiresSec > L\.presignMaxSec\) \{", 'if (false as boolean) {')], WRITE),
    ('write: presign account scope check removed', [('write', r"if \(allowed !== null && !allowed\.includes\(bucket\)\) return refuse\(\);", '')], WRITE),
    ('write: presign disabled-account check removed', [('write', r"if \(!row \|\| row\.disabled\) return refuse\(\);", 'if (!row) return refuse();')], WRITE),
    ('write: executable block, explicit call only [expected: redundant]', [('write', r"assertAdminUploadAllowed\(data, clientType\);", 'void assertAdminUploadAllowed;')], WRITE),
    ('write: executable block, BOTH layers', [('write', r"assertAdminUploadAllowed\(data, clientType\);", 'void assertAdminUploadAllowed;'), ('upload', r"validatePrefix: assertAdminUploadAllowed,", "validatePrefix: () => ({ mime: 'application/octet-stream' }),")], WRITE),
    ('write: base64 canonical check removed', [('write', r"if \(!CANON_B64\.test\(a\.base64\)\)", 'if (false as boolean)')], WRITE),
    ('write: copy onto itself allowed', [('write', r"if \(a\.sourceBucket === a\.destBucket && a\.sourceKey === a\.destKey\) \{", 'if (false as boolean) {')], WRITE),
    ('write: bucket_create accepts an existing bucket', [('write', r"if \(await d\.storage\.bucketExistsOnDisk\(a\.bucket\)\) \{\s*throw new ToolError\('exists', 'bucket already exists'\);\s*\}", '')], WRITE),
    # --- presign ---
    ('presign: wrong region in the key derivation', [('presign', r"h\(h\(h\(`AWS4\$\{p\.secretKey\}`, dateStamp\), region\), 's3'\)", "h(h(h(`AWS4${p.secretKey}`, dateStamp), 'eu-west-1'), 's3')")], PRESIGN),
    ('presign: secret key appended to the URL', [('presign', r"&X-Amz-Signature=\$\{signature\}`;", '&X-Amz-Signature=${signature}&x=${p.secretKey}`;')], PRESIGN),
    ('presign: absolute expiry cap removed', [('presign', r"p\.expiresSec > PRESIGN_ABSOLUTE_MAX_SEC", 'false as boolean')], PRESIGN),
    ('presign: origin validation removed', [('presign', r"origin\.pathname !== '/' \|\|\s*origin\.search !== '' \|\|", '')], PRESIGN),
    # --- input validation ---
    ('validate: traversal segments allowed', [('valid', r"if \(seg === '' \|\| seg === '\.' \|\| seg === '\.\.'\) \{", 'if (false as boolean) {')], VALID),
    ('validate: control characters allowed', [('valid', r"if \(CONTROL_RE\.test\(value\) \|\| SPECIAL_RE\.test\(value\)\) \{", 'if (false as boolean) {')], VALID),
    ('validate: key byte limit removed', [('valid', r"if \(Buffer\.byteLength\(value, 'utf8'\) > MAX_KEY_BYTES\) \{", 'if (false as boolean) {')], VALID),
    ('validate: bucket IP-address names allowed', [('valid', r"\|\|\s*IPV4_RE\.test\(name\)", '')], VALID),
    ('validate: display escaping removed', [('valid', r"out \+= `\\\\u\$\{code\.toString\(16\)\.padStart\(4, '0'\)\}`;", 'out += ch;')], VALID),
    # --- limiter ---
    ('rate limiter: window never slides', [('limit', r"while \(list\.length > 0 && list\[0\]! <= cutoff\) list\.shift\(\);", '')], REG),
]
# later tasks append (name, edits, suites) tuples here through mutation_extra.py when it exists
extra = os.path.join(os.path.dirname(__file__), 'mutation_extra.py')
if os.path.exists(extra):
    ns = {}
    exec(open(extra).read(), ns)
    MUTATIONS += ns.get('MUTATIONS', [])


def dev(cmd):
    r = subprocess.run(['docker', 'exec', '-w', '/work/backend', CONTAINER, 'sh', '-c', cmd], capture_output=True, text=True)
    return r.stdout + r.stderr


def classify(out):
    lines = out.splitlines()
    tests = [l.strip() for l in lines if l.strip().startswith('Tests:')]
    if out.startswith('PATTERN-ERROR'):
        return 'INVALID', out[:120]
    if not tests or any('error TS' in l or 'failed to run' in l for l in lines) or ' 0 total' in tests[0]:
        return 'INVALID', tests[0] if tests else (lines[0] if lines else 'no output')
    m = re.search(r'(\d+) failed', tests[0])
    return ('KILLED' if m and int(m.group(1)) > 0 else 'SURVIVED'), tests[0]


BACKUP_ROOT = os.path.join(ROOT, '.mutation-backup')  # gitignored; survives a killed run so --restore can recover


def restore_from_backup():
    """Puts every guard file back from the last backup. Safe to run any time; a killed run skips its `finally`."""
    if not os.path.isdir(BACKUP_ROOT):
        print('no backup to restore')
        return 0
    bad = 0
    for k, f in FILES.items():
        b = os.path.join(BACKUP_ROOT, k)
        if os.path.exists(b):
            shutil.copy(b, f)
            if not filecmp.cmp(b, f, shallow=False):
                bad += 1
    shutil.rmtree(BACKUP_ROOT)
    print('restored from backup' + (f' ({bad} MISMATCH)' if bad else ' (cmp equal)'))
    return 1 if bad else 0


def tracked_dirty():
    """Guard files that differ from the last commit: a leftover mutation must never become the 'original'."""
    rels = [os.path.relpath(f, ROOT) for f in FILES.values()]
    out = subprocess.run(['git', '-C', ROOT, 'diff', '--name-only', 'HEAD', '--'] + rels, capture_output=True, text=True).stdout
    return [l for l in out.splitlines() if l]


def main():
    if len(sys.argv) > 1 and sys.argv[1] == '--restore':
        sys.exit(restore_from_backup())
    report = sys.argv[1] if len(sys.argv) > 1 else '/dev/stdout'
    flt = sys.argv[2] if len(sys.argv) > 2 else ''
    if os.path.isdir(BACKUP_ROOT):
        sys.exit('a previous run left a backup in .mutation-backup: run with --restore first (it may have been killed mid-mutation)')
    if os.environ.get('MUTCHECK_ALLOW_DIRTY') != '1':
        dirty = tracked_dirty()
        if dirty:
            sys.exit('guard files differ from HEAD (commit first, or this could be a leftover mutation): ' + ', '.join(dirty))
    os.makedirs(BACKUP_ROOT)
    backup = BACKUP_ROOT
    saved = {}
    for k, f in FILES.items():
        saved[k] = os.path.join(backup, k)
        shutil.copy(f, saved[k])
    orig = {k: open(f, encoding='utf8').read() for k, f in FILES.items()}
    rows = []
    try:
        for name, edits, suites in MUTATIONS:
            if flt and flt not in name:
                continue
            cur = dict(orig)
            try:
                for k, pat, rep in edits:
                    new, n = re.subn(pat, rep, cur[k], count=1, flags=re.S)
                    if n != 1:
                        raise ValueError(f'pattern not found [{k}]: {pat[:60]}')
                    cur[k] = new
            except ValueError as e:
                rows.append((name, 'INVALID', f'PATTERN-ERROR {e}'))
                continue
            for k in {e[0] for e in edits}:
                open(FILES[k], 'w', encoding='utf8').write(cur[k])
            out = dev(f'npx jest --ci {suites} 2>&1 | grep -aE "✕|Tests:|error TS|failed to run"')
            for k in {e[0] for e in edits}:
                open(FILES[k], 'w', encoding='utf8').write(orig[k])
            status, detail = classify(out)
            rows.append((name, status, detail))
    finally:
        for k, f in FILES.items():
            shutil.copy(saved[k], f)
    restored = all(filecmp.cmp(saved[k], FILES[k], shallow=False) for k in FILES)
    if restored:
        shutil.rmtree(BACKUP_ROOT, ignore_errors=True)
    lines = [f'# mutation check of the MCP security guards  (restored byte-identical with cmp: {"YES" if restored else "NO !!"})', '']
    for name, status, detail in rows:
        lines.append(f'{status:9} {name}\n          {detail}')
    killed = sum(1 for r in rows if r[1] == 'KILLED')
    surv = [r for r in rows if r[1] == 'SURVIVED']
    inv = [r for r in rows if r[1] == 'INVALID']
    expected = [r for r in surv if '[expected: redundant]' in r[0]]
    lines += ['', f'total {len(rows)}  killed {killed}  survived {len(surv)} (of which documented redundant singles: {len(expected)})  invalid {len(inv)}']
    unexpected = [r for r in surv if '[expected: redundant]' not in r[0]]
    lines.append(f'UNEXPECTED SURVIVORS: {len(unexpected)}' + ''.join(f'\n  - {r[0]}' for r in unexpected))
    lines.append(f'INVALID MUTATIONS: {len(inv)}' + ''.join(f'\n  - {r[0]}: {r[2]}' for r in inv))
    text = '\n'.join(lines) + '\n'
    if report == '/dev/stdout':
        sys.stdout.write(text)
    else:
        open(report, 'w').write(text)
        sys.stdout.write(text)
    sys.exit(0 if restored and not unexpected and not inv else 1)


if __name__ == '__main__':
    main()
