# ELCODE Marketing Intelligence API

NestJS HTTP API and background worker for ELCODE Marketing Intelligence. The worker dispatches system checks and document parsing through BullMQ and validates AI results against the schemas in the installed `@elcode-org/contracts`.

`GET /brands` lists brand workspaces by name; `POST /brands` creates a brand from its name and derives its URL slug (D-25).

## Prerequisites

- Node 24 LTS and pnpm 11.23.0 (the exact package manager is declared in `package.json`).
- Docker Engine/Desktop with Compose v2 for integration tests and local dependencies.
- Free local ports 3000, 5432, 6379, 8000 and 8333. If a native service already uses one, set `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`, `MOCK_AI_HOST_PORT` or `S3_HOST_PORT` in your shell before `docker compose up`, and change the matching URL in `.env`.

## Setup

The contracts package is private on GitHub Packages. For local installs, put the following in your **user-level** `~/.npmrc`, using a personal access token (classic) with `read:packages` and access to `@elcode-org/contracts`. Keep the token out of this repository:

```ini
//npm.pkg.github.com/:_authToken=YOUR_PERSONAL_ACCESS_TOKEN
```

The repository's `.npmrc` already routes the `@elcode-org` scope to GitHub Packages. See the installed contracts README's **Consumer setup** for the `NODE_AUTH_TOKEN` alternative and package access requirements. CI uses `GITHUB_TOKEN` with `packages: read`; the contracts package must grant this repository read access under **Manage Actions access**.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
pnpm build
docker compose -f infra/docker-compose.yml up -d
docker compose -f infra/docker-compose.yml wait s3-init
pnpm db:migrate
pnpm db:seed
pnpm start:dev
```

In PowerShell, use `Copy-Item .env.example .env`. If PowerShell blocks the `pnpm.ps1` launcher, use `pnpm.cmd` for the same commands. The second Compose command waits for the bucket initializer to exit successfully. Check its exit status before starting the application.

In another terminal, verify `http://localhost:3000/health/live` and `http://localhost:3000/health/ready`.

With the Compose services up and `.env` configured, run the worker in another terminal:

```sh
pnpm build
pnpm start:worker
```

The worker dispatches pending outbox rows to `ai-operations` once Redis is ready and calls the mock at `AI_SERVICE_URL`. On SIGTERM or SIGINT it stops dispatching, interrupts active AI checks at their saved step, and closes its connections. Start commands and the integration and e2e scripts load `.env`. Existing environment variables take precedence.

The worker host needs Playwright Chromium for PNG exports of frozen design versions. Install it with `pnpm exec playwright install chromium` using the worker account. On Linux, use `pnpm exec playwright install --with-deps chromium` to also install system dependencies. Set `RENDER_WEB_URL` to the base URL of the web app serving `/render/design`. If the setting is absent, the worker records an export failure while continuing to process other work. The integration suite also needs Chromium.

Run `pnpm test:e2e` with Compose Postgres, Redis and SeaweedFS up and the bucket initialized. The suite creates its own database and queue prefix, then starts the built API, worker and mock on the host.

## Operation recovery

Each running operation holds a lease, renewed every quarter of its duration. The worker's reaper checks expired leases, deadlines and lost queue entries in batches of 20. After a crash it requeues the operation and resumes from its saved AI operation ID, or submits with the same `request_id` if the submission outcome was unknown. Attempt numbers fence writes and the database permits one proposal per operation. Graceful shutdown releases active leases for prompt recovery.

Transport errors retry within the current run with 1-second exponential backoff capped at 30 seconds, until the deadline. Retryable HTTP errors requeue with 2-second exponential backoff capped at 60 seconds. Those requeues and crash recovery share a cap of five runs; reported AI failures are final. Overdue operations fail with `timeout` and the worker or reaper cancels the AI operation best-effort. Queue IDs use `<operation ID>-<next attempt>` so completed jobs retained in Redis cannot suppress a new run.

Three optional integer environment variables control timing: `OPERATION_LEASE_MS` (default 60000, minimum 1000), `REAPER_INTERVAL_MS` (default 15000, minimum 100), and `OPERATION_DEADLINE_MS` (default 600000, minimum 1000). The API saves the deadline when creating an operation; the worker uses that persisted deadline. The recovery e2e suite uses short timings and restarts processes to exercise crashes and outages without changing the mock's behavior.

