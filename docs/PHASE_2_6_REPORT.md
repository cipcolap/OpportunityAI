# Phase 2.6 — Minimum viable provenance foundation

Status: implemented and verified against a disposable PostgreSQL 16 database.
Phase 3 has not been started. No migration was applied to production or any
permanent database. Nothing was committed, pushed, or deployed.

Authoritative design inputs:

- `docs/PHASE_2_4_ARCHITECTURE.md` (sections 3, 4, 12)
- `docs/PHASE_2_5_REVIEW.md` (D1–D6 decisions and the day-one scope)

## 1. What was delivered

| Requirement | Status | Evidence |
|---|---|---|
| Additive schema for documents/versions, discoveries, source events, fact claims, identity decisions | Done | `lib/db/migrations/0003_phase2_6_provenance.sql` |
| Deterministic, idempotent legacy backfill | Done | `0003_phase2_6_provenance_backfill.sql`, integration test A |
| Discovery provenance kept for every provider on one canonical URL | Done | `recordCandidateDiscovery`, integration test B |
| Immutable document versions and fact claims | Done | `recordDocument`, `persistClaimsForDocument`, integration test C |
| Exact quote/locator/normalization validation | Done | `artifacts/api-server/src/lib/provenance/claims.ts`, unit + integration tests |
| Deterministic authority with page-level ownership prerequisites | Done | `artifacts/api-server/src/lib/provenance/authority.ts`, tests C/D |
| Publisher-level independence and copy clusters | Done | `artifacts/api-server/src/lib/provenance/{fingerprint,independence}.ts`, tests D |
| SQL-enforced `public` / `run_private` visibility and cross-user isolation | Done | `getOpportunityDetail` in `artifacts/api-server/src/lib/domain.ts`, integration test E |
| Reuse policy enforcement | Partial (see limitations) | `link_only` withholds evidence content; `quote_only`/`excerpt` share one excerpt |
| No AI extraction, no reconciliation tables, no Phase 3 work | Confirmed | no such tables or calls exist in the codebase |

Legacy behavior is preserved when the 0003 tables are absent: every provenance
write is gated behind `provenanceSchemaReady(...)`, so an unmigrated database
keeps the Phase 2.5 behavior instead of failing jobs.

## 2. Files changed

New:

- `lib/db/migrations/0003_phase2_6_provenance.sql` — additive DDL.
- `lib/db/migrations/0003_phase2_6_provenance_backfill.sql` — separate, idempotent backfill.
- `artifacts/api-server/src/lib/provenance/fingerprint.ts` — canonical text, content hash, simhash, copy clusters.
- `artifacts/api-server/src/lib/provenance/authority.ts` — authority tiers, rule ids, preconditions, cycle/page-kind detection.
- `artifacts/api-server/src/lib/provenance/independence.ts` — publisher grouping, registrable domain, copy-cluster independence.
- `artifacts/api-server/src/lib/provenance/claims.ts` — claim vocabulary, validation contract, deterministic extraction.
- `artifacts/api-server/src/lib/provenance/repository.ts` — document/discovery/event/claim/identity persistence, schema-readiness probe.
- `artifacts/api-server/src/lib/provenance/fingerprint.test.mjs` (7 tests)
- `artifacts/api-server/src/lib/provenance/authority.test.mjs` (10 tests)
- `artifacts/api-server/src/lib/provenance/independence.test.mjs` (8 tests)
- `artifacts/api-server/src/lib/provenance/claims.test.mjs` (13 tests)
- `artifacts/api-server/src/lib/provenance.integration.test.mjs` (5 database tests)
- `artifacts/api-server/scripts/migrate-test-db.mjs` — guard-protected 0003/backfill runner for the disposable DB.
- `docs/PHASE_2_6_REPORT.md` — this report.

Modified:

