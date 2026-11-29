# OpportunityAI — Phase 0 Project Audit

Date: 2026-10-30
Scope: current repository state, actual architecture, dependencies, configuration, baseline verification.
Statuses: **PASS**, **FAIL**, **BLOCKED**, **NOT RUN** — as defined in the project brief.

This audit is based on reading the real files and running the real commands listed below. Statements that could not be verified are marked BLOCKED or NOT RUN. No secret values are reproduced.

> Phase 1 changes and their verification are recorded separately in `docs/PHASE_0_1_REPORT.md`. This file remains the Phase 0 baseline snapshot.

---

## 1. Executive summary

OpportunityAI is a pnpm/TypeScript monorepo with:

- an Express 5 API (`artifacts/api-server`),
- a Vite 7 + React 19 single-page app (`artifacts/opportunity-ai`),
- a PostgreSQL/Drizzle data layer (`lib/db`),
- an OpenAPI 3.1 contract (`lib/api-spec`) that generates Zod validators (`lib/api-zod`) and React Query hooks (`lib/api-client-react`),
- Clerk authentication (frontend proxy + `@clerk/express` middleware),
- a bounded Tavily-based research pipeline with SSRF-safe page retrieval.

The code builds and its 21 unit tests pass. The critical findings are architectural, not compilation failures:

1. **The opportunity catalog is global, with no provenance or ownership boundary.** Every signed-in user sees every opportunity and all of its sources/evidence, including records produced by another user's research run.
2. **A research run's result set exists only as JSON inside `agent_events.metadata`.** There is no relational link between runs and opportunities; results can be reconstructed only while those events exist, and shared catalog records cannot express "discovered by run X from source Y".
3. **A URL is the unit of identity.** `opportunity_sources.url` is globally unique, so the same URL can never belong to two opportunities, and source records cannot carry discovery-vs-official roles.
4. **Evidence is a single hardcoded record.** Research writes one `description` evidence row per source with fixed confidence `0.700` and a non-standard status `partially_verified`; no per-fact evidence, no official-source detection.
5. **Several correctness and hardening gaps:** health check sits behind Clerk middleware and returns an HTML stack trace when `CLERK_SECRET_KEY` is missing; CORS reflects any origin with credentials; no error middleware, security headers, rate limiting, or pagination; `savedOnly` is applied after `LIMIT`; dashboard task counts cover only the first plan; the frozen-lockfile install fails.

Phase 0 is complete. Phase 1 will address the high-severity issues without changing the public API contract or weakening SSRF protection.

---

## 2. Repository and Git state

| Item | Value |
|---|---|
| Branch | `main` |
| HEAD | `d31edcb000c1e5dfeb7675097c0ea6be632669ba` — "Implement research source domain logic and add tests" (2026-10-30 10:14:41 +0000) |
| Other local branch | `replit-agent` |
| Backup ref | `gitsafe-backup/main` at the same commit as `main` |
| Remote | `gitsafe-backup` → `git://gitsafe:5418/backup.git` (internal backup remote, not a public origin) |
| Tracked files | 231 |
| Untracked files | 4 prior-session notes under `attached_assets/` |
| Stash | empty |
| Working tree | clean except the 4 untracked files |
| Local backup created for this work | `/tmp/opportunityai-baseline.bundle` (all refs, 250 KB) |
| Lockfile checksum before/after dependency install | `6b451dbf…3235b` — unchanged |

No `.github/` directory, no CI configuration, no `docs/` before this audit, no `migrations/` directory.

The 4 untracked `attached_assets/*.txt` files are transcripts from earlier sessions. They were not modified or removed.

---

## 3. Actual architecture

### 3.1 Request path

```
Browser (React 19 SPA, Clerk session cookie)
  └─ Vite dev/build → static bundle
       └─ /api/* → Express 5 (artifacts/api-server)
            ├─ /api/__clerk/*  → Clerk Frontend API proxy (production only)
            ├─ /api/healthz
            ├─ /api/auth/user
            ├─ /api/profile
            ├─ /api/dashboard
            ├─ /api/opportunities, /api/opportunities/:id, .../match, .../save, .../plans
            ├─ /api/saved
            ├─ /api/research-runs, /api/research-runs/:id, .../events
            └─ /api/plans, /api/plans/:id, /api/plans/:id/tasks/:taskId
```

