# ELCODE Marketing Intelligence API

NestJS foundation for the ELCODE Marketing Intelligence HTTP API and background worker (MI-003). Both entry points share one module tree and one build. The current application provides validated configuration, JSON logs, request correlation, health checks and consistent HTTP errors. MI-004 adds the database schema, migrations and brand-scoped persistence foundation. Product endpoints, queues, contracts and mock AI remain later tasks.

## Prerequisites

- Node 24 LTS and pnpm 11.23.0 (the exact package manager is declared in `package.json`).
- Docker Engine/Desktop with Compose v2 for integration tests and local dependencies.
- Free local ports 3000, 5432, 6379 and 8333. If a native Postgres, Redis or S3 service already uses one, set `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT` or `S3_HOST_PORT` in your shell before `docker compose up`, and change the matching URL in `.env`.

## Setup

```sh
pnpm install --frozen-lockfile
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d
docker compose -f infra/docker-compose.yml wait s3-init
pnpm start:dev
```

In PowerShell, use `Copy-Item .env.example .env`. If PowerShell blocks the `pnpm.ps1` launcher, use `pnpm.cmd` for the same commands. The second Compose command waits for the bucket initializer to exit successfully. Check its exit status before starting the application.

In another terminal, verify `http://localhost:3000/health` and `http://localhost:3000/health/ready`. The AI URL is reserved configuration; MI-003 does not contact it and does not require an AI service.

To run the worker separately:

```sh
pnpm build
pnpm start:worker
```

The worker logs its startup, waits without opening an HTTP port, and closes shared providers on SIGTERM or SIGINT. No queue processing exists yet. All start commands and `test:int` load `.env` through Node's built-in environment-file support; existing environment variables take precedence. `pnpm test` uses isolated fixtures and does not need `.env` or containers.

## Commands

| Command                                                   | Purpose                                                               |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                          | Install exact dependencies from the existing lockfile                 |
| `pnpm start:dev`                                          | Compile/watch and serve HTTP                                          |
| `pnpm start`                                              | Run `dist/main.js` after building                                     |
| `pnpm start:worker`                                       | Run `dist/worker.js` after building                                   |
| `pnpm lint`                                               | ESLint strict typed rules and Prettier check                          |
| `pnpm format`                                             | Format maintained files                                               |
| `pnpm typecheck`                                          | Strict TypeScript check of source and tests                           |
| `pnpm test`                                               | Build, then unit, HTTP and process tests without containers           |
| `pnpm test:int`                                           | Integration tests against the real configured dependencies            |
| `pnpm build`                                              | Compile both entry points to `dist/` with one Nest build              |
| `docker compose -f infra/docker-compose.yml up -d`        | Start local services with health checks                               |
| `docker compose -f infra/docker-compose.yml wait s3-init` | Wait for bucket initialization to finish                              |
| `docker compose -f infra/docker-compose.yml logs`         | Inspect dependency and bucket initialization logs                     |
| `docker compose -f infra/docker-compose.yml down`         | Stop services; preserve named data volumes                            |
| `node --env-file=.env infra/init-s3.mjs`                  | Retry signed local bucket initialization from the host (CI uses this) |

Jest runs TypeScript ESM through ts-jest and Node's `--experimental-vm-modules`; Node may emit an experimental-feature warning. The unit command builds first so lifecycle tests execute the actual compiled entry points. On Windows, shutdown tests inject the process signal event through test-only IPC because Windows cannot deliver POSIX signals; Linux CI sends actual SIGTERM/SIGINT. Both paths require a zero exit and the shutdown log within the existing test timeout.

## Local infrastructure

`infra/docker-compose.yml` runs:

- `pgvector/pgvector:0.8.7-pg18-trixie`: PostgreSQL 18 with pgvector available, persisted under `/var/lib/postgresql` (the PostgreSQL 18 image layout).
- `redis:7.4.12-alpine`: append-only persistence and `maxmemory-policy noeviction`, with a named `/data` volume.
- `chrislusf/seaweedfs:4.54`: SeaweedFS in `server -s3` mode with a named data volume and an explicit signed S3 identity. This implements the user-selected local S3 service without cloud resources.
- `amazon/aws-cli:2.41.1`: a one-shot initializer that retries S3 startup and creates `elcode-local` idempotently. Bucket creation belongs to infrastructure, never application startup.

All published dependency ports bind to loopback. The S3 identity in `infra/seaweedfs-s3.json`, `.env.example` and the initializer deliberately match; these are public local-only placeholders. Use environment-specific secrets for any hosted setup. Services have health checks and named volumes. The SeaweedFS health check probes the master; the initializer and `/health/ready` separately prove the signed S3 bucket path. No image tag is `latest`; `pg18` is the task-mandated Postgres tag.

## Configuration

Every variable except `PORT` is required. A missing or invalid value stops either process before startup with one message listing all invalid variable names and no values. Validation happens once and the frozen configuration is injected throughout the module tree. No full configuration is printed.