- `lib/db/src/schema/opportunity-ai.ts` — Drizzle definitions for the five new tables and all compatibility columns.
- `artifacts/api-server/src/lib/research-engine/job-runner.ts` — discovery records, directory-page documents/link discoveries, provenance pass-through, candidate extraction status.
- `artifacts/api-server/src/lib/research-engine/persist.ts` — document versioning, authority/independence assignment, events, claims, identity decisions, evidence-to-claim link.
- `artifacts/api-server/src/lib/domain.ts` — SQL visibility predicate, owner access join, reuse-policy filtering of evidence.
- `artifacts/api-server/src/lib/sources/{candidate,types,tavily}.ts` — optional page metadata (`publishedAt`, `publisherName`, `declaredOriginUrl`) and provider query/rank discovery metadata.
- `artifacts/api-server/package.json` — `test:db` includes the provenance suite; DB/glob runs are serialized.
- `artifacts/api-server/src/lib/isolation.integration.test.mjs` — test E fixture sets explicit `visibility: "public"` on a directly inserted official source (visibility is now the SQL gate).
- `.github/workflows/ci.yml` — applies 0003 + backfill, runs the provenance suite, expects 21 passing DB tests, runs serially.

No architecture document was changed. The one design-relevant deviation found is a
legacy constraint limitation, documented in section 8 rather than silently
rewritten.

## 3. Schema added

### 3.1 New tables

| Table | Purpose | Key properties |
|---|---|---|
| `source_documents` | Immutable retrieved document versions | unique `(canonical_url, content_hash)`, simhash fingerprint, copy cluster id, page kind, published/retrieved timestamps, excerpt, extraction version |
| `candidate_discoveries` | Append-only provider observations | unique `(run_id, source_key, canonical_url, coalesce(query,''))`, rank/query/snippet/metadata, `candidate_id` link |
| `source_events` | Append-only provenance history | `discovered`, `retrieved`, `role_assigned`, `visibility_changed`, `content_changed`, `claim_superseded`, `independence_updated`, and the remaining lifecycle types |
| `fact_claims` | Immutable claims with full contract | document/source/opportunity FKs, original/normalized value, generated `value_hash`, quote, locator, method/version, observed/extracted/last-confirmed, supersede/reject columns |
| `opportunity_identity_decisions` | Auditable dedupe decisions | matched/created opportunity, decision, signals, normalized title/organizer, policy version |

`fact_claims` carries CHECK constraints for status, confidence range,
evidence/locator presence, extraction method, rejection, and supersession.
The unique claim index is partial: `(document_id, source_id, fact_key,
value_hash)` where status is not `rejected`/`ambiguous`.

### 3.2 Compatibility columns on existing tables

- `opportunities`: `provenance_status` (default `discovery_only`), `last_reconciled_at`.
- `opportunity_sources`: `document_id`, `authority` (default `unknown`),
  `authority_reason`, `independence_group`, `independence_status`
  (default `unknown`), `independence_basis`, `reuse_policy`
  (default `quote_only`), `first_seen_at`, `last_seen_at`,
  `last_confirmed_at`, `is_active`, `unavailable_at`,
  `unavailable_reason`, `role_reason`, `visibility` (default `run_private`).
- `evidence_records`: `document_id`, `fact_claim_id`.
- `research_candidates`: `document_id`, `extraction_status`
  (default `pending`), `last_processed_at`.
- `research_run_opportunities`: `candidate_id`, `discovery_id`,
  `document_id`, `source_key`.

Every added column is nullable or has a non-volatile default. No primary key,
foreign key, cascade, or unique constraint on an existing table was changed.
New CHECK constraints on existing tables are declared `NOT VALID`, so legacy
rows are not scanned or rejected. New tables define their constraints as
validated.

Deferred (intentionally absent): `fact_resolutions`, `fact_conflicts`,
`fact_resolution_events`, any reconciliation or conflict workflow.

## 4. Migration and backfill

### 4.1 DDL (`0003_phase2_6_provenance.sql`)

- Creates the five tables and their indexes inside one transaction.
- Runs `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` for every compatibility column.
- Adds role/authority/independence/reuse/visibility/event-type CHECK constraints
  only when the constraint name does not already exist, using `NOT VALID`.
