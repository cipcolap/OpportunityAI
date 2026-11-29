# OpportunityAI Research Engine Architecture (Phase 2)

This document describes the background, multi-source research engine added in Phase 2. It extends the existing Express/PostgreSQL/Drizzle backend; it does not replace it and does not introduce a second research stack.

Phase 2 stops before AI fact extraction. Candidates are discovery records, not verified opportunities. No deadline, eligibility, cost, or `verified` status is invented anywhere in this pipeline.

## 1. Pipeline overview

```
User request
  -> POST /api/research-runs            (validate, create run + plan job, return immediately)
  -> research_jobs (PostgreSQL queue)   (plan job)
  -> worker claim (FOR UPDATE SKIP LOCKED)
  -> plan job: profile + query planning (LLM if configured, deterministic fallback)
  -> source jobs enqueued per allowed source
  -> worker claims each source job independently
  -> source registry + adapter        (Tavily / JASA / official page)
  -> search / fetch
  -> candidate discovery              (research_candidates, status=discovered)
  -> normalization                    (whitespace, canonical URL, domain, conservative type)
  -> deduplication                    (4-level classification, auto-merge only for exact identity)
  -> persistence                      (opportunity + source + evidence + run link)
  -> counters + events                (research_runs columns, agent_events)
  -> final status                     (completed / partial / failed / cancelled)
  -> API + dashboard reads the stored result
```

The HTTP request never performs the research itself. It writes a run and a plan job, then returns a queued run view.

## 2. Module map

| Area | File |
| --- | --- |
| Run lifecycle, ownership, counters, finalization | `artifacts/api-server/src/lib/research-engine/lifecycle.ts` |
| Job queue (enqueue, claim, retry, cancel, crash recovery, owner-scoped transitions, heartbeat) | `artifacts/api-server/src/lib/research-engine/queue.ts` |
| Worker loop, concurrency, heartbeat wiring, graceful shutdown | `artifacts/api-server/src/lib/research-engine/worker.ts` |
| Plan and source job execution | `artifacts/api-server/src/lib/research-engine/job-runner.ts` |
| Retry/state policy and limits | `artifacts/api-server/src/lib/research-engine/policy.ts` |
| Query planning (LLM + deterministic fallback) | `artifacts/api-server/src/lib/research-engine/plan.ts` |
| Multi-adapter search isolation | `artifacts/api-server/src/lib/research-engine/search.ts` |
| Candidate persistence | `artifacts/api-server/src/lib/research-engine/persist.ts` |
| Run view/history formatting | `artifacts/api-server/src/lib/research-engine/run-view.ts` |
| Event log | `artifacts/api-server/src/lib/research-engine/events.ts` |
| Source health | `artifacts/api-server/src/lib/research-engine/health.ts` |
| Lease-write guards (`assertRunWritable`) | `artifacts/api-server/src/lib/research-engine/guards.ts` |
| Lease heartbeat loop and abort helper | `artifacts/api-server/src/lib/research-engine/heartbeat.ts` |
| Typed engine errors | `artifacts/api-server/src/lib/research-engine/errors.ts` |
| Adapter contract | `artifacts/api-server/src/lib/sources/types.ts` |
| Source registry/factory | `artifacts/api-server/src/lib/sources/registry.ts` |
| Tavily adapter | `artifacts/api-server/src/lib/sources/tavily.ts` |
| JASA adapter (disabled) | `artifacts/api-server/src/lib/sources/jasa.ts` |
| Official page adapter | `artifacts/api-server/src/lib/sources/official-page.ts` |
| Candidate normalization | `artifacts/api-server/src/lib/sources/candidate.ts` |
| Dedupe | `artifacts/api-server/src/lib/dedupe.ts` |
| Schema | `lib/db/src/schema/opportunity-ai.ts` |
| Migration (prepared, not applied) | `lib/db/migrations/0002_phase2_research_engine.sql` |

## 3. Run state machine

```
queued -> running -> completed
                  -> partial
                  -> failed
queued -> cancelled
running -> cancelled
```

Rules enforced in code:

