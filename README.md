# LV S3

<p align="center">
  <img src="frontend/public/lv-s3-logo.png" alt="LV S3" width="220" />
</p>

<p align="center">
  <strong>Self-hosted object storage</strong> with an S3-compatible API and a dark admin console.<br />
  Path-style SigV4, service accounts, optional encrypt-at-rest — one Docker image.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-00e5ff?style=flat-square" /></a>
  <img alt="S3 API" src="https://img.shields.io/badge/S3-path--style%20SigV4-0080a8?style=flat-square" />
  <img alt="Single instance" src="https://img.shields.io/badge/deploy-single%20instance-035071?style=flat-square" />
</p>

## Why LV S3

Amazon S3 semantics on a single host: buckets, multipart uploads, IAM-style policies for service accounts, and a web console — without operating a full cloud stack.

| Service | Port | Role |
|---------|------|------|
| **S3 API** | 9000 | AWS SigV4, path-style `/{bucket}/{key}`, native multipart |
| **Admin + UI** | 9001 | JWT REST API and React console (same origin in Docker) |

Object bytes live on disk (`STORAGE_ROOT`). Control-plane metadata is **SQLite** by default or **PostgreSQL** via `DATABASE_URL`.

## Features

- Object browser (upload, download, folders, drag-and-drop)
- Per-bucket **encrypt-at-rest** (immutable after create) and **public-read** GET/HEAD
- Service accounts, optional bucket scope, statement-level **IAM policies**
- Lifecycle rules + background runner, audit log, optional malware scan (ClamAV / webhook)
- Streaming PUT / multipart (no full-object RAM buffer)

## Quick start (Docker)

```bash
cp .env.docker.example .env
# edit .env — set ADMIN_BOOTSTRAP_PASSWORD, JWT_ACCESS_SECRET, MASTER_ENCRYPTION_KEY
docker compose up -d --build
```

Or pull a published image:

```bash
docker pull TheMertos/lv-s3:latest
docker tag TheMertos/lv-s3:latest lv-s3:latest
docker compose up -d
```