## Document ingestion

Completing the current document upload or creating a pasted note queues parsing. After a readable English parse, the worker screens each passage, classifies the document and extracts evidence from the passages that passed screening. The worker saves each result before queuing the next operation. `GET /brands/{brandId}/processing` reports the current step and marks the revision `ready_for_review` after the final extraction batch.

Classification uses the first screened-clean passages and an outline of distinct headings that appear in screened-clean text. `INGESTION_CLASSIFY_MAX_PASSAGES` defaults to 30 and may be set from 1 to 100. `INGESTION_CLASSIFY_MAX_CHARACTERS` defaults to 120,000 UTF-16 code units and may be set from 4 to 600,000. The character limit covers the passage text and outline together. The worker reserves a quarter of that budget when an outline is available and gives it any space left from the passages. The maximum leaves room for JSON escaping and the request envelope under the ingestion service's 5 MB limit. Extraction still processes every clean passage.

The processing response includes `page_count`, `text_coverage` (a fraction from 0 to 1) and `warning`. These fields are null when the information is unavailable. PDF and DOCX files are sent to the parser with their detected MIME types. Two optional worker settings control page limits and warnings.

- `INGESTION_MAX_PAGES` is a positive integer and defaults to 200. A larger page count or a parser `file_too_large` error puts the revision in `needs_replacement_text`. The ingestion service enforces its own cap on fetched files, so coordinate settings on both sides when raising the limit.
- `INGESTION_MIN_TEXT_COVERAGE` is a fraction from 0 to 1 and defaults to 0.2. A parse below this threshold with passages reports `parts of this file have no text layer` and continues through the usual processing steps. A parse with zero passages requests replacement text.

The passages endpoint serves saved text and locations. `GET /brands/{brandId}/files/{fileId}/revisions/{revision}/evidence` serves proposed statements, verified quotes and their locations when a revision is ready for review. Rejected candidates are recorded in private operation diagnostics. Photo processing and evidence review are tracked separately.

Evidence from archived files is absent from the brand's proposed review list. The source revision's evidence endpoint still returns it with `archived: true`. Reviewing that evidence returns `409 SOURCE_ARCHIVED` until the file is restored.

When evidence has a detected condition, confirming for public use as `yes` or leaving the condition blank requires `condition_decision`. Use `keep` to retain the detected condition or supply an edited one. A `yes` choice then becomes `conditional`. Use `dismiss` to clear the condition. A missing decision returns `400 CONDITION_DECISION_REQUIRED`. The review audit records the choice, the confirmed condition, and who reviewed it and when.

`GET /brands/{brandId}/facts?eligible=true` applies the fact's own public-use, date, and re-check rules. A fact with a source locator also requires the current stored revision of an unarchived file with a `use_in_posts` decision. Hand-typed facts without a locator use their own rules. The `brand-strategy.md` export uses live source restrictions even for a published strategy snapshot and groups affected facts under **Source restricted**.

Use `POST /brands/{brandId}/files/{fileId}/revisions/{revision}/replacement-text` with `{"text":"..."}` to supply readable English text for the current revision. The job keeps it alongside the original source. Repeating the same text returns the current processing state. Changed text or a completed newer revision supersedes the old run and discards its passages, classification and evidence. Use `POST` to the same revision's `retry` endpoint to start a new run after a failure.

Photo revisions reject replacement text with `409 NOT_APPLICABLE_FOR_PHOTOS`. A retry is available after a photo description fails and starts a new photo description run.

The worker resends the same request ID, revision pin and signed S3 URL during automatic recovery. The signed URL covers the operation deadline, subject to the S3 signing limit. A manual retry creates a new request ID and, for file input, a new URL.

### Fact conflicts

After the last active ingestion job finishes, the worker waits for `INGESTION_BATCH_QUIET_MS` of inactivity. The default is 2000 ms and the supported range is 100?60000 ms. A pending batch survives worker restarts and supplies the stable AI request ID. A brand can also trigger detection immediately with `POST /brands/{brandId}/conflicts/detect`. The response has an operation ID to poll, or a null ID when there are no related statements to compare.

