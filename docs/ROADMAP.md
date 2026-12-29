# Roadmap

Roadmaps, plans and tasks of this project are managed with **OpenSpec** (`openspec/`). This file is only a pointer.

- Open work: `openspec/changes/<name>/` (`proposal.md`, `specs/*/spec.md`, `design.md`, `tasks.md`). List it with `openspec list`.
- Finished work: `openspec/changes/archive/` and the capability specs in `openspec/specs/`.
- Validate: `openspec validate --all --strict`.

The gaps that were listed here for 0.2.0 are tracked in the changes `upload-integrity`, `object-metadata`, `api-compat`,
`presign-and-clock` and `robustness`; the release itself in `release-0-3-0`. The MCP server (0.4.0) is the change `mcp-server`, its load and abuse runs `load-and-abuse-tests`.

## Deliberately not planned

The reasons and the error the server answers are specified in `scope-and-non-goals` (change `release-0-3-0`).

| Not planned | Reason |
|---|---|
| Object versioning, `versionId` | no consumer needs it; would change the storage layout and the rollback story |
| ACLs, bucket policies, tagging, object lock, replication, website hosting | access is governed by IAM policies and bucket visibility; answered with `501 NotImplemented` |
| SSE-C / SSE-KMS | encryption at rest is the per-bucket `encryptAtRest` flag; SSE-C answers `501` |
| More than one replica | in-process locks and SQLite on one volume; the deployment stays `replicas: 1`, strategy `Recreate` |
| Docker Hub multi-arch publishing | owner decision pending; Jenkins builds the amd64 image for the cluster only |
