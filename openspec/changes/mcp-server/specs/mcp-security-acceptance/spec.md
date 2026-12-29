# Spec Delta

## Purpose
The release carries evidence, produced by the project itself, that the security controls hold; an item that cannot be proven is reported as not proven.

## ADDED Requirements

### Requirement: Honest claims
Documentation and release notes MUST NOT describe the testing as independent, external, penetration-tested, audited or certified, and SHALL state that all testing was done by the project.

#### Scenario: Wording check
- **WHEN** the docs test greps README, SECURITY.md, CHANGELOG and docs
- **THEN** none of the words `independent`, `externally audited`, `pen-tested`, `penetration-tested`, `certified` appears except in a sentence that denies it

### Requirement: Threat model
SECURITY.md SHALL contain a threat model with assets, actors (human admin, AI agent, prompt-injected agent, anonymous internet, stolen token, compromised neighbour pod), trust boundaries and a STRIDE table whose every row names the control and the test that proves it.

#### Scenario: Row has evidence
- **WHEN** the threat table is parsed
- **THEN** every row names a test file or an evidence file that exists in the repository or in the reports directory

### Requirement: Guard mutation check
Each security guard (token compare, class check, lockout, host check, origin check, approval payload hash, token binding, expiry, single use, re-validation, pending cap, read-only mode, size caps, key validation, untrusted envelope, secret redaction, public-route absence) SHALL be neutralised once, MUST make a named test fail, and the file MUST be restored byte-identical (`cmp`).

#### Scenario: Survivor
- **WHEN** a mutation does not fail any test
- **THEN** the release is blocked until a test is added or the guard is documented as redundant with proof

### Requirement: Active tests
The project SHALL run and keep evidence of: JSON-RPC and argument fuzzing, auth bypass attempts, SSRF proof, path traversal in every tool, injection through names and content, approval replay and forgery, a double-execute race, resource exhaustion with proven limits and a prompt-injection drill.

#### Scenario: Evidence files
- **WHEN** the acceptance check runs
- **THEN** `reports/security/` holds one non-empty result file per active test with a pass/fail line

### Requirement: Supply chain
The release SHALL record the dependency audit result (zero high or critical, or each exception justified with an expiry), the licence check, a CycloneDX SBOM, a secret scan of the repository and of the image, and the base-image digest.

#### Scenario: Scanner unavailable
- **WHEN** an image scanner cannot run because the network blocks it
- **THEN** the report states that, and the item is reported as not proven

### Requirement: Pod hardening
The manifest SHALL set `runAsNonRoot` where the image allows it, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false`, resource limits and no `hostPath`, and any item the image cannot support (a root entrypoint that chowns the volume, a writable root filesystem) MUST be listed with the reason.

#### Scenario: Manifest test
- **WHEN** the manifest test parses `deployment.yaml`
- **THEN** each required field is present or listed as an exception in the test

### Requirement: Release gate
The release MUST NOT start while any acceptance item is red, and the post-deploy smoke SHALL show: public `/mcp` denied, anonymous write denied, bucket root 403, security headers present, no token pattern in the pod log (checked by count only).

#### Scenario: Red item
- **WHEN** one acceptance item is not green
- **THEN** the release tasks stay unticked and the report names the item