- `markRunRunning` only moves `queued -> running`.
- `finalizeRunIfIdle` only finalizes when no source job is `queued` or `processing`.
- The final update is conditional on `status IN ('queued','running')`, so two workers cannot finalize the same run twice or overwrite a cancellation.
- `cancelResearchRun` is idempotent for terminal runs and only transitions active runs.
- Cancelling a run also cancels its queued and processing jobs and clears their locks.
- A terminal run is not writable: persistence and candidate inserts run inside a transaction that locks `agent_runs` and rejects with `RunNotWritableError` once the status is terminal. Results committed before cancellation are kept.
- Terminal statuses are never reopened.

Final status decision (`decideRunStatus`):

| Condition | Status |
| --- | --- |
| A source job is still active | not finalized yet |
| No source jobs were created | `failed` |
| No opportunity was persisted | `failed` |
| At least one source job failed or a candidate failed, but something was persisted | `partial` |
| Everything succeeded and at least one opportunity was persisted | `completed` |

## 4. Persistent job queue

Table: `research_jobs`.

Fields: `id`, `run_id`, `kind` (`plan` | `source`), `source_key`, `status` (`queued` | `processing` | `completed` | `failed` | `cancelled`), `attempts`, `max_attempts`, `available_at`, `locked_at`, `locked_by`, `started_at`, `finished_at`, `last_error`, `created_at`, `updated_at`.

Guarantees:

- A job is inserted with `ON CONFLICT DO NOTHING` on `(run_id, kind, source_key)`, so re-planning cannot duplicate source work.
- Claiming uses one atomic statement with `FOR UPDATE SKIP LOCKED` and increments `attempts` at claim time.
- Claiming is limited to runs in `queued` or `running`, so cancelled or finalized runs never start new work.
- Every terminal transition is conditional on the current status (`processing`) and on `locked_by = workerId`, and requires the run to still be `queued`/`running` (except cancellation, which must work on a terminal run). A stale worker that lost its lease cannot complete, fail, retry, or release the job.
- `heartbeatJob(jobId, workerId)` refreshes `locked_at` only for the owning worker and only while the run is active; this keeps long jobs from being reaped.
- Cancellation cancels both `queued` and `processing` jobs and clears `locked_at`/`locked_by`, so a cancelled run has no active lease.
- `available_at` enforces backoff without holding a worker.

## 5. Worker lifecycle

`startResearchWorker()` is called after the HTTP server starts listening. It is disabled with `RESEARCH_WORKER_ENABLED=false`.

- Poll interval: 2 seconds.
- Concurrency: `RESEARCH_WORKER_CONCURRENCY` (default 2, hard cap 16).
- Each tick reaps stale locks every fifth tick, then claims up to the concurrency limit.
- Each claimed job starts a lease heartbeat and an `AbortController` before executing.
- `stopResearchWorker(timeoutMs)` stops polling, aborts in-flight jobs with `WorkerShutdownError`, and releases their leases back to `queued` after the bounded wait.
- `SIGTERM`/`SIGINT`: close HTTP server, stop worker, close the PostgreSQL pool, force exit after 15 seconds if anything hangs.
- Aborted jobs stop before their next write; if the process dies without releasing a lease, the stale-lock reaper recovers the job.

## 6. Retry and failure recovery

Retry policy (`policy.ts`):

| Failure | Retryable |
| --- | --- |
| Timeout, connection/network error | yes |
| HTTP 429 | yes |
| HTTP 502 / 503 / 504 / provider unavailable | yes |
| HTTP 400 / invalid configuration / validation | no |
| HTTP 401 / 403 / forbidden or blocked domain | no |
| Invalid URL, SSRF policy rejection, unsupported content | no |
| JASA terms restriction | no |
| Unparseable provider response | no |

- Backoff is exponential with jitter: `min(max, base * 2^(attempt-1))`, multiplied by 0.5–1.0 jitter, base 1 s, cap 30 s.
- A safe `Retry-After` value raises the delay, but never above the cap.
- Retries stop at `max_attempts` (default 3). Non-retryable failures stop immediately.
- Retrying never calls a provider more aggressively than the base schedule.
- Page fetches inside a source job have a smaller internal budget (2 attempts) and are bounded by the run deadline.

Crash recovery (`reapStaleJobs`):

