# OpportunityAI

OpportunityAI is a source-aware opportunity discovery and application-planning application for students and aspiring researchers. It combines an authenticated student workspace with a bounded research pipeline, durable provenance, explainable matching, saved opportunities, plans, tasks, dashboard activity, and in-app notifications.

The application does not submit applications automatically. Source eligibility is separate from personal eligibility: unknown requirements remain unknown, and a match score is not an acceptance probability. Search snippets are discovery input, not final evidence.

## Architecture

```text
React / Vite browser client
  -> generated React Query client and Zod contracts
  -> same-origin /api reverse-proxy route
  -> Express 5 API with Clerk authentication
  -> PostgreSQL through Drizzle ORM
  -> database-backed research job queue
  -> embedded research / maintenance / notification worker
       -> imported internal catalog and authorized source adapters
       -> Tavily Search/Extract and optional OpenAI query planning
       -> SSRF-safe fetching, robots checks, conditional revalidation
       -> immutable documents, fact claims, evidence, and source events
       -> publication, eligibility, matching, plans, tasks, notifications
```

The API process starts the worker after it begins listening. There is no separate worker executable. Set `RESEARCH_WORKER_ENABLED=false` when a deployment runs the worker in another API process.

Publication is deliberately gated. A discovered source remains private until publisher trust, exact-host ownership where required, terms, relevance, cycle, and per-fact support satisfy the publication policy. An empty publisher allowlist publishes nothing to the shared catalog.

## Technology stack

- Node.js 24 and pnpm workspaces
- TypeScript 5.9
- React 19, Vite 7, Tailwind CSS 4
- TanStack Query, Wouter, Radix UI, Clerk React
- Express 5 and Clerk Express
- PostgreSQL 16 and Drizzle ORM / drizzle-kit
- Zod validation and Orval-generated API clients
- esbuild API bundling
- Tavily Search/Extract; optional OpenAI query planning
- Scoped JASA JSON/ZIP catalog import and synchronization

## Repository structure

```text
OpportunityAI/
├── artifacts/
│   ├── api-server/                 Express API, routes, research engine, worker, tests
│   │   ├── build.mjs
│   │   ├── scripts/                JASA import and database verification utilities
│   │   └── src/
│   │       ├── lib/                Auth, provenance, sources, queue, notifications
│   │       ├── middlewares/        Clerk proxy and middleware tests
│   │       └── routes/             HTTP API and integration tests
│   ├── opportunity-ai/             React application, localization, UI, public assets
│   └── mockup-sandbox/             Component mockup workspace and required generated input
├── lib/
│   ├── api-spec/openapi.yaml       API contract source of truth
│   ├── api-client-react/           Generated React Query client and custom fetch
│   ├── api-zod/                   Generated Zod schemas
│   └── db/
│       ├── migrations/             All 14 SQL migration files, 0001 through 0013
│       └── src/schema/             Current Drizzle schema
├── docs/                           Architecture, audits, and implementation reports
├── scripts/                        Workspace utilities
├── .github/workflows/ci.yml         Existing CI definition
├── .env.example                    Safe configuration template
├── package.json                    Root typecheck/build scripts
├── pnpm-workspace.yaml             Workspace catalog and security overrides
├── pnpm-lock.yaml                  Locked dependency graph
├── tsconfig.json                   TypeScript project references
└── tsconfig.base.json              Shared TypeScript configuration
```

Generated API sources and `artifacts/mockup-sandbox/src/.generated/mockup-components.ts` are included because standalone typechecking and builds require them. Compiled `dist`, `node_modules`, caches, local environment files, and database contents are not source inputs.

## Prerequisites

- Node.js 24.x
- pnpm 12.23.0, matching CI
- PostgreSQL 16 and `psql`
- A PostgreSQL role permitted to create a development database
- Clerk development instance and matching publishable/secret keys for authenticated use
- Optional Tavily API key for live external discovery/extraction
- Optional OpenAI API key for AI-assisted query planning
- A same-origin reverse proxy for local browser testing
- Linux x64 is recommended for production builds; the checked-in native dependency overrides target the Replit/Linux deployment environment

Corepack can provide the pinned pnpm version:

```bash
corepack enable
corepack prepare pnpm@12.23.0 --activate
pnpm --version
```

## Installation

From the repository root:

```bash
pnpm install --frozen-lockfile
```

The root `preinstall` script rejects non-pnpm package managers. Keep the checked-in `minimumReleaseAge: 1440` supply-chain protection in `pnpm-workspace.yaml`.

Generated clients are already present. Regenerate them only after changing the OpenAPI contract:

```bash
pnpm --filter @workspace/api-spec run codegen
```

Codegen rewrites `lib/api-client-react/src/generated` and `lib/api-zod/src/generated`, then typechecks shared libraries.

## Environment setup

`.env.example` contains names, safe defaults, and blank secret placeholders. It is not loaded automatically and must not be committed with real values.

### API environment