Detection compares confirmed facts and proposed evidence from current, unarchived sources. It skips sources marked Do not use. A cluster shares one fact type and an exact linked field or field hint. Detection sends at most 10 distinct windows of 2–8 statements per request. Windows overlap by one statement within a large cluster, so every statement appears in a window. Statements in separate windows are compared only if they share a window. A per-brand cursor advances on each queued run and wraps after the final window. Detection excludes price-like statements and preserves prior decisions when the same statement revisions recur.

Failed settled-batch callbacks roll back and retry after 5, 10, 20, and 30 seconds. The worker records retry state in Postgres and logs the final failure on the fifth attempt. New ingestion activity starts a fresh retry budget.

`GET /brands/{brandId}/conflicts` lists open conflicts first and includes the statement snapshots used for detection. Resolve a conflict with `expected_revision` and `kept_statement_ids`, adding a `note` when keeping multiple statements. Dismissing a conflict requires `expected_revision`. The API records decisions as `local_user` during the single-user pilot. Decisions apply to the conflict record. On live fact responses, `in_conflict` is true while the fact belongs to an open conflict. Fact eligibility still follows the public-use and validity rules.

### Follow-up questions

The same settled batch schedules follow-up generation. The worker waits for conflict detection to finish, then includes up to ten open conflicts for that brand alongside its strategy gaps. Manual generation uses the open conflicts available when requested. On completion, the worker discards proposed questions with newly answered targets and keeps proposals for unanswered fields, subject to the existing duplicate checks and three-open-question limit.

### Opt-in check with the real ingestion service

For the PDF and DOCX cases, set `S3_ENDPOINT` to an HTTPS endpoint that the API, test runner and ingestion service can reach and trust. Include its hostname in the ingestion service's `INGESTION_FILE_ALLOWED_HOSTS`. The real service's input contract requires HTTPS file links. The mock accepts signed HTTP links from loopback for local and CI runs.

Set `AI_SHARED_SECRET` in the shell or `.env` to the real service's secret. Run from the API checkout with local Postgres, Redis and S3 available. The harness starts its own API and worker and uses the existing ingestion service.

```powershell
$env:INGESTION_REAL_E2E = '1'
$env:AI_SERVICE_URL = 'http://127.0.0.1:8001'
corepack pnpm test:e2e ingestion-real
```

The check uses a private database and exercises a two-page PDF, a DOCX fixture and pasted replacement text. It verifies parsed passages and proposed evidence after screening, classification and extraction. CI skips the real-service check by default.

## Prices in facts and evidence

Facts use a shared English-language heuristic that detects currency amounts, explicit price wording and numeric rates. Fact writes return `400 PRICE_NOT_A_FACT` when the statement or condition matches. Evidence checks also scan the quote and drop matching items. Eligibility and the Markdown facts section filter matching legacy facts.

## Retrieval for posts

`GET /brands/{brandId}/posts/{postId}/context` and every content request hold the facts, photos and passages that best match the post's brief (D-48). Only items posts may use are ranked: `KnowledgeEligibility` decides which facts, photos and files qualify, and `RetrievalRepository.passages` adds the passage conditions. Ranking fuses vector similarity with Postgres full-text matches.

The worker's `EmbeddingSweep` runs every second. It finds facts, passages, photo descriptions and briefs whose current revision has no row in `item_embeddings`, reuses a vector when the text is unchanged, and queues one `ingestion.embed_texts` operation per brand for up to 64 of the rest. After a failure it waits 30 seconds, doubling to at most 30 minutes. Requests never wait for a vector: without one, word matches come first, then the newest facts and photos. The mock's vectors depend only on the exact text, so they exercise the flow but say nothing about ranking quality.

## Abandoned uploads

The worker sweeps up to 20 pending uploads per cycle after the five-minute PUT link and an additional five-minute grace period. It marks each revision abandoned, then deletes its staging object. If the deletion fails, a later sweep retries it. `UPLOAD_CLEANUP_INTERVAL_MS` controls the sweep interval and defaults to 60,000 milliseconds.

The library shows files with a stored revision. File details omit abandoned revisions, and completion returns `409 UPLOAD_ABANDONED` for an abandoned revision. The next upload gets a new revision number.