- Jobs in `processing` whose `locked_at` is older than `RESEARCH_JOB_LOCK_TIMEOUT_MS` (default 120 s) are:
  - `cancelled` if their run is cancelled,
  - `failed` if attempts are exhausted,
  - otherwise returned to `queued` with `available_at = now()`.
- Queued jobs of cancelled runs are cancelled.
- Affected runs are then re-evaluated and finalized if idle.

Idempotency:

- Candidate rows are unique per `(run_id, canonical_url)`; repeated discovery updates the same row.
- Source rows are unique per `(opportunity_id, url)`; evidence is unique per opportunity + source URL + field.
- Run links use `ON CONFLICT DO NOTHING` and re-select the existing row.
- Re-running a source job after a crash re-uses already persisted candidates and does not create duplicate opportunities.

## 7. Source registry and adapter contract

Definitions are static and explicit; no source is invented from user input.

`SourceDefinition`: `key`, `name`, `sourceType`, `baseUrl`, `adapterKey`, `enabled`, `capabilities`, `rateLimit`, `timeoutMs`, `termsStatus`.

Capabilities: `search`, `fetch`, `rss`, `atom`, `api`, `structured_data`, `pagination`. There is deliberately no `official_verification` capability: Phase 2 does not verify official status, and the contract must not advertise what the engine does not do.

Adapter interface (`sources/types.ts`):

```ts
validateConfig(): { ok: boolean; reason?: string }
getCapabilities(): Partial<Record<SourceCapability, boolean>>
getHealth(): SourceHealth
search(input): Promise<SourceCandidate[]>
fetch?(url): Promise<SourcePageView>
normalize(raw): SourceCandidate[]
```

Rules:

- Capabilities are checked before an operation (only `search` adapters are turned into source jobs; the official page adapter never searches).
- Every adapter returns normalized candidates or a typed `SourceAdapterError`.
- `searchSources` runs adapters independently with `Promise.all` and per-adapter `try/catch`; one failure becomes an error outcome, never a rejected batch.
- Adapter errors carry a stable code, retryability, optional HTTP status, and optional `Retry-After`.
- Missing fields or invalid URLs are dropped, not guessed.

Current adapters:

| Key | Type | Enabled | Terms | Capabilities |
| --- | --- | --- | --- | --- |
| `tavily` | search provider | yes (if configured) | allowed | search |
| `jasa` | catalog | no | restricted | none |
| `official_web` | official website | yes (fetch only) | allowed | fetch (no official-status verification; persisted rows keep `sourceRole=discovery`) |

Future adapters (architecture only, not implemented): RSS/Atom feeds, university and organizer pages, allowed Telegram channels, official APIs, catalogs. They must implement the same interface and be registered explicitly.

### Tavily

- Reuses the existing `searchTavily` client and SSRF-safe URL canonicalization.
- Validates `TAVILY_API_KEY` before any network call.
- Up to 4 planned queries per job, result count capped (`MAX_RESULTS`, currently 5).
- Deduplicates canonical URLs across queries.
- Preserves the original result URL for provenance.
- Error mapping: 429 -> rate limited, 5xx -> provider unavailable, 401/403 -> terminal auth errors, other HTTP -> validation, timeout -> retryable, invalid payload -> parse error.
- A Tavily failure only fails its own source job.

### JASA

- Terms 8.2 restrict automated collection, so the adapter is disabled by default and always `termsStatus: restricted`.
- `search()` always rejects with `terms_restricted`; no network request is made.
- `normalizeJasaFixtures()` accepts a documented synthetic listing shape for tests and a future official feed. Fixtures are marked `fixture: true` and are never presented as real JASA data.
- `JASA_INGESTION_APPROVED=true` alone does not enable the source; the definition is disabled and the registry requires both enablement and approval.

### Official Website

- Wraps the existing SSRF-protected `fetchReadablePage` (DNS resolution/pinning, private/local address rejection, redirect revalidation, size and timeout limits, content-type checks, readable-text threshold).
- Does not accept unchecked user URLs as a search source; URLs come from discovery results or directory links.
- Error mapping distinguishes rate limits, provider outages, auth failures, blocked pages, SSRF policy rejection, invalid URLs, timeouts, and unsupported content.
- Directory pages can queue a small number of same-host/application links (max 3), still subject to the same fetch and dedupe rules.