```bash
cp .env.example artifacts/api-server/.env.local
```

Fill `DATABASE_URL`, Clerk keys, and any optional integration keys in that gitignored file. Keep `CLERK_SECRET_KEY`, `TAVILY_API_KEY`, and `OPENAI_API_KEY` server-side. The API reads `process.env`; it does not load `.env.local` itself, so the development command below uses Node's environment-file option.

### Frontend environment

Create `artifacts/opportunity-ai/.env.local` with only browser-safe values:

```dotenv
VITE_CLERK_PUBLISHABLE_KEY=pk_test_replace_me
VITE_CLERK_PROXY_URL=
```

Vite loads `VITE_*` values automatically. `PORT` and `BASE_PATH` are read by the Vite configuration and are supplied explicitly in the commands below. Never put a Clerk secret, Tavily key, OpenAI key, or database URL in a `VITE_*` variable.

### Clerk

1. Create a development Clerk instance and enable the desired sign-in/sign-up providers.
2. Use the same development publishable key for `CLERK_PUBLISHABLE_KEY` and `VITE_CLERK_PUBLISHABLE_KEY`.
3. Keep `CLERK_SECRET_KEY` only in the API environment or platform secret store.
4. Add the local browser origin to the Clerk instance's allowed origins.
5. Leave `VITE_CLERK_PROXY_URL` empty for local development. The `/api/__clerk` proxy is production-only and requires `NODE_ENV=production` plus the server secret key.

Without Clerk keys, `/api/healthz` remains available, protected endpoints return 401, and the browser client cannot complete authentication.

## Database initialization and migrations

The current Drizzle schema is the fresh-install source of truth. The SQL files preserve the historical migration chain and additive hardening/backfill steps; this repository does not include a migration ledger or down-migration runner.

### Fresh development database

Use an empty database only. `push-force` can make destructive schema changes on an existing database.

```bash
createdb opportunityai
export DATABASE_URL='postgresql://replace_me@127.0.0.1:5432/opportunityai'
pnpm --filter @workspace/db run push-force
```

Replace `replace_me` and the connection details locally; do not put production credentials in shell history or committed files.

### Historical migrations

For a new database, use `push-force` above; do not replay the historical migrations afterward. The SQL files are additive changes for databases that already contain the baseline schema. To validate the chain, restore that baseline into a disposable database, then apply the files in lexical order and stop on the first error.

```bash
for migration in lib/db/migrations/*.sql; do
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done
```

The complete set is:

```text
0001_phase1_isolation.sql
0002_phase2_research_engine.sql
0003_phase2_6_provenance.sql
0003_phase2_6_provenance_backfill.sql
0004_phase2_7_runtime_hardening.sql
0005_phase2_7_role_constraint.sql
0006_phase2_7_backfill_correction.sql
0007_phase2_8_publication_revocation.sql
0008_ted_procurement_page_kind.sql
0009_source_maintenance_sync.sql
0010_student_workspace.sql
0011_notification_reliability.sql
0012_profile_funding_preference.sql
0013_source_http_validators.sql
```

For an existing database, take a backup, identify which migration steps are already represented by the schema, and apply only the missing steps after review. Do not rerun the entire chain against production by default.

## Development startup

### API and embedded worker

From `artifacts/api-server`:

```bash
NODE_OPTIONS='--env-file-if-exists=.env.local' pnpm run dev
```

This builds the API, starts it on `PORT`, and starts the research/maintenance/notification worker. In development the API binds to `127.0.0.1`. For an already-built production-style local process:

```bash
NODE_ENV=production PORT=8080 \
  NODE_OPTIONS='--env-file-if-exists=.env.local' pnpm run start
```

`NODE_ENV=production` makes the API listen on the platform's default interface; use it locally only when intentionally testing that behavior.

### Frontend

From `artifacts/opportunity-ai`:

```bash
PORT=5173 BASE_PATH=/ pnpm run dev
```

### Same-origin local routing

The generated client calls relative `/api` URLs, and the Vite configuration does not define an API proxy. A reverse proxy must send `/api/*` to port 8080 and all other paths to port 5173. For example, with Caddy installed:

```caddyfile
{
    auto_https off
}

:8088 {
    handle /api/* {
        reverse_proxy 127.0.0.1:8080
    }
    handle {
        reverse_proxy 127.0.0.1:5173
    }
}
```

Run `caddy run` with that configuration and open `http://127.0.0.1:8088`. `CORS_ORIGINS` is for separately hosted trusted browser origins; it does not replace same-origin `/api` routing.

## Build and test commands

Run from the repository root:

```bash
# Shared libraries, API, frontend, mockup workspace, and scripts
pnpm run typecheck

# Full typecheck plus all package builds; Vite requires PORT and BASE_PATH
PORT=5173 BASE_PATH=/ NODE_ENV=production pnpm run build

# Focused checks
pnpm --filter @workspace/api-server run build
pnpm --filter @workspace/api-server run typecheck
pnpm --filter @workspace/opportunity-ai run typecheck
pnpm --filter @workspace/opportunity-ai test
pnpm --filter @workspace/api-server run test:unit
```

