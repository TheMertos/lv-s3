# Tasks

## 1. Red tests first
- [x] 1.1 Unit tests of the time rules with a fake clock (past valid, expired, future beyond skew, small forward skew, Expires bounds, header skew both directions) - red output saved
- [x] 1.2 e2e: presigned GET signed 1 h and 6 days ago (date injected into the signer), expired, future, tampered date/expires
- [x] 1.3 Keep the old 0.2.0 tests that asserted the 900 s presign limit and rewrite them to state the new rule (do not delete) - none existed (grep of backend/src and backend/test), new tests cover both rules

## 2. Implementation
- [x] 2.1 `common/clock.ts`
- [x] 2.2 Split the check in `verifyPresigned`, `AuthorizationQueryParametersError`
- [ ] 2.3 Docs: README env table, SECURITY.md note

## 3. Verification
- [ ] 3.1 Full suites green, saved
- [ ] 3.2 Mutation check: neutralise the expiry check, neutralise the future-date check, neutralise header skew - a named test fails each time
- [ ] 3.3 Real clients: boto3 `generate_presigned_url(ExpiresIn=86400)` used after a clock jump (test server clock), aws-cli `aws s3 presign --expires-in 604800`, JS SDK presigner, curl
- [ ] 3.4 `openspec validate presign-and-clock --strict`