To check photo description against the same running service, set `PHOTO_DESCRIPTION_REAL_E2E=1` and run `corepack pnpm test:e2e photo-description-real`. The test uploads a synthetic PNG, waits for the proposal, and checks that the service reports no people. It is skipped by default.

## Commands

| Command                                                   | Purpose                                                               |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                          | Install exact dependencies from the existing lockfile                 |
| `pnpm start:dev`                                          | Compile/watch and serve HTTP                                          |
| `pnpm start`                                              | Run `dist/main.js` after building                                     |
| `pnpm start:worker`                                       | Run `dist/worker.js` after building                                   |
| `pnpm start:mock-ai`                                      | Run the independent `dist/mock-ai/main.js` after building             |
| `pnpm lint`                                               | ESLint strict typed rules and Prettier check                          |
| `pnpm format`                                             | Format maintained files                                               |
| `pnpm typecheck`                                          | Strict TypeScript check of source and tests                           |
| `pnpm test`                                               | Build, then unit, HTTP and process tests without containers           |
| `pnpm test:int`                                           | Integration tests against the real configured dependencies            |
| `pnpm test:e2e`                                           | End-to-end operation pipeline tests with the real dependencies        |
| `pnpm report:ai-usage --brand <slug>`                     | Read-only report of AI duration and cost per operation (D-49)         |
| `pnpm openapi:generate`                                   | Build and write `openapi/elcode-api.openapi.json`                     |
| `pnpm openapi:lint`                                       | Lint the committed description with Redocly                           |
| `pnpm build`                                              | Compile API, worker and mock AI to `dist/` with one Nest build        |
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
- `node:24.22.3-alpine3.24`: the independent mock AI process. It installs Linux production dependencies into a named volume. Run `pnpm build` first and set `NODE_AUTH_TOKEN` as described below.

All published dependency ports bind to loopback. The S3 identity in `infra/seaweedfs-s3.json`, `.env.example` and the initializer deliberately match; these are public local-only placeholders. Use environment-specific secrets for any hosted setup. Postgres, Redis and SeaweedFS have health checks and named volumes. The SeaweedFS health check probes the master; the initializer and `/health/ready` separately prove the signed S3 bucket path. No image tag is `latest`; `pg18` is the task-mandated Postgres tag.

## Configuration

The API and worker require the variables below except `CORS_ORIGINS`, `PORT` and `QUEUE_PREFIX`, which have defaults. The optional recovery timings are listed in Operation recovery above. A missing or invalid value stops either process before startup with one message listing all invalid variable names. Validation happens once and the frozen configuration is injected throughout the module tree. The mock AI has its own configuration described below.

| Variable                | Validation / purpose                                                         | Local example                                                   |
| ----------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `CORS_ORIGINS`          | Optional comma-separated exact HTTP(S) origins; unset or empty disables CORS | `http://localhost:5173,http://127.0.0.1:4173`                   |
| `DATABASE_URL`          | Postgres/PostgreSQL URL                                                      | `postgresql://elcode:local-only-password@127.0.0.1:5432/elcode` |
| `REDIS_URL`             | Redis/rediss URL                                                             | `redis://127.0.0.1:6379`                                        |
| `QUEUE_PREFIX`          | BullMQ prefix matching `^[a-z0-9][a-z0-9_-]{0,63}$`                          | `elcode`                                                        |
| `S3_ENDPOINT`           | HTTP(S) S3 endpoint; enables path-style requests                             | `http://127.0.0.1:8333`                                         |
| `S3_BUCKET`             | Lowercase bucket name, 3–63 characters                                       | `elcode-local`                                                  |
| `AWS_ACCESS_KEY_ID`     | Nonblank access key; used to sign S3 requests                                | `elcode-local-access`                                           |
| `AWS_SECRET_ACCESS_KEY` | Nonblank S3 signing secret                                                   | Local placeholder in `.env.example`                             |
| `AWS_REGION`            | Nonblank S3 signing region                                                   | `us-east-1`                                                     |
| `AI_SERVICE_URL`        | HTTP(S) base URL of the AI service; a path is kept, no query or fragment     | `http://127.0.0.1:8000`                                         |
| `AI_SHARED_SECRET`      | Nonblank secret used to authenticate the worker to the AI service            | Local placeholder in `.env.example`                             |
| `LOG_LEVEL`             | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`                 | `info`                                                          |
| `PORT`                  | Integer 1–65535; defaults to 3000                                            | `3000`                                                          |

CORS lets the web app call the API from its own origin; list each allowed web origin exactly, without a trailing slash.

Logs use nestjs-pino JSON and `request_id`. Incoming `x-request-id` values are accepted if they contain 1–128 ASCII letters, digits, underscores or hyphens. Otherwise the API generates a UUID. Every response echoes `x-request-id`, including parser errors. Request logs include the method, path and ID. Structured log redaction covers authorization headers, cookies, `X-Service-Secret`, AWS credentials, connection URLs and the shared secret in configuration fields.

## Health and errors

`GET /health` and `GET /health/live` return `200 {"status":"ok"}` when HTTP is up. `GET /health/ready` concurrently checks Postgres (`SELECT 1`), Redis (`PING`) and S3 (`HeadBucket` with signing and path-style addressing). Each dependency has a two-second outer deadline plus shorter client timeouts. A healthy response is:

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
    "request_id": "request-123",
    "details": {
      "status": "not_ready",
      "dependencies": { "postgres": "up", "redis": "down", "s3": "up" }
    }
  }
}
```