- Contains no `DROP`, `TRUNCATE`, or `DELETE` statement. A grep for
  `^\s*(DELETE|TRUNCATE|DROP)\b` over both migration files returns nothing.

### 4.2 Backfill (`0003_phase2_6_provenance_backfill.sql`)

Nine deterministic steps, all `ON CONFLICT DO NOTHING`, no deletes, no updates of
opportunity scalars, and `last_verified_at` is never set:

1. Orphan legacy evidence gets one synthetic `opportunity_sources` row
   (deterministic `md5('legacy-src:'||evidence_id)`).
2. That evidence is linked to the synthetic source.
3. One immutable document per source without one, with a clearly marked
   synthetic hash `legacy:<md5>` and no invented `published_at`/fingerprint.
4. Sources are attached to the deterministic document.
5. One claim per distinct `(source, field, value)`, quoted rows preferred;
   `extraction_method = 'legacy_backfill'`, status `stated` if quoted else
   `ambiguous`.
6. Evidence rows are anchored to their claim when it exists.
7. One discovery per legacy candidate, reusing the candidate's original
   `source_key` and discovery timestamp.
8. One `created_new` identity decision per opportunity lacking one; normalized
   title/organizer stay `NULL` because SQL cannot reproduce the application's
   Unicode normalization deterministically.
9. Timestamps are filled from `retrieved_at`; the only visibility transition
   written is `official` role → `public`. Everything else stays `run_private`.

Only step 1 can increase the source count, and only for evidence without a
matching source row. A second run inserts nothing new: IDs are value-addressed,
and the synthetic rows are keyed by stable legacy identifiers.

## 5. Pipeline integration

- Candidate discovery (`job-runner.ts`) writes a `candidate_discoveries` row for
  every provider observation, including a provider returning a URL already
  persisted by another provider. `query`, `rank`, snippet, and raw metadata are
  preserved. Repeated identical observations are idempotent.
- Directory pages are stored as documents, and each queued program link gets a
  discovery record with `discoveredFromDirectory` metadata.
- Page persistence stores a document version, points the candidate, run link,
  source, and evidence at it, assigns authority/independence, records events,
  validates and persists claims, links the description evidence to its claim,
  and records the identity decision.
- Claims never write opportunity scalars. `deadline`, `isFree`, eligibility,
  availability, and `lastVerifiedAt` remain untouched.
- A changed page is a new `source_documents` row. Same-source, same-fact claims
  with a different normalized value are marked `superseded_at` /
  `superseded_by_claim_id`; the old row, quote, and original value are never
  rewritten.
- If 0003 is absent, `provenanceSchemaReady` is false and the pipeline behaves
  exactly like Phase 2.5 (candidate status/persisted fields only).

## 6. Security and privacy guarantees

- Source access is filtered in SQL, not in JavaScript: a source row is returned
  only when `visibility = 'public'` or the requesting user owns a matching
  `research_run_opportunities` link through `agent_runs.user_id`.
- Evidence is selected only through accessible source ids, plus the legacy
  null-source branch matched by an accessible source URL.
- `link_only` evidence content is withheld from every caller (including the
  owner); the source attribution and link remain visible.
- The detail response does not expose `visibility`, `reuse_policy`,
  `document_id`, `fact_claim_id`, authority, independence, or claim confidence.
  It is still parsed by the existing Zod contract, so the public API shape is
  unchanged.
- No page content, credentials, or provider secrets are written to logs. Worker
  logs contain only candidate URLs, error codes, and aggregate counts.
- SSRF protections, SSRF-blocked URL handling, and the disabled JASA ingestion
  path are untouched.
- A run-private discovery record, query, snippet, or private source URL is not
  reachable through the public detail response; integration test E asserts this
  against the serialized JSON.

## 7. Tests actually run