## 8. Candidate discovery vs verified opportunity

Candidate fields (`research_candidates`): `run_id`, `source_key`, `title`, `snippet`, `discovery_url`, `canonical_url`, `domain`, `status`, `dedupe_decision`, `opportunity_id`, `raw_metadata`, `discovered_at`.

Statuses used by the pipeline: `discovered`, `directory`, `persisted`, `fetch_failed`, `persist_failed`. The schema also permits `fetched` and `skipped` for future use.

Normalization only:

- collapses whitespace and trims text,
- caps title/snippet lengths,
- canonicalizes the URL (removes fragments and tracking parameters, sorts query values, trims trailing slash),
- derives the domain from the URL,
- infers a coarse type only from explicit keywords, defaulting to `other`.

It does not produce eligibility, deadlines, costs, availability, or `verified`.

An opportunity record is only created after a page is actually retrieved. The description evidence is the page excerpt, marked `source_supported`, and the opportunity remains `eligibilityStatus: unknown` with `availabilityStatus: unverified`.

## 9. Deduplication and provenance

`evaluateDuplicate` (Phase 1) keeps its original decisions: `same`, `possible_duplicate`, `distinct`. Phase 2 adds `duplicateLevel`: `exact_duplicate`, `probable_duplicate`, `possible_duplicate`, `distinct`.

Automatic merge only when normalized title, organizer, and canonical URL all match (`exact_duplicate` / `same`).

| Signal | Level | Action |
| --- | --- | --- |
| Title + organizer + URL match | `exact_duplicate` | Reuse existing opportunity and source |
| Same URL, different title/organizer | `probable_duplicate` | Keep separate, record classification |
| Same title + organizer, different URL | `probable_duplicate` | Keep separate |
| Same program in a different year | `possible_duplicate` | Keep separate |
| Same title, different organizer | `possible_duplicate` | Keep separate |
| Same organizer, different program | `distinct` | Keep separate |
| Different program and organizer | `distinct` | Keep separate |

Tracking parameters (`utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid`) and fragments never create a new opportunity.

Provenance retained:

- `opportunity_sources` (multiple source URLs per opportunity, `sourceRole`),
- `evidence_records.sourceId` / `sourceUrl`,
- `research_run_opportunities` (run -> opportunity -> source link),
- `research_candidates.raw_metadata` (discovery details, directory origin).

No existing opportunity or source is deleted by the engine.

## 10. Counters and events

Run columns: `total_sources`, `completed_sources`, `failed_sources`, `discovered_candidates`, `persisted_opportunities`, `error_summary`.

They are recomputed from stored jobs, candidates, and run links after every job. A source job counts as active while queued or processing; discovered candidates are counted from `research_candidates`; persisted opportunities are distinct links in `research_run_opportunities`.

Event kinds: `run_created`, `run_started`, `source_started`, `source_completed`, `source_failed`, `candidate_discovered`, `candidate_persisted`, `retry_scheduled`, `run_completed`, `run_partial`, `run_failed`, `run_cancelled`. Planning details use the `planning` event kind already used by the UI.

Events never include API keys, tokens, cookies, or full page HTML. Candidate events store URLs, domains, IDs, and duplicate levels. Error messages are sanitized to one line and capped.

## 11. API

Existing endpoints are preserved.

| Method | Path | Behavior |
| --- | --- | --- |
| `POST` | `/api/research-runs` | Validates the goal, creates a queued run and plan job, returns `201` with the run view. Returns `429` when the user's active-run limit is reached. |
| `GET` | `/api/research-runs?limit=N` | Owner-scoped history, newest first (1–50, default 20). |
| `GET` | `/api/research-runs/:id` | Owner-scoped run, events, per-source status, counters, results. |
| `POST` | `/api/research-runs/:id/cancel` | Owner-scoped cancellation; idempotent for terminal runs. |
| `GET` | `/api/research-runs/:id/events` | Owner-scoped event log (unchanged contract). |

Every route checks the authenticated user before reading or mutating a run. A run belonging to another user is indistinguishable from a missing run (`404`). Errors returned to clients contain messages, not stack traces.