- Console: [http://localhost:9001](http://localhost:9001)
- S3 endpoint: `http://localhost:9000` (**path-style required**)

## Docker Compose and environment

Two files live at the **repo root** (same directory):

| File | Role |
|------|------|
| `docker-compose.yml` | Services, ports, volume `./lv_s3_data`, optional Postgres/Redis/ClamAV |
| `.env` | Secrets and settings. Copy from `.env.docker.example`. **Never commit `.env`.** |

On another host, copy both files together. Compose interpolates `${…}` from `.env` in the YAML, then injects the same file into the `api` container (`env_file: .env`). Keys under `services.api.environment` **override** the file (paths inside the container, `NODE_ENV=production`, empty `S3_ROOT_*`).

Do **not** copy `backend/.env.example` for Docker. That file is for local `yarn dev` and includes `S3_ROOT_*`, which production rejects.

Put `./lv_s3_data` (and Postgres data, if used) on encrypted disks. Compose does not encrypt volumes.

### Enable Postgres / Redis / ClamAV

SQLite is the default (`DATABASE_PATH=/data/app.db` in the data volume). Optional services use Compose **profiles**. Uncomment the matching `environment` (and `depends_on`) lines on `api` in `docker-compose.yml`, then:

```bash
docker compose --profile postgres up -d
# docker compose --profile redis up -d
# docker compose --profile clamav up -d
```

When `DATABASE_URL` is set, `DATABASE_PATH` is ignored.

### `.env` — required (Docker)

| Variable | Purpose |
|----------|---------|
| `JWT_ACCESS_SECRET` | Signs admin JWT access tokens. Production: at least 32 characters, not the example value. |
| `MASTER_ENCRYPTION_KEY` | Derives service-account secret encryption and per-bucket encrypt-at-rest keys. Production: at least 32 characters; keep backups **separate** from object data. |
| `ADMIN_BOOTSTRAP_PASSWORD` | Password for the first admin user (created on an empty database). Must be strong in production. |

### `.env` — common optional

| Variable | Default | Purpose |
|----------|---------|---------|
| `ADMIN_BOOTSTRAP_USERNAME` | `admin` | Username for that first admin. |
| `BROWSER_REDIRECT_URL` | `http://localhost:9001` | If a browser hits the S3 port with `Accept: text/html`, redirect here instead of XML. Use your public console URL in production. |
| `CORS_ADMIN_ORIGIN` | `http://localhost:9001` | Allowed Origin for the admin API (console). |
| `CORS_S3_ORIGIN` | `http://localhost:3000` | Allowed Origin for browser calls to the S3 API. |
| `LIFECYCLE_RUNNER_ENABLED` | `true` | Background expiry of objects and stale multipart uploads. |
| `LIFECYCLE_RUNNER_INTERVAL_MS` | `60000` | How often the runner ticks. |
| `TRUST_PROXY` | unset | Set `1` (or the number of proxy hops, or a CIDR list) behind a reverse proxy so rate limiting, lockout and the access log use the client address Express derives from `X-Forwarded-For` (never the left-most entry a client can forge). |
| `S3_PUBLISH_PORT` | `9000` | Host port mapped to S3. |
| `ADMIN_PUBLISH_PORT` | `9001` | Host port mapped to admin UI + API. |
| `LV_S3_IMAGE_TAG` | `latest` | Image tag for `lv-s3:…` in Compose. |

### Application (also used in `backend/.env` for local dev)

Compose already sets `STORAGE_ROOT`, `DATABASE_PATH`, `ADMIN_PORT`, `S3_PORT`, and `TYPEORM_SYNC=false` inside the container. For `yarn dev`, set them in `backend/.env`.

| Variable | Default | Purpose |
|----------|---------|---------|
| `ADMIN_PORT` / `S3_PORT` | `9001` / `9000` | Listen ports inside the process. |
| `STORAGE_ROOT` | `./data/storage` | Object bytes on disk. |
| `DATABASE_PATH` | `./data/app.db` | SQLite file when `DATABASE_URL` is unset. |
| `DATABASE_URL` | unset | Postgres URL; overrides SQLite. |
| `TYPEORM_SYNC` | `true` in the backend example; **`false` in Docker** | Schema sync. Migrations always run on startup; leave sync off in production. |
| `S3_ROOT_ACCESS_KEY` / `S3_ROOT_SECRET_KEY` | dev example only | SigV4 keys for local S3. **Forbidden when `NODE_ENV=production`.** Use admin S3 keys or service accounts. |
| `ADMIN_SWAGGER` | off in production | Set `true` to mount Swagger on the admin app. |
| `S3_PRESIGN_MAX_EXPIRES_SEC` | `604800` | Max presigned URL lifetime (capped at 7 days). |
| `S3_THROTTLE_LIMIT` / `S3_THROTTLE_TTL_MS` | `300` / `60000` | S3 API rate limit per IP. |
| `S3_SIGV4_MAX_SKEW_SEC` (header-signed) | `900` | Clock skew allowed for **header-signed** requests. Presigned URLs are valid for their own `X-Amz-Expires` instead; a link dated more than this far in the future is still refused. |
| `MIN_FREE_BYTES` | `268435456` (256 MiB) | `/health/ready` reports not ready below this much free space on the storage volume; `0` disables the check. |
| `METRICS_TOKEN` | unset | Bearer token for `GET /metrics` on the admin port. Unset: only requests from the loopback address are served. |
| `MAINTENANCE_ENABLED` | `true` | Housekeeping job (abort stale multipart uploads, remove stray temp files and orphan part directories). |
| `MAINTENANCE_INTERVAL_MS` | `3600000` | How often it runs (minimum 60000). |
| `MAINTENANCE_MULTIPART_MAX_AGE_DAYS` | `7` | Uploads older than this are aborted. |
| `MAINTENANCE_STRAY_MAX_AGE_HOURS` | `24` | Temp files older than this are removed (minimum 1). |
| `SHUTDOWN_GRACE_MS` / `SHUTDOWN_NOTICE_MS` | `25000` / `3000` | On SIGTERM: readiness fails, wait the notice time, let running transfers finish for at most the grace time, then exit. Keep `terminationGracePeriodSeconds` above their sum. |
| `ADMIN_THROTTLE_LIMIT` / `ADMIN_THROTTLE_TTL_MS` | `120` / `60000` | Admin API rate limit per IP. |
| `ADMIN_LOGIN_MAX_ATTEMPTS` | `5` | Failed logins before lockout. |
| `ADMIN_LOGIN_LOCKOUT_MINUTES` | `15` | Lockout duration. |
| `ADMIN_LOGIN_WINDOW_MINUTES` | `15` | Window that counts toward lockout. |
| `S3_MAX_SINGLE_PUT_BYTES` | `104857600` (100 MiB) | Max non-multipart PUT. Larger objects need multipart. |
| `S3_ALLOW_ACTIVE_CONTENT_INLINE` | `false` | When `true`, HTML / SVG / XML / JS / CSS objects may be rendered inline from the S3 origin. Keep `false` unless the bucket is on its own origin. See [docs/object-serving.md](docs/object-serving.md). |
| `S3_MULTIPART_MIN_PART_BYTES` / `S3_MULTIPART_MAX_PART_BYTES` | 8 MiB / 64 MiB | Multipart part size bounds. |
| `REDIS_URL` | unset | Optional Redis for shared lockout/throttle. Unset = database table. |
| `REDIS_KEY_PREFIX` | `lv-s3:` | Prefix for Redis keys (always ends with `:`). |
| `MALWARE_SCANNER` | `off` | `off`, `clamav`, or `webhook`. |
| `CLAMAV_HOST` / `CLAMAV_PORT` | `127.0.0.1` / `3310` | ClamAV daemon (`clamav` / `3310` in Compose). |
| `MALWARE_WEBHOOK_URL` | required if `webhook` | Scanner HTTP endpoint. |
| `MALWARE_WEBHOOK_TIMEOUT_MS` | `30000` | Webhook timeout. |

Postgres/Redis/ClamAV **host** ports: `POSTGRES_PUBLISH_PORT` (5432), `REDIS_PUBLISH_PORT` (6379), `CLAMAV_PUBLISH_PORT` (3310). Set `POSTGRES_PASSWORD` in `.env` if you change the default `lvs3` password; it must match `DATABASE_URL`.

## Local development

Backend uses **Yarn**, frontend uses **npm**.

```bash
yarn install:all
cp backend/.env.example backend/.env
yarn dev
```

- UI: [http://localhost:5173](http://localhost:5173)
- Admin API: `http://localhost:9001`
- S3: `http://localhost:9000`

Login with `ADMIN_BOOTSTRAP_USERNAME` / `ADMIN_BOOTSTRAP_PASSWORD` from `backend/.env`.

Frontend (Vite): copy `frontend/.env.example` → `frontend/.env`. `VITE_ADMIN_PROXY=1` sends admin API calls through the dev server so the refresh cookie works. `VITE_S3_ENDPOINT` / `VITE_S3_REGION` are the browser S3 client defaults.

```bash
yarn test          # backend unit + API e2e, frontend Vitest
yarn test:e2e      # Playwright against a production-built UI
```

Admin REST: `POST /auth/login` on port **9001**, then `Authorization: Bearer <token>`.

## S3 clients

Always set **path style** and a matching region (e.g. `us-east-1`). In production, use admin S3 keys (`GET /auth/s3-credentials`) or a **service account** — not `S3_ROOT_*`.

Endpoint: `http://HOST:9000` (no trailing slash).

### AWS CLI

```bash
export AWS_ACCESS_KEY_ID=<key>
export AWS_SECRET_ACCESS_KEY=<secret>
export AWS_DEFAULT_REGION=us-east-1

aws s3 ls --endpoint-url http://localhost:9000
aws s3 mb s3://my-bucket --endpoint-url http://localhost:9000
aws s3 cp ./file.txt s3://my-bucket/file.txt --endpoint-url http://localhost:9000
```

### JavaScript

```ts
import { S3Client } from '@aws-sdk/client-s3';

const client = new S3Client({
  region: 'us-east-1',
  endpoint: 'http://localhost:9000',
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});
```

### Python (boto3)

```python
import boto3
from botocore.config import Config

s3 = boto3.client(
    "s3",
    endpoint_url="http://localhost:9000",
    aws_access_key_id="...",
    aws_secret_access_key="...",
    region_name="us-east-1",
    config=Config(s3={"addressing_style": "path"}),
)
```

## Compatibility and limits

Every supported and every unsupported operation is listed in [docs/s3-api-coverage.md](docs/s3-api-coverage.md). It is enough as the storage backend of a CNCF Distribution registry (S3 driver, `forcepathstyle`) and for SDK object stores (put / get / delete, multipart, HEAD with ETag, Range, ListObjectsV2).

LV S3 is a **single-instance** subset of Amazon S3: no clustering, erasure coding or versioning.

**Supported:** ListBuckets, CreateBucket / DeleteBucket (empty only), HeadBucket, GetBucketLocation, ListObjects (v1 and v2), GetObject / HeadObject (`Range` including several ranges as `multipart/byteranges`, `ETag`, conditional requests, `response-*` overrides on signed requests), PutObject (plain and `aws-chunked` / `STREAMING-*` including trailing checksums), CopyObject, DeleteObject, DeleteObjects (`Quiet`, per-key results), multipart (Initiate / UploadPart / UploadPartCopy / Complete / Abort / ListParts / ListMultipartUploads), conditional writes (`If-None-Match: *`, `If-Match`), presigned URLs up to 7 days, SigV4 (header and presigned). Upload integrity: `Content-MD5`, `x-amz-checksum-crc32|crc32c|sha1|sha256` and `x-amz-content-sha256` are verified (`BadDigest`). Stored and returned: `Content-Type`, `Content-Disposition`, `Cache-Control`, `Content-Encoding`, `Content-Language`, `Expires`, `x-amz-meta-*`. See [docs/object-serving.md](docs/object-serving.md).

**Not supported**: virtual-hosted buckets (always path-style), tagging, ACL and bucket policy APIs, object lock, replication, `ListObjectVersions`, website hosting, POST form upload, S3 XML lifecycle (use admin REST `/lifecycle/{bucket}`) and event notifications are answered `501 NotImplemented`; versioning is not available (`GetBucketVersioning` says "not enabled"); **SSE-C** headers are refused with `501` (a key the server cannot use is never silently dropped); `x-amz-server-side-encryption` (AES256 / aws:kms) and `x-amz-storage-class` are accepted and ignored, encryption being the per-bucket `encryptAtRest` flag; **Signature Version 2** is refused with `403` (SigV4 only: with boto3 create the client with `Config(signature_version="s3v4")` to get working presigned URLs). The reasons are listed in [docs/ROADMAP.md](docs/ROADMAP.md); plans and tasks live in [`openspec/`](openspec/).

Limits: `S3_MAX_SINGLE_PUT_BYTES` caps a non-multipart upload (default 100 MiB, counted on the decoded size for `aws-chunked`); larger objects use multipart (parts 8 to 64 MiB, up to 10 000 parts). Keys are UTF-8, at most 1024 bytes, decoded once from the URL. A multi-range request is limited in range count and in the total bytes it may ask for.

Operations: `GET /health` and `GET /health/ready` on the S3 port (no credentials; `ready` is `503` while the pod drains on SIGTERM or when free space is below `MIN_FREE_BYTES`), `GET /metrics` on the admin port (Prometheus text, `METRICS_TOKEN` bearer or loopback only), one JSON access line per request on stdout (no query string, no headers), `x-amz-request-id` on every answer, a maintenance job that aborts multipart uploads older than 7 days and removes stray temp files, and a graceful shutdown that lets running downloads and uploads finish.

## MCP server for AI agents (0.4.0, optional)

An AI agent can operate lv-s3 through MCP: `node dist/mcp-stdio.js` (local, stdio) or a Bearer-token Streamable HTTP listener on its own port (`MCP_HTTP_PORT`, off by default, never exposed by the public ingress). 36 tools cover buckets, objects, public-read and inline-content switches, service accounts, presigned links and read-only usage, audit and status. Everything destructive or exposure-changing is a **two-step approval**: `_prepare` changes nothing and returns a short-lived, single-use approval id plus a summary for a human; `_execute` acts only on that id. Service-account secrets are never returned through MCP (a human redeems a one-time claim on the admin API). Read `docs/mcp.md` for setup and `SECURITY.md` for the threat model, including what this does not protect against (a prompt-injected agent that lies about the summary).

## Releases

There are no GitHub Actions. Releases go through the owner's Jenkins (job `lv-s3-main`, `Jenkinsfile`): tests, then a Kaniko build of `backend/Dockerfile` into the cluster registry as `corenty/lv-s3:<version>`, `<version>-<sha12>` and `latest`; the deploy to the Corenty namespace is digest-pinned (`deploy/k8s/corenty`). Bump the version in `package.json`, `backend/package.json` and `frontend/package.json`, update `CHANGELOG.md`, push to `main`, run the job. Publishing to Docker Hub or creating a GitHub Release is a manual step of the owner (`docker pull` the registry image, retag, push).

## Layout

| Path | Role |
|------|------|
| `backend/` | NestJS — S3 API + admin API |
| `frontend/` | Vite + React (Mantine) console |
| `e2e/` | Playwright |
| `tests/docker-e2e/` | Post-compose smoke tests |

## License

[MIT](LICENSE)

> Migrating sealed objects to format 2: `POST /buckets/{name}/maintenance/reseal` (admin token) rewrites them one at a time and is safe to repeat. Do it only when 0.2.0 is no longer your rollback target.