Environment: Node v24.21.0, pnpm 9.15.9, PostgreSQL 16 in the disposable
`opportunityai-pg-test` container at `127.0.0.1:55432`, database
`opportunityai_test`. The password was read from `/tmp/oa_pg_test_password` and
never printed. The test database guard was active in every database run
(`ALLOW_TEST_DB_RESET=1`, `TEST_EXPECTED_DB_NAME`, `REQUIRE_DB_TESTS=1`,
connection verification via `current_database()`).

### 7.1 Type checking

```
npx --yes pnpm@9.15.9 run typecheck
```

Result: passed. `tsc --build` plus api-server, opportunity-ai, mockup-sandbox,
and scripts TypeScript projects all completed with no errors.

### 7.2 Unit tests (no database)

```
npx --yes pnpm@9.15.9 --filter @workspace/api-server run test:unit
```

Result: `tests 126`, `pass 126`, `fail 0`, `skipped 0`, `cancelled 0`.
38 of these are the new provenance unit tests.

Note: on the first full-suite execution one pre-existing timing-sensitive test
(`heartbeat.test.mjs`, "a heartbeat renews the lease on every interval") failed
once because only one renewal fired under load. It passed in isolation and on a
full re-run (126/126). It was not modified and no test was skipped.

### 7.3 Database integration tests

```
cd artifacts/api-server
ALLOW_TEST_DB_RESET=1 \
TEST_EXPECTED_DB_NAME=opportunityai_test \
TEST_DATABASE_URL="postgresql://oa_test:$(cat /tmp/oa_pg_test_password)@127.0.0.1:55432/opportunityai_test" \
REQUIRE_DB_TESTS=1 \
node --test --test-concurrency=1 --test-reporter=tap \
  src/lib/isolation.integration.test.mjs \
  src/lib/research-engine/queue.integration.test.mjs \
  src/lib/provenance.integration.test.mjs
```

Result: `tests 21`, `pass 21`, `fail 0`, `skipped 0`, `cancelled 0`,
`todo 0` (6 isolation + 10 queue + 5 provenance).

The provenance file was also run alone: `tests 5`, `pass 5`, `fail 0`,
`skipped 0`.

`--test-concurrency=1` is required. With parallel test files, the DDL/backfill
in provenance test A deadlocked against queue-test transactions. The failure was
reproduced and fixed by serializing the DB suite in `package.json` and CI; no
test was skipped to make it pass.

### 7.4 Migration application

```
ALLOW_TEST_DB_RESET=1 TEST_EXPECTED_DB_NAME=opportunityai_test \
TEST_DATABASE_URL="postgresql://oa_test:$(cat /tmp/oa_pg_test_password)@127.0.0.1:55432/opportunityai_test" \
REQUIRE_DB_TESTS=1 node scripts/migrate-test-db.mjs
```

Result: 0003 and the backfill applied successfully, and were applied repeatedly
across runs with no duplicate or changed rows. Provenance test A additionally
applies both files twice inside the suite and asserts stable counts and IDs.
Schema was inspected through a read-only `pg` client:

- all five tables exist;
- `fact_claims_status_check` and `fact_claims_method_check` are validated;
- `opportunity_sources_role_check` is the legacy `NOT VALID` constraint (see
  limitations).

### 7.5 Tests not run (NOT RUN / BLOCKED)

| Item | Status | Reason |
|---|---|---|
| GitHub Actions workflow | NOT RUN | No commit/push permitted; workflow YAML updated but not executed on GitHub |
| Production/permanent DB migration | NOT RUN (by constraint) | Explicitly prohibited |
| Deployment / live-server smoke test | NOT RUN | Explicitly prohibited; no UI or API shape change |
| Frontend manual testing | NOT RUN | No frontend behavior changed in this phase |
| Database-level immutability trigger test | NOT RUN | No triggers were added (append-only is a code invariant) |
| `psql`-based schema inspection | BLOCKED, worked around | `psql` is not installed on the host; the equivalent read-only query ran through the `pg` client |

No test was reported as passed by skipping it. Every database test ran with
`REQUIRE_DB_TESTS=1`, which turns a guard rejection into a failure.

## 8. Limitations and open risks