Build outputs are written to package `dist` directories. The main frontend output is `artifacts/opportunity-ai/dist/public`; the API bundle is `artifacts/api-server/dist/index.mjs`.

### Database integration tests

These tests can reset disposable data. Never point them at a development database that contains work you need, and never at production.

```bash
export TEST_DATABASE_URL='postgresql://replace_me@127.0.0.1:5432/opportunityai_test'
export TEST_EXPECTED_DB_NAME=opportunityai_test
export ALLOW_TEST_DB_RESET=1
export REQUIRE_DB_TESTS=1

DATABASE_URL="$TEST_DATABASE_URL" pnpm --filter @workspace/db run push-force
for migration in lib/db/migrations/*.sql; do
  psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done

pnpm --filter @workspace/api-server run test:db
```

The test guard refuses missing or ambiguous database identity settings. Without an approved `TEST_DATABASE_URL`, integration tests skip rather than touching the main database.

## Integrations

### Tavily

Set `TAVILY_API_KEY` only in the API environment. The research flow searches the imported/internal catalog first and uses bounded Tavily Search/Extract for authorized external research. Request, query, retry, cache, and estimated-credit limits are configurable in `.env.example`.

Without a Tavily key, imported catalog browsing still works, while live external discovery is reported as unavailable. No opportunities are fabricated to fill the gap. Tavily usage shown in operator metrics is an estimate based on persisted request records, not provider billing.

### OpenAI

`OPENAI_API_KEY` and `OPENAI_MODEL` are optional. When the key is absent, query planning falls back to a bounded deterministic plan and the UI/API reports that AI planning is unavailable.

### JASA

JASA ingestion and public display are separate operator decisions and are both `false` in the safe template. To import an authorized complete export:

```bash
JASA_INGESTION_APPROVED=true \
JASA_ARCHIVE_PATH=/secure/path/jasa-complete-export.zip \
pnpm --filter @workspace/api-server run jasa:import
```

Set `JASA_DISPLAY_APPROVED=true` only when display is authorized. Recurring synchronization additionally requires `JASA_SYNC_ENABLED=true`, a complete archive path, and the embedded worker. Never use a partial archive for synchronization because absence is treated as a removal signal. No JASA data or archive is bundled in this source package.

### Publisher trust and operator metrics

- `APPROVED_PUBLISHER_DOMAINS` contains exact hostnames, optionally bound to one organizer as `host=Organizer`.
- `APPROVED_PUBLISHER_ALIASES` and `APPROVED_PAGE_OWNERSHIP_CONFIRMATIONS` are narrowly scoped JSON arrays. They cannot approve a host by themselves, and malformed JSON approves nothing.
- No publisher approvals are bundled in `.env.example`. Configure only explicitly authorized exact hosts and preserve existing source restrictions; test fixtures are not publication permission.
- `OPERATOR_USER_IDS` is a comma-separated list of exact Clerk user IDs for `GET /api/admin/metrics`. Empty configuration fails closed.

In-app notifications are processed by the embedded worker. External email delivery has no environment-only provider setup and requires explicit provider integration in code.

## Deployment prerequisites

No deployment is performed by this repository or package. Before deploying:

1. Provision PostgreSQL 16 and apply the reviewed schema/migration steps to a backed-up target.
2. Store `DATABASE_URL`, Clerk keys, and optional provider keys in the platform secret manager.
3. Build on Linux x64 with Node 24, pnpm, `PORT`, `BASE_PATH`, and `NODE_ENV=production`.
4. Serve the frontend build and route same-origin `/api/*` traffic to the API over HTTPS.
5. Configure `TRUST_PROXY` only for the actual trusted proxy hop count; forwarded Clerk headers are otherwise ignored.
6. Configure the production Clerk instance, allowed origins, and optional `VITE_CLERK_PROXY_URL` for the production Frontend API proxy.
7. Start at least one API process with the worker enabled, or run a separately scaled API process with `RESEARCH_WORKER_ENABLED=false` alongside worker-enabled processes.
8. Configure source approvals, terms compliance, rate limits, log retention, backups, and monitoring before enabling live research or public catalog publication.
9. Verify `/api/healthz`, authenticated routes, background job processing, notification processing, and failure/retry behavior in the target environment.

The existing `.github/workflows/ci.yml` currently creates the baseline and lists migrations only through `0007`, while this source tree contains migrations through `0013`. Use the complete migration list above for fresh setup and update CI separately before relying on it to validate the later migrations.

## Documentation

Start with `docs/RESEARCH_ENGINE_ARCHITECTURE.md`, `docs/SOURCE_ARCHITECTURE.md`, and `docs/PHASE_2_4_ARCHITECTURE.md`. The remaining files under `docs/` contain phased implementation reports, privacy/security audits, source research, and readiness findings.