Other HTTP errors use the same `error.code`, `error.message` and `error.request_id` fields. Framework errors use HTTP status names such as `NOT_FOUND`. Operation conflicts use `REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT` or `OPERATION_FINISHED`. Unknown failures return `INTERNAL_SERVER_ERROR` with a generic message and a correlated server log.

## Verification and CI

Run `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`. Run `pnpm test:int` and `pnpm test:e2e` with local services up. Integration tests exercise real readiness, PostgreSQL persistence and concurrent outbox claims. The e2e suite drives the operation pipeline through HTTP.

CI uses the sibling contracts repository's pinned Action SHAs, read-only contents and packages permissions, and checkout with persisted credentials disabled. Both install steps authenticate to GitHub Packages with the job's `GITHUB_TOKEN`. One job installs with the frozen lockfile, lints, lints the API description, type-checks, runs unit tests and builds. A separate integration job uses Postgres and Redis service containers, starts authenticated SeaweedFS with `docker run`, initializes the bucket, and runs `pnpm test:int`.

## Mock AI service

The mock implements the AI service HTTP operation contract for `system.echo` and the ingestion operations (D-08, D-27). It uses in-memory state and imports no API modules or API configuration. All state, including request IDs and first-attempt scenario tracking, is lost on restart.

After copying `.env.example` to `.env`, start it on the host:

```sh
pnpm build
pnpm start:mock-ai
```

Or run it beside the local dependencies with Compose:

```sh
pnpm build
export NODE_AUTH_TOKEN="$(gh auth token)"
docker compose -f infra/docker-compose.yml up -d mock-ai
```

`NODE_AUTH_TOKEN` must be a GitHub token with `read:packages` and access to `@elcode-org/contracts`. The example uses the authenticated GitHub CLI; ensure its token has that scope, or set a suitable personal access token in your shell. In PowerShell, use `$env:NODE_AUTH_TOKEN = gh auth token`. Keep the token out of repository files and command output.

`docker compose -f infra/docker-compose.yml up -d` starts the mock beside the other services. The token is checked inside the mock's startup command: without it, the mock exits with a clear message and the other services still start.

Run `pnpm build` **before** starting the mock in Compose. The container mounts `dist`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and the repository `.npmrc` read-only. It does not mount the host's `node_modules`, whose Windows pnpm links cannot resolve in Linux. Instead, `/app/node_modules` uses the `mock-ai-node-modules` named volume. Each startup enables Corepack, selects the pnpm version from `packageManager`, runs `pnpm install --prod --frozen-lockfile`, then executes `node dist/mock-ai/main.js`.

The install disables manifest saving and lifecycle scripts so the read-only workspace files stay unchanged. It prefers cached packages and uses pnpm's repeat-install check to skip unchanged installations. The package store, metadata cache and Corepack cache live in the same named volume, so container restarts and recreation can reuse them.