1. **Legacy role CHECK.** 0001 created `opportunity_sources_role_check` allowing
   `discovery`, `official`, `supporting`. 0003 can only add a broader constraint
   under a new name, and the existing name wins, so `secondary`/`corroborating`
   are rejected by the database even though the TypeScript contract allows them.
   Current code never writes those values. Fixing this needs a reviewed
   migration that replaces the legacy constraint (outside the additive-only
   rule), so it was deliberately not attempted.
2. **Automatic publication transitions are not implemented.** New sources
   default to `run_private`; `public` is written only when a caller explicitly
   requests it *and* the document has official authority. Adapters currently do
   not populate publisher metadata, publication dates, or declared origins, so
   automated runs conservatively produce `authority = unknown` and private
   sources. Public page access is still governed by run ownership / bookmarks.
3. **Reuse policy is partially enforced.** `link_only` withholds evidence
   content. `quote_only` and `excerpt` currently return the same single stored
   excerpt; there is no separate long-excerpt storage or truncation policy yet.
4. **No RLS.** Visibility is enforced by application-issued SQL predicates. Any
   future direct database consumer must use the same predicate (or a view)
   instead of querying `opportunity_sources` directly.
5. **No database-level append-only enforcement.** Documents, events, and claims
   are append-only by code: claims are only updated for supersession/rejection
   bookkeeping, and events are insert-only. Restricting UPDATE/DELETE at the
   role or trigger level is remaining work.
6. **Claim vocabulary is deterministic only.** No model-assisted extraction, no
   conflict/reconciliation tables, no cross-source resolution. Supersession is
   limited to one opportunity + one source + one fact key.
7. **Authority signals are caller-supplied.** With no adapter metadata, only
   ownership signals passed by a caller (or the tests) can grant an official
   tier. Title, domain, TLD, provider rank, and adapter identity never do.
8. **Legacy backfill fidelity.** Synthetic documents use `legacy:` hashes,
   legacy locators are `legacy_evidence` with null offsets, identity decisions
   have null normalized title/organizer, and only orphan evidence can add a
   source. This is intentional and documented in the backfill header.
9. **Excerpt-only storage.** `source_documents.text_excerpt` is capped at
   20,000 characters, and claim locators are relative to that excerpt, not the
   full page.
10. **Public evidence `confidence` remains.** This field predates Phase 2.6 and
    is part of the existing OpenAPI/Zod contract. Internal fact-claim
    confidence, authority, independence, and visibility are never returned.
    The pre-existing field should be reviewed before any public launch.
11. **Test hygiene.** Isolation/queue tests that ingest pages now leave
    content-addressed `source_documents` (and any cascade-deleted claims) behind
    because their cleanup does not know the document URLs. This is harmless on
    the disposable database and on CI's fresh container, but the baseline tests
    should eventually delete them.
12. **Migration is not production-ready by itself.** Applying 0003 to a large
    permanent database needs a reviewed window because `ALTER TABLE` takes
    locks. That was explicitly out of scope.

## 9. Remaining work (future phases)

- Replace the legacy role constraint under a reviewed migration and validate it.
- Populate ownership/publisher/publication/declaration metadata in adapters so
  authority can become official without caller hints.
- Implement the explicit publication policy and visibility audit workflow.
- Enforce `quote_only` vs `excerpt` distinctly and add link-only presentation.
- Add database-level append-only protections and a visibility view/RLS if
  multiple database consumers appear.
- Add reconciliation/conflict tables and model-assisted extraction in the phase
  that is designed for them.
- Extend test cleanup to remove content-addressed documents left by ingestion
  tests.

## 10. Constraint compliance

- No migration applied to production or a permanent database.
- No connection to a production database.
- No deployment, commit, or push.
- The `opportunityai-pg-test` and `freellmapi-freellmapi-1` containers were not
  modified or deleted.
- `/tmp/oa_pg_test_password` was not deleted and its value was never printed.
- Phase 3 was not started.
- No AI extraction, reconciliation, or deferred tables were implemented.