The OpenAPI spec (`lib/api-spec/openapi.yaml`) was extended additively; generated Zod schemas and React Query hooks were regenerated.

## 12. Limits and configuration

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `RESEARCH_WORKER_ENABLED` | `true` | Start the background worker with the server |
| `RESEARCH_WORKER_CONCURRENCY` | `2` | Jobs claimed concurrently (max 16) |
| `RESEARCH_MAX_ACTIVE_RUNS_PER_USER` | `3` | Active runs allowed per user |
| `RESEARCH_RUN_TIMEOUT_MS` | `120000` | Run deadline |
| `RESEARCH_JOB_TIMEOUT_MS` | `90000` | Per-job deadline |
| `RESEARCH_JOB_LOCK_TIMEOUT_MS` | `120000` | Stale lock threshold |
| `JASA_INGESTION_APPROVED` | `false` | Additional gate; does not enable the disabled JASA adapter |

Hard-coded caps: 4 planned queries, 5 search results per source, 3 directory links, 2 page-fetch attempts, 3 job attempts, 30 s maximum backoff.

No provider is called in tests. No external retry loop is unbounded.

## 13. Worker start and shutdown

- The server starts listening first, then calls `startResearchWorker()`.
- Each claimed job runs under a lease heartbeat (`lockTimeout/3`) and an `AbortController`. Losing the lease aborts the handler with `JobLeaseLostError`; the worker then skips completion/finalization.
- `SIGTERM`/`SIGINT` run a bounded graceful shutdown: HTTP server close, worker stop (5 s; in-flight jobs aborted with `WorkerShutdownError` and their leases released back to `queued`), pool close, forced exit at 15 s.
- Worker logs include `workerId`, `runId`, `jobId`, `jobKind`, and `sourceKey`; secrets are never logged.
- Set `RESEARCH_WORKER_ENABLED=false` when running a web-only instance; another instance can own the worker role.

## 14. Database and migration