Package authentication uses a temporary user-level npmrc at `/tmp/mock-ai.npmrc`, selected through `NPM_CONFIG_USERCONFIG`. It contains a literal `${NODE_AUTH_TOKEN}` reference, which pnpm resolves from the environment; the token is never written into an image, repository file or named volume. After a successful install, the command removes that temporary file and unsets the token before starting Node. No Dockerfile or token logging is involved. The token is still part of the container's configuration (visible to `docker inspect`) while the container exists, so use a read-only token and remove the container (`docker compose … rm -sf mock-ai`) on shared machines.

Compose reads interpolation variables from the shell (or an explicitly supplied `--env-file .env`); its defaults match `.env.example`. It fixes the internal port at 8000 and publishes it only on loopback. No unauthenticated health endpoint exists.

Every request must include `X-Service-Secret: <AI_SHARED_SECRET>` (D-15), including unknown routes. Missing or wrong secrets get 401 before JSON parsing. The secret is compared using SHA-256 digests and `crypto.timingSafeEqual`. Logs contain only safe request metadata, never bodies or secrets.

| Endpoint                          | Behaviour                                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/operations`             | Validate the request envelope and operation input; create with 201, `created: true`, `state: queued`                              |
| `GET /v1/operations/{id}`         | Compute current status and running progress from elapsed time                                                                     |
| `GET /v1/operations/{id}/result`  | Return the result after success; otherwise 409 `not_ready` (`retryable: true` while running, false after failure or cancellation) |
| `POST /v1/operations/{id}/cancel` | Cancel unfinished work permanently; finished work returns its current status unchanged with 200                                   |

Submit the contract `operation-request` envelope, including `schema_version: 1`, stable UUID `request_id`, `operation_type: "system.echo"`, UUID `snapshot_id`, `input_hash` (`sha256:` plus 64 lowercase hex characters), `depends_on`, and `input: { "message": "hello", "mock_scenario": "success" }`. Reusing the request ID and hash returns 200, `created: false`, and the same operation ID. Reusing the ID with a different hash gets 409 `request_conflict`. The mock compares the supplied hash without recomputing it. Unknown or malformed operation IDs get 404 `not_found`. Errors use the contract's top-level `{ code, message, retryable, details? }` body.

Select a scenario with `input.mock_scenario`; omitting it means `success`:

| Scenario             | Behaviour                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `success`            | Running until the success delay, then succeeds with `{ message: input.message }`                                                                                        |
| `slow`               | Same result after the slow delay; elapsed-time progress rises from 0 and stays at most 99 until completion                                                              |
| `submit_timeout`     | First submit creates the operation and destroys the socket without a response; retrying the same ID/hash returns it with `created: false`, then it behaves like success |
| `transient_error`    | First submit returns 503 `unavailable`, `retryable: true`, creating nothing; next submit creates with `created: true`, then behaves like success                        |
| `permanent_failure`  | After the success delay, fails with `mock_permanent_failure`, `retryable: false`; this intentionally unknown code tests consumer retry policy                           |
| `invalid_output`     | Succeeds with a valid result envelope but `{ echo: input.message }`, which fails the `system.echo` output schema                                                        |
| `fabricated_content` | Succeeds with a schema-valid invented message that differs from the input, violating the semantic echo rule                                                             |

The mock calculates state on reads without timers, uses an injected monotonic clock, and returns fixed provenance with model `mock-ai`. Only the submit response for new work says `queued`; reads report running or a terminal state according to elapsed time. Tests use a fake clock and validate every received response body with the pinned contract schemas.

| Variable                   | Validation / default                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `AI_SHARED_SECRET`         | Required nonblank secret; local example `local-only-ai-secret-change-for-hosting`     |
| `MOCK_AI_PORT`             | Integer 1–65535; default `8000` on the host; Compose fixes the container port at 8000 |
| `MOCK_AI_SUCCESS_DELAY_MS` | Nonnegative safe integer milliseconds; default `300`                                  |
| `MOCK_AI_SLOW_DELAY_MS`    | Nonnegative safe integer milliseconds; default `600000`                               |
| `LOG_LEVEL`                | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`; default `info`          |
| `MOCK_AI_HOST_PORT`        | Compose host port only; default `8000`; set in the shell or Compose env file          |

