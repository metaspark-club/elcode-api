# elcode-api — agent instructions

This repository is part of **ELCODE Marketing Intelligence**. The rules, plans and task state live in the **planning repository**, `ELCODE-org/elcode-marketing-intelligence`. Locally it is the parent folder of this checkout (`../`).

## Read first

1. `../AGENTS.md`: the shared rules (reading order, permission, git, finishing a task).
2. `../.agents/project-context.md`: the product and boundaries that shape every change.
3. For a task: `../.agents/progress.md`, `../.agents/tasks/MI-XXX.md`, `../.agents/architecture-rules.md` and `../.agents/engineering-standards.md`.

If the planning repository is not next to this checkout, clone it as the parent folder before starting a task. Do not work from memory of the rules.

## This repository

- **Purpose:** NestJS HTTP API and background worker, persistence, local infrastructure and the mock AI service.
- **Owner:** Abdo.
- **Runtime:** Node 24 LTS, pnpm 11.23.0, TypeScript 6 strict, native ESM.

## Commands

| Command                          | What it does                                         |
| -------------------------------- | ---------------------------------------------------- |
| `pnpm install --frozen-lockfile` | Install the pinned dependencies                      |
| `pnpm start:dev`                 | Build and watch the HTTP entry point; load `.env`    |
| `pnpm start`                     | Run built HTTP entry point; load `.env`              |
| `pnpm start:worker`              | Run built worker; load `.env`                        |
| `pnpm start:mock-ai`             | Run built mock AI service (D-08); load `.env`        |
| `pnpm lint`                      | ESLint and Prettier checks                           |
| `pnpm format`                    | Apply Prettier formatting                            |
| `pnpm typecheck`                 | Strict type check, including tests                   |
| `pnpm test`                      | Build and run container-free unit/HTTP/process tests |
| `pnpm test:int`                  | Real Postgres, Redis and S3 integration tests        |
| `pnpm test:e2e`                  | Run the built HTTP API, worker and mock AI together  |
| `pnpm report:ai-usage`           | Read-only AI duration and cost report (D-49)         |
| `pnpm openapi:generate`          | Build and write `openapi/elcode-api.openapi.json`    |
| `pnpm openapi:lint`              | Lint the committed API description                   |
| `pnpm build`                     | Build both entry points together                     |

## Repository-specific rules

- Controllers validate transport input and call services; services own rules and transactions; repositories own SQL; providers own external calls.
- HTTP and worker entry points share persistence modules and a build, and run as separate processes.
- Configuration is parsed once per process and injected. Never log configuration secrets, request bodies or presigned URLs.
- The application never creates S3 buckets. Infrastructure initialization owns that operation.
- The queue, outbox dispatcher, operation reaper and AI service client live in `src/ai-integration/worker/` and run in the worker process.
- Consumers use pinned releases from the contracts repository, never imports from sibling checkouts.

Task state and handoffs go in the planning repository on the same task branch. A delegated work order may restrict writes to this repository and leave those steps to the orchestrator.