Middleware order in [app.ts](../artifacts/api-server/src/app.ts):

1. `pino-http` request logging
2. Clerk proxy at `/api/__clerk` (production only)
3. `cors({ credentials: true, origin: true })`
4. `express.json()` and `express.urlencoded()`
5. `clerkMiddleware(...)`
6. `/api` router

There is no terminal error-handling middleware.

### 3.2 Module map and state

| Module | Purpose | State / notes |
|---|---|---|
| `artifacts/api-server/src/app.ts` | Express composition | Works; CORS reflects any origin; health behind Clerk; no error handler/helmet/rate limits |
| `.../routes/health.ts` | `GET /healthz` | Returns only `{status:"ok"}`; no DB probe; unreachable health semantics when Clerk secret is missing (500) |
| `.../routes/auth.ts` | `GET /auth/user` | Returns only auth state; `name/email/avatarUrl` are always `null` |
| `.../routes/opportunity-ai.ts` | All product endpoints | Contracts match OpenAPI; global catalog; dashboard bugs; N+1 |
| `.../lib/auth.ts` | Clerk ID extraction, local user upsert | Correctly uses `getAuth`; `ensureUser` not called on save/plan/match; FK errors become 500 |
| `.../lib/domain.ts` | Match, views, listing, plans | Global list; `savedOnly` after limit; 3+ queries per item; plans N+1 |
| `.../lib/research.ts` | Research orchestration | Synchronous; 4 Tavily queries; page cap 8; hardcoded empty fact fields; event-metadata persistence |
| `.../lib/research-source.ts` | Tavily client, SSRF-safe fetch, HTML extraction, classification | Strong SSRF controls; regex-based extraction; no structured fact extraction |
| `.../lib/research-persistence.ts` | Transaction wrapper | Converts every DB error to a generic `SourcePersistenceError` |
| `.../lib/research-run-results.ts` | Run → opportunity IDs from events | Works only while `persist_source` events exist |
| `.../middlewares/clerkProxyMiddleware.ts` | Clerk FAPI proxy | Requires production + secret; builds proxy URL from `X-Forwarded-*` without Express `trust proxy` policy |
| `lib/db/src/schema/opportunity-ai.ts` | 13 tables | FKs/cascades present; no CHECK constraints; global unique source URL; no run↔opportunity table |
| `lib/api-spec/openapi.yaml` | API contract | 16 paths; consistent with handlers |
| `lib/api-zod` | Generated Zod validators | Generated from OpenAPI; used by every route |
| `lib/api-client-react` | Generated React Query hooks + `customFetch` | Used by SPA |
| `artifacts/opportunity-ai` | SPA pages | Dead filters, Settings infinite spinner when profile missing, hardcoded detail label |
| `artifacts/mockup-sandbox` | Design sandbox | Not part of the product; included in typecheck |
| `scripts` | Post-merge/deploy helper | Runs `pnpm install --frozen-lockfile` (currently fails) then `drizzle-kit push` |
| `attached_assets` | Prior session transcripts | Untracked; not product code |

### 3.3 Data model (13 tables)

`users`, `user_profiles`, `agent_runs`, `agent_events`, `opportunities`, `opportunity_sources`, `evidence_records`, `opportunity_requirements`, `opportunity_eligibility`, `saved_opportunities`, `match_results`, `application_plans`, `application_tasks`.

Ownership is explicit for `user_profiles`, `agent_runs`, `saved_opportunities`, `match_results`, `application_plans` (via `user_id`), and for `application_tasks` indirectly via `plan_id`. It is **absent** for `opportunities`, `opportunity_sources`, `evidence_records`, `opportunity_requirements`, `opportunity_eligibility`. There is no `research_run_opportunities` table and no `discovery_source`/`official_source` role.

### 3.4 Research pipeline reality