Configuration is parsed once at startup and invalid settings name the variables without printing their values. Zero delay is allowed and completes on the first read. The mock requires no database, Redis, S3 or API settings.

Shared project instructions and task state are in the parent planning repository; see `AGENTS.md`.

## Database

Each process has one application Postgres pool for Drizzle repositories (up to 10 connections, a 10-second connection timeout and TCP keepalive, with no query or statement timeout). Readiness uses a separate two-connection pool with 1500 ms connection, query and statement timeouts. Both pools close on shutdown. Idle connection errors emit warnings containing only a sanitized message and code. State columns are text with generated CHECK constraints; the allowed values and transition graphs live in TypeScript.

- `brands`: brand workspaces with a unique slug; the seed creates EL-OS.
- `ai_input_snapshots`: frozen JSON input, dependency revisions and SHA-256 input hash; a database trigger rejects all updates.
- `ai_operations`: request identity, state, retry/deadline bookkeeping and snapshot reference.
- `outbox_events`: pending/dispatched work records ordered by an identity dispatch sequence.
- `ai_proposals`: validated output, version provenance and the user's decision state.

Every child reference includes the brand ID. Repository methods are brand-scoped except for the system dispatcher’s pending outbox claim. Creating an operation commits its snapshot and outbox event in the same transaction. Request IDs are globally unique. A matching brand and input hash return the existing operation, and other collisions return a generic conflict. Snapshots record exact revisions as `{ record_type, record_id, revision }`. Hashing sorts object keys recursively and preserves array order, including dependency order. It omits undefined object properties and rejects undefined root values and array elements. Dispatch sequences are read as JavaScript numbers. Only applied and rejected proposals record a decision timestamp.

```sh
pnpm db:generate
pnpm db:migrate
pnpm db:seed
```

`db:generate` runs drizzle-kit against `src/db/schema/` and writes SQL plus snapshots to `drizzle/`. To add a migration, change the schema, run `pnpm db:generate`, review the generated SQL, and commit it with the schema change. Never hand-edit generated migrations. For SQL that drizzle-kit cannot express, create a custom migration with `pnpm db:generate --custom --name=description` and put that SQL in the custom file.

`db:migrate` and `db:seed` build TypeScript and run the compiled Node entry points, loading `.env` if present. Migration paths resolve from the repository location, independently of the shell's working directory. Both commands are safe to repeat. The seed inserts EL-OS (`019a8f00-0000-7000-8000-000000000001`, exported as `EL_OS_BRAND_ID`) once and does not overwrite an existing brand.

Rollback is **forward-fix only**: fix a bad migration with a new migration. Never edit or delete an applied migration, and never use down migrations. Migrations run explicitly before deploying or starting the application; application startup does not migrate or seed.

`pnpm test:int` builds first. Jest global setup creates a random `elcode_test_<random>` database using `DATABASE_URL`, applies the real migrations and seeds it. All integration suites, including readiness, use that database. Global teardown drops only that run's database, and setup cleans it up if migration or seeding fails. The configured Postgres user therefore needs permission to create and drop databases. Tests never reset the configured application database. CI also migrates and seeds the service database twice before running this isolated suite.

## API description

This repository owns the description of its public HTTP API (D-28). The web app generates its client types from it.