- Schema: `lib/db/src/schema/opportunity-ai.ts` (new tables `research_jobs`, `research_candidates`, `source_registry`; new columns on `agent_runs`).
- Migration: `lib/db/migrations/0002_phase2_research_engine.sql`.
- It is additive (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`) and includes `NOT VALID` check constraints.
- It was applied and validated on a disposable PostgreSQL 16.15 test database (`0001` then `0002`): 17 tables, foreign keys, unique/partial indexes, and check constraints verified; legacy rows preserved. It has **not** been applied to production.
- Rollback notes are included as comments in the migration (drop Phase 2 tables/columns only after exporting data). Rollback was not executed.

## 15. Testing strategy

Unit tests (no network, no database):

- retry classification, backoff bounds, retry exhaustion, run-status decisions,
- multi-source independence, including an unknown error,
- Tavily error mapping, credential handling, URL dedupe and caps,
- JASA fixture normalization, disabled ingestion, blocking,
- official-page error mapping and SSRF error surfacing,
- candidate normalization and conservative type inference,
- dedupe levels and identity scenarios, including tracking parameters.

Database integration tests (skipped unless the hardened test-database guard passes; all PASS on a disposable PostgreSQL in Phase 2.2 and re-run in Phase 2.3):

- Phase 1 A–E (ownership, direct ID access, run isolation, user creation, provenance) — **PASS**,
- queue idempotency and single claim (G) — **PASS**,
- retry availability and double-schedule prevention (H) — **PASS**,
- stale-lock recovery and exhaustion (I) — **PASS**,
- cancellation ownership/idempotency and history isolation (J) — **PASS**,
- idempotent page persistence and uncertain-edition separation (K) — **PASS**,
- owner-only lease renewal and heartbeat keeping a job alive (L) — **PASS**,
- stale worker blocked from renew/release/complete/fail/retry/cancel (M) — **PASS**,
- released lease claimable by exactly one other worker (N) — **PASS**,
- cancellation aborting persistence and new candidates after terminal status (O) — **PASS**,
- stale worker blocked from persisting while another worker owns the job (P) — **PASS**.

Command:

```bash
export TEST_DATABASE_URL='postgres://user:password@127.0.0.1:55432/opportunityai_test'
export ALLOW_TEST_DB_RESET=1
export TEST_EXPECTED_DB_NAME=opportunityai_test
export REQUIRE_DB_TESTS=1   # CI: guard rejection fails the suite instead of skipping
pnpm --filter @workspace/api-server run test:db
```

Result (Phase 2.3): 16 tests, 16 pass, 0 fail, 0 skipped, exit 0.

The guard (`artifacts/api-server/src/lib/test-db-guard.mjs`) fails closed: it requires `ALLOW_TEST_DB_RESET=1`, a strict database name allowlist (`opportunityai_test` by default) or `TEST_EXPECTED_DB_NAME`, a valid local hostname and port, and rejects production-like hosts, non-local hosts without an explicit `ALLOW_REMOTE_TEST_DB=1` plus `TEST_DB_REMOTE_HOST_ALLOWLIST`, and connection-string query overrides. It never includes passwords in its result or error messages, and it verifies `current_database()` on the live connection before any destructive SQL. CI definition: `.github/workflows/ci.yml` (unit job plus an ephemeral PostgreSQL service job; not executed in Phase 2.3).

Runtime verification (Phase 2.2, external I/O mocked, real API/worker/PostgreSQL): asynchronous API response, job persistence, worker crash recovery, cancellation during processing, heartbeat beyond the lease timeout, and partial success with retained results all PASS. Manual browser UI and real external-source E2E were **NOT RUN**.

## 16. Known limitations and deployment notes

- Official verification is not implemented. The adapter contract has no `official_verification` capability, and persisted sources remain `sourceRole=discovery`. Do not reintroduce the flag without a scoped, evidence-based implementation.
- Phase 2.1 lease and cancellation fixes are covered by unit tests, DB regressions A–E/G–P, and runtime scenarios S1–S5. Graceful shutdown (SIGTERM with an active job) and real external-source E2E were **NOT RUN**; stale-writer protection is proven by DB tests M/P rather than by two simultaneously live workers.
- Manual browser UI verification was **NOT RUN** because no Clerk credentials are available. Frontend state helpers and the production build pass; loading/status/events/error/pending/cancel/empty/partial must still be checked against a live backend.
- `0001`/`0002` were applied only to a disposable test database. Production migration and deploy were not performed. CHECK constraints remain `NOT VALID`, so historical rows are not mass-validated.
- `rateLimit` in `SourceDefinition` is descriptive metadata; the adapters do not run a proactive per-provider token bucket. Provider 429s are mapped to retryable failures with backoff, and each job is capped at 4 queries / 5 results.
- `research_candidates` is unique per `(run_id, canonical_url)`. If two providers report the exact same canonical URL, the run keeps one candidate row and one link; provenance for the second provider is not stored as a separate row. Distinct discovery URLs are retained separately.
- Processing jobs are refreshed by a lease heartbeat every `lockTimeout/3`; only the current `locked_by` owner can renew, complete, fail, retry, cancel, or release. Renewal also requires the run to still be `queued`/`running`, so a terminal run stops renewing immediately. If renewal fails or returns no row, the worker aborts the job and does not write results. Shutdown aborts in-flight jobs and releases their leases back to `queued`.
- A stale worker still cannot write after losing its lease: `assertRunWritable` locks the run row (`FOR UPDATE`) and the job row before persistence and candidate inserts, and rejects with `JobLeaseLostError` / `RunNotWritableError` if ownership or run status changed. Cancellation does not delete results persisted before it, but no new candidate can be created after the run becomes terminal.
- When `OPENAI_API_KEY` is configured, LLM query planning sends the goal and selected profile fields to the external AI provider. No secrets are sent, but this needs the same privacy review as other external source calls. The deterministic fallback is used when the provider is unavailable.
- `0002` adds `agent_runs.queued_at` with `DEFAULT now()`. Historical runs receive the migration timestamp for that column; drain or pause active runs before applying it so the runtime deadline does not immediately expire old work.
- `0002` depends on `0001` for `research_run_opportunities`, `opportunity_sources.source_role`, and `evidence_records.source_id`. Apply `0001` first on a database where it has not been applied yet.
- The worker runs inside the API process. Set `RESEARCH_WORKER_ENABLED=false` on web-only replicas and run a worker-enabled replica separately.