- LLM query planning: optional `OPENAI_API_KEY`; 2–4 queries; deterministic single query otherwise.
- Search: Tavily `/search`, `max_results: 5`, up to 4 queries, deduplicated, capped at `MAX_RESULTS = 5`.
- Retrieval: up to 5 + 3 directory-discovered links = 8 pages; DNS-pinned lookup; redirect revalidation; 8 s timeout; 1 MB limit; 3 redirects; HTTP/HTTPS only; no credentials; ports 80/443 only; private/loopback/link-local/mapped IPv6 blocked.
- Classification: `directory`, `secondary_source`, `program_candidate`, `search_result` — deliberately never "official".
- Persistence per page: one opportunity (title/slug/type/description/organizer=domain/officialUrl), one source, one `description` evidence row, one `eligibility` row with status `unknown`.
- Facts intentionally left empty: countries, fields, languages, age range, deadline, cost, free flag; eligibility `unknown`; availability `unverified`.
- Run status: `planning → searching → extracting → completed|partial|failed`.
- Everything runs inside the `POST /research-runs` request. Worst-case wall time is several tens of seconds.

---

## 4. Dependencies

Package manager: pnpm 9.15.9 via `npx pnpm@9` (pnpm is not installed globally). Node 24.21.0, npm 11.19.0.

Workspace: `artifacts/*`, `lib/*`, `lib/integrations/*`, `scripts`; shared `catalog`; `minimumReleaseAge: 1440`; `autoInstallPeers: false`; ~60 `overrides` that exclude non-Linux esbuild/lightningcss/oxide binaries.

### Verification

| Check | Status | Evidence |
|---|---|---|
| `pnpm install --frozen-lockfile` | **FAIL** | `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`: current `overrides` do not match the lockfile |
| `pnpm install --lockfile=false` | **PASS** | 480 packages, 20.9 s; lockfile checksum unchanged |
| Peer dependency health | Warning | `esbuild-plugin-pino` wants esbuild `>=0.25.0 <=0.25.8`, found `0.28.2`; `@clerk/react` 6.18.3 and `@clerk/shared` want React `~19.1.4`/`~19.0.3`, workspace pins `19.1.0` |

Root cause of the frozen-install failure: `pnpm-lock.yaml` was generated before the current `overrides` block (lockfile mtime 2026-09-22; workspace overrides were added later). The lockfile cannot be validated against the current workspace settings.

Minimal fix (not applied yet; requires approval because it rewrites a tracked file): regenerate the lockfile with the current overrides, verify the dependency diff is limited to overrides metadata and resolution of the affected esbuild/lightningcss/oxide entries, then run `pnpm install --frozen-lockfile` in a clean copy. Deleting the lockfile or bulk-upgrading packages is not acceptable.

---

## 5. Environment and secrets

Variables actually read by code:

| Variable | Consumer | Required | Notes |
|---|---|---|---|
| `PORT` | API `index.ts`, Vite config | Yes | Startup fails without it |
| `DATABASE_URL` | `lib/db`, drizzle config | Yes | Throws at import if absent |
| `CLERK_PUBLISHABLE_KEY` | API `app.ts` | Yes in production auth flow | Missing secret breaks `/healthz` today |
| `CLERK_SECRET_KEY` | Clerk middleware, proxy | Yes | Missing → 500 HTML stack |
| `VITE_CLERK_PUBLISHABLE_KEY` | SPA | Yes | App throws if absent |
| `VITE_CLERK_PROXY_URL` | SPA | Production proxy | Optional |
| `TAVILY_API_KEY` | research | Yes for research | **Missing from `.env.example`** |
| `OPENAI_API_KEY` | query planning | Optional | Research continues without it |
| `OPENAI_MODEL` | query planning | Optional | Default `gpt-5-mini` |
| `BASE_PATH` | Vite config | Yes for web build | Must be `/` or a path |
| `NODE_ENV`, `LOG_LEVEL`, `REPL_ID` | logging/dev tooling | Optional | |

`.env.example` lists `SEARCH_PROVIDER_URL`, which **no code reads**. README documents `SEARCH_PROVIDER_URL` and a DuckDuckGo fallback that **do not exist**. `.env.example` omits `TAVILY_API_KEY`, which the research pipeline requires. `.gitignore` ignores `node_modules`, `dist`, `.env` is not explicitly listed (the example file is tracked; a real `.env` would currently not be ignored by an explicit rule). No secret values are stored in tracked files.

---

## 6. Baseline verification results

All commands were run in the project root with the lockfile-preserving install.