| Variable                | Validation / purpose                                         | Local example                                                   |
| ----------------------- | ------------------------------------------------------------ | --------------------------------------------------------------- |
| `DATABASE_URL`          | Postgres/PostgreSQL URL                                      | `postgresql://elcode:local-only-password@127.0.0.1:5432/elcode` |
| `REDIS_URL`             | Redis/rediss URL                                             | `redis://127.0.0.1:6379`                                        |
| `S3_ENDPOINT`           | HTTP(S) S3 endpoint; enables path-style requests             | `http://127.0.0.1:8333`                                         |
| `S3_BUCKET`             | Lowercase bucket name, 3–63 characters                       | `elcode-local`                                                  |
| `AWS_ACCESS_KEY_ID`     | Nonblank access key; used to sign S3 requests                | `elcode-local-access`                                           |
| `AWS_SECRET_ACCESS_KEY` | Nonblank S3 signing secret                                   | Local placeholder in `.env.example`                             |
| `AWS_REGION`            | Nonblank S3 signing region                                   | `us-east-1`                                                     |
| `AI_SERVICE_URL`        | HTTP(S) URL, reserved for later AI client                    | `http://127.0.0.1:8000`                                         |
| `AI_SHARED_SECRET`      | Nonblank service secret, reserved for later AI client        | Local placeholder in `.env.example`                             |
| `LOG_LEVEL`             | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`                                                          |
| `PORT`                  | Integer 1–65535; defaults to 3000                            | `3000`                                                          |

Logs use nestjs-pino JSON and `request_id`. Incoming `x-request-id` values are accepted if they contain 1–128 ASCII letters, digits, underscores or hyphens; otherwise the API generates a UUID. Every response echoes `x-request-id`, including parser errors. Request serialization allows only method and ID, excluding headers, URLs, bodies and query strings. Redaction also covers authorization, cookies, `x-ai-shared-secret` (the reserved AI header), AWS credentials, connection URLs and the shared secret in structured configuration fields. Arbitrary error messages and stacks are excluded. Application code must keep secrets out of free-text log messages.

## Health and errors

`GET /health` returns `200 {"status":"ok"}` when HTTP is up, without dependency access. `GET /health/ready` concurrently checks Postgres (`SELECT 1`), Redis (`PING`) and S3 (`HeadBucket` with signing and path-style addressing). Each dependency has a two-second outer deadline plus shorter client timeouts. A healthy response is:

```json
{
  "status": "ok",
  "dependencies": { "postgres": "up", "redis": "up", "s3": "up" }
}
```

Failures return 503 with the dependency report in the shared HTTP error envelope:

```json
{
  "error": {
    "code": "DEPENDENCIES_UNAVAILABLE",
    "message": "Dependencies are unavailable",
    "requestId": "request-123",
    "details": {
      "status": "not_ready",
      "dependencies": { "postgres": "up", "redis": "down", "s3": "up" }
    }
  }
}
```

Other HTTP errors use the same `error.code`, `error.message`, `error.requestId` fields. Codes follow HTTP status names (for example `NOT_FOUND`); unknown failures become `INTERNAL_SERVER_ERROR` with a generic message and a correlated server log, without stack traces or connection details.

## Verification and CI

Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, then `pnpm test:int` with local services up. Integration tests require actual dependency access and prove PostgreSQL 18 can create the `vector` extension inside a rolled-back transaction. They also exercise real readiness over HTTP. They do not create product schemas or migrations.

CI uses the sibling contracts repository's pinned Action SHAs, read-only contents permissions and checkout with persisted credentials disabled. One job installs with the frozen lockfile, lints, type-checks, runs unit tests and builds. A separate integration job uses Postgres and Redis service containers, starts authenticated SeaweedFS with `docker run`, initializes the bucket, and runs `pnpm test:int`.

Shared project instructions and task state are in the parent planning repository; see `AGENTS.md`.

## Database

Each process has one application Postgres pool for Drizzle repositories (up to 10 connections, a 10-second connection timeout and TCP keepalive, with no query or statement timeout). Readiness uses a separate two-connection pool with 1500 ms connection, query and statement timeouts. Both pools close on shutdown. Idle connection errors emit warnings containing only a sanitized message and code. State columns are text with generated CHECK constraints; the allowed values and transition graphs live in TypeScript.

- `brands`: brand workspaces with a unique slug; the seed creates EL-OS.
- `ai_input_snapshots`: frozen JSON input, dependency revisions and SHA-256 input hash; a database trigger rejects all updates.
- `ai_operations`: request identity, state, retry/deadline bookkeeping and snapshot reference.
- `outbox_events`: pending/dispatched work records ordered by an identity dispatch sequence.
- `ai_proposals`: validated output, version provenance and the user's decision state.

Every child reference includes the brand ID, so even direct inserts cannot link records across brands. Repositories require a brand ID for every method. Creating an operation commits its snapshot and outbox event in the same transaction. Request IDs are globally unique; a matching brand and input hash return the existing operation, and other collisions raise a generic conflict without exposing another brand's records. Snapshots record dependencies as `{ kind: string, id: string, revisionId: string }`, with exact revision IDs. Hashing sorts object keys recursively and preserves array order, including dependency order. Undefined object properties are omitted to match JSON storage; undefined root values and array elements are rejected. Dispatch sequences are read as JavaScript numbers so rows can be serialized. Stale proposals leave `decided_at` empty; only applied and rejected proposals record a decision timestamp.

```sh
pnpm db:generate
pnpm db:migrate
pnpm db:seed
```

`db:generate` runs drizzle-kit against `src/db/schema/` and writes SQL plus snapshots to `drizzle/`. To add a migration, change the schema, run `pnpm db:generate`, review the generated SQL, and commit it with the schema change. Never hand-edit generated migrations. For SQL that drizzle-kit cannot express, create a custom migration with `pnpm db:generate --custom --name=description` and put that SQL in the custom file.

`db:migrate` and `db:seed` build TypeScript and run the compiled Node entry points, loading `.env` if present. Migration paths resolve from the repository location, independently of the shell's working directory. Both commands are safe to repeat. The seed inserts EL-OS (`019a8f00-0000-7000-8000-000000000001`, exported as `EL_OS_BRAND_ID`) once and does not overwrite an existing brand.

Rollback is **forward-fix only**: fix a bad migration with a new migration. Never edit or delete an applied migration, and never use down migrations. Migrations run explicitly before deploying or starting the application; application startup does not migrate or seed.

`pnpm test:int` builds first. Jest global setup creates a random `elcode_test_<random>` database using `DATABASE_URL`, applies the real migrations and seeds it. All integration suites, including readiness, use that database. Global teardown drops only that run's database, and setup cleans it up if migration or seeding fails. The configured Postgres user therefore needs permission to create and drop databases. Tests never reset the configured application database. CI also migrates and seeds the service database twice before running this isolated suite.