| Path                                      | What it is                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/openapi/routes.ts`                   | The route registry: method, path, request schemas and the response schema per status |
| `openapi/schemas/api-*.json`              | Response schemas (JSON Schema 2020-12), registered in `src/openapi/api-schemas.ts`   |
| `openapi/fixtures/api-*/{valid,invalid}/` | Examples each schema must accept or reject                                           |
| `openapi/elcode-api.openapi.json`         | The generated, committed description. Never edit it by hand                          |

Request shapes come from the same zod schemas the controllers use. The generator uses zod 4's input-mode JSON Schema conversion and overrides the free-form `input` node with the `system-echo-input` contract reference, matching the controller's second validation step. The generated file is self-contained: every schema it references sits under `components.schemas`. The `api-*` schemas come from `openapi/schemas`; the AI schemas they use (`uuid`, `operation-state`, `provenance`, `system-echo-*` and so on) are copied from the installed `@elcode-org/contracts`, never written twice. The public error envelope uses `request_id` for correlation.

To add or change a route:

1. Edit the registry and, if a response changes, the schema in `openapi/schemas/` with fixtures for it (a new schema is also added to `apiSchemaNames`).
2. Bump `PUBLIC_API_VERSION` in `src/openapi/build-openapi.ts` (semver) whenever a route, request or referenced response schema changes.
3. Run `pnpm openapi:generate` and `pnpm openapi:lint`, and commit the regenerated file with the change.

No contracts release is needed unless an AI schema changes. Tests compare the generated document with the committed file, the running app's route table with the registry, every fixture with its schema, and real HTTP responses (unit and integration) with the response schemas. The `api-*` files in `@elcode-org/contracts` 0.3.0 and earlier are deprecated and not used.

### Strategy suggestions and answer analysis

`POST /brands/{brandId}/strategy/suggestions/generate` accepts an optional
`section_id` (`basics` or `s1`–`s7`). Poll the returned `operation_ids`
through the operations endpoint, then fetch `GET .../strategy/suggestions`.
Generation targets unfilled fields in incomplete, non-deferred answers.
An open current suggestion or active generation reuses its operation ID for
that field. Finished generations are reused for 30 seconds before the same
field can be sent again.
Deferred field keys for the whole brand are sent as known gaps.
The three audience questions use distinct child keys under `s3.segments[]`.

Each field gets up to 40 evidence items. Selection fills the list with usable
confirmed items first, then fills any remaining slots with proposed items.
Within each review status, matching extraction hints and linked fact fields
come first, then the newest extraction or fact update, then evidence UUID.
A parent audience hint also matches its child keys. Fields with identical
ranked evidence share an operation of up to five fields. Sources must belong to
the brand's current stored, unarchived revisions. Proposed evidence can come
from undecided and reference-only sources.
Do-not-use, rejected, expired, instruction-like, and price evidence is excluded.
Confirmed facts must be public or conditional, date-valid, clear of re-checks,
and carry a verifiable source revision marked `use_in_posts` and a quote. Stated conditions travel with the evidence. A brand without
usable evidence gets `409 NO_EVIDENCE`. When available evidence does not
support a particular field, the field stays empty and appears in the operation
proposal's `unanswerable` list alongside any known gaps.

Suggestions keep their source references and base answer revision. An open,
current suggestion makes an empty question appear suggested without creating an
answer revision. An edit, dismissal, or loss of source eligibility clears that
state when no other current suggestion remains. A section with a suggested
answer requires an answer or deferral before review.

Use `POST .../suggestions/{id}/accept` with `expected_revision` to copy a
suggestion into a blank plain-text field when all citations are confirmed.
Each citation has a `review_status` of `confirmed` or `proposed`. A proposed
citation returns `409 REVIEW_EVIDENCE_FIRST` for direct plain-text acceptance.
Confirmation can unlock an existing citation when the statement is preserved
and the fact still matches the condition recorded at confirmation. An explicit
keep or dismiss decision can change that recorded condition. Correcting the
statement or rejecting the evidence makes the suggestion stale.
Structured fields return `409 EDIT_REQUIRED`. To use the suggestion in an
edited answer, send the edited value with the same expected revision and
`suggestion_id` on the answer PUT, including when a citation is proposed.
The save and decision are atomic. Dismissal is available through
`POST .../suggestions/{id}/dismiss`.

Nonblank answers schedule analysis a second after saving, including answers
accepted from a suggestion or saved through a follow-up. A new save cancels
any unfinished analysis for the previous revision. Single text fields keep
their original text. Structured fields become labelled text with internal
IDs omitted. `GET .../strategy/answers/{questionId}/analysis` shows statements,
claims and gaps for the current revision, or `analysis: null` while no result
is available. The real-service check is opt-in through
`STRATEGY_AI_REAL_E2E=1` with `STRATEGY_AI_REAL_URL` defaulting to
`http://127.0.0.1:8001`.

Open contract question for Abdelrahman and Mina: should a future ingestion
contract accept a `fact` revision pin for confirmed hand-entered facts?
Contracts 0.3.0 requires a `source_revision` pin per suggestion evidence item.