| Check | Command | Result | Status |
|---|---|---|---|
| Install (frozen) | `pnpm install --frozen-lockfile` | `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH` | **FAIL** |
| Install (no lockfile read/write) | `pnpm install --lockfile=false` | 480 packages, 20.9 s | **PASS** |
| Typecheck | `pnpm typecheck` | 4/4 projects done | **PASS** |
| Unit tests | `pnpm --filter @workspace/api-server test` | 21/21 pass, 155 ms | **PASS** |
| API build | `pnpm --filter @workspace/api-server run build` | `dist/index.mjs` 2.8 MB | **PASS** |
| Web build | `PORT=22650 BASE_PATH=/ pnpm --filter @workspace/opportunity-ai run build` | JS 508.22 kB (gzip 151.32), CSS 110.18 kB; chunk-size warning | **PASS** |
| Health with dummy Clerk keys | `GET /api/healthz` | `200 {"status":"ok"}` | **PASS** |
| Unauthenticated data endpoint | `GET /api/opportunities` | `401 {"error":"Authentication required"}` | **PASS** |
| Health without `CLERK_SECRET_KEY` | `GET /api/healthz` | `500` HTML with internal stack text | **FAIL** |
| Database-backed behavior | — | No PostgreSQL available | **BLOCKED** |
| Real Clerk sign-in | — | No live Clerk instance | **BLOCKED** |
| Real Tavily research run | — | `TAVILY_API_KEY` absent locally | **BLOCKED** |
| Integration/API/E2E tests | — | No test DB, no Playwright | **BLOCKED / NOT RUN** |
| DB schema push/migration check | — | No database | **NOT RUN** |

Test inventory: `research-source.test.mjs`, `research-persistence.test.mjs`, `research-run-results.test.mjs` — 21 tests total. There are no route-level, database, or browser tests.

---

## 7. Confirmed problems (evidence-based)

### High severity

