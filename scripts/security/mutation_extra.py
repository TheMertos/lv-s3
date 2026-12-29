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