1. **Cross-user exposure of research outputs.** `GET /opportunities` and `/dashboard` list the global `opportunities` table ([domain.ts:219](../artifacts/api-server/src/lib/domain.ts#L219)); `GET /opportunities/:id` returns rows with no ownership check ([opportunity-ai.ts:191](../artifacts/api-server/src/routes/opportunity-ai.ts#L191)). Sources and evidence produced by another user's run are therefore readable by any signed-in user.
2. **No durable run↔result relationship.** Results are reconstructed from `agent_events.metadata.opportunityId` ([research-run-results.ts:7](../artifacts/api-server/src/lib/research-run-results.ts#L7)); no FK, no run linkage table, no discovery-source association. Deleting/pruning events destroys run results.
3. **Global URL uniqueness prevents correct provenance.** `opportunity_sources.url` is globally unique ([schema:129](../lib/db/src/schema/opportunity-ai.ts#L129)); a URL cannot be linked to two opportunities, and sources cannot distinguish discovery vs official roles.
4. **Fragile deduplication.** Records merge on exact slug (`normalized title|organizer`) or title equality within the same organizer domain ([research.ts:316](../artifacts/api-server/src/lib/research.ts#L316)); different programs with the same title from the same domain collapse; the same program on a different hostname duplicates.
5. **Health depends on Clerk and leaks internals.** `/healthz` is mounted after `clerkMiddleware`; without `CLERK_SECRET_KEY` the response is a 500 HTML stack trace.
6. **No error middleware.** Async route failures (FK violation on save/plan, DB outage) fall through to Express's default HTML 500 response, leaking stack traces outside production defaults.

### Medium severity

7. **CORS reflects any origin with credentials** ([app.ts:36](../artifacts/api-server/src/app.ts#L36)).
8. **No security headers, rate limiting, or explicit body-size limit.** `express.json()` uses the 100 kB default; research requests are expensive and unbounded per user.
9. **`savedOnly` truncation.** `listOpportunityViews` applies `LIMIT` before filtering saved rows ([domain.ts:225](../artifacts/api-server/src/lib/domain.ts#L225)); saved list can return fewer/zero items even when saves exist.
10. **No pagination**; `total` is `items.length`, not the real count; sorting only by `updatedAt` (ties unstable).
11. **N+1 queries.** Each opportunity view runs profile + saved + persisted match queries; plans run one `getPlan` per plan.
12. **Dashboard inaccuracies.** `taskCount`/`completedTaskCount` only cover `plans[0]` ([opportunity-ai.ts:123](../artifacts/api-server/src/routes/opportunity-ai.ts#L123)); `upcomingCount` is computed from an 8-item global slice; `recommended` is the latest global opportunities, not profile-based.
13. **Save does not validate opportunity existence**; a bad ID becomes a foreign-key 500.
14. **`ensureUser` is not called for save, match, or plan creation**, so a valid Clerk session without a local `users` row produces FK failures.
15. **Clerk proxy trusts `X-Forwarded-*`** to construct `Clerk-Proxy-Url` without a configured `trust proxy` policy ([clerkProxyMiddleware.ts:75](../artifacts/api-server/src/middlewares/clerkProxyMiddleware.ts#L75)); host-header influence should be bounded.
16. **DB constraints are weak.** Status/timestamp columns are free text; `confidence numeric(4,3)` permits values > 1; no unique evidence key; no CHECKs.
17. **No migrations.** `drizzle-kit push` is the only schema mechanism and `scripts/post-merge.sh` invokes it after a currently failing frozen install.

### Low severity / product

18. Dead Discover filters: `type=program` is not a real type; `status=open|verified` can never match because all ingested records are `unverified`/`unknown`.
19. Settings page shows an infinite loading state when the profile returns 404.
20. Detail page hardcodes "Search result" as the source label; Agent copy promises type/country controls that do not exist.
21. `GET /auth/user` never returns local name/email.
22. README documents non-existent search provider behavior; `.env.example` misses Tavily; `replit.md` is an unpopulated template; `index.html` meta description mentions Replit.
23. No CI, lint, or E2E configuration.
24. No Vite dev proxy to the API; local web development requires separate origin/CORS handling.

---

## 8. Technical risks

| Risk | Impact | Likelihood |
|---|---|---|
| Global catalog + evidence exposure | Privacy breach across users | High (current code) |
| Event-metadata linkage | Lost run history; non-auditable results | High |
| URL-as-identity + weak dedupe | Wrong merges, corrupted provenance | High as sources grow |
| Missing official-source distinction | "Verified" claims without basis | High for product trust |
| Synchronous research | Request timeouts, duplicate runs | Medium |
| Frozen install failure | Deploy/CI breakage | Certain |
| No rate limiting on research | Provider cost/abuse | Medium |
| No migrations | Undisciplined schema drift | High |
| Regex HTML extraction | Wrong deadlines/eligibility if used for facts | Medium (currently not used for facts, which is safe but limits value) |

---

## 9. Verification limits

- No PostgreSQL instance, so table constraints, cascades, transaction behavior, and query plans were not exercised. All DB-dependent claims come from schema and code reading.
- No live Clerk instance; auth was exercised only with placeholder keys (401 path). Missing-secret failure was reproduced.
- No Tavily/OpenAI keys in this environment; no live research run was performed. Prior-session transcripts in `attached_assets/` describe one successful run but are not treated as current evidence.
- No browser automation was available, so UI behavior was reviewed by code reading, not interaction.
- JASA.dev access terms are not established by this audit; see Phase 1B research document.

---

## 10. Recommendations

1. **Decide the catalog model explicitly**: either a genuinely public catalog with an explicit publication workflow, or run-scoped results linked through `research_run_opportunities`. Do not expose one user's research artifacts through a global list by accident.
2. Add a relational run↔opportunity table with discovery metadata (source id, discovery URL, timestamps, run id), keeping global opportunities as canonical records only when publication is intended.
3. Separate discovery source from official source in the source model; never label a search result as official.
4. Replace URL uniqueness with `(opportunity_id, url)` plus a normalized canonical URL for lookup; add dedupe confidence and `possible_duplicate` status.
5. Harden the HTTP layer: error middleware, health before Clerk with a DB probe, bounded CORS allowlist, security headers, rate limits, body limits.
6. Fix the lockfile with a controlled regeneration and add a CI check that `--frozen-lockfile` passes.
7. Add integration tests with a disposable PostgreSQL (A–F in the Phase 1 brief) and API-level authorization tests.
8. Correct dashboard aggregates and pagination before adding new features.
9. Update documentation to match implementation; remove `SEARCH_PROVIDER_URL` claims; document `TAVILY_API_KEY`.

Phase 1 applies items 5, 8 (partially) and the data-model foundation for items 1–4, without implementing the JASA adapter or full research engine.
