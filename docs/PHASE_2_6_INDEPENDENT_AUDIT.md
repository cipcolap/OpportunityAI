# Phase 2.6 — Independent Verification Audit

Status: audit complete (read-only).
Audit date: 2026-10-31.
Auditor: independent verification pass against the delivered Phase 2.6 work.
Scope: `docs/PHASE_2_4_ARCHITECTURE.md`, `docs/PHASE_2_5_REVIEW.md`,
`docs/PHASE_2_6_REPORT.md`, migration 0003 and its backfill, the provenance
modules, the research pipeline, the API read paths, and the tests.

No source code, test, migration, configuration, or existing report was changed
during this audit. The only file created is this report. No migration was
applied to a production or permanent database. Nothing was deployed, committed,
or pushed. The PostgreSQL containers were not modified or deleted, and
`/tmp/oa_pg_test_password` was neither deleted nor printed. Phase 3 was not
started.

Environment used for the recorded runs:

- Node.js v24.21.0, pnpm 9.15.9 via `npx --yes pnpm@9.15.9`.
- PostgreSQL 16 in the disposable `opportunityai-pg-test` container at
  `127.0.0.1:55432`, database `opportunityai_test`, role `oa_test`.
- Database tests ran with `ALLOW_TEST_DB_RESET=1`, `TEST_EXPECTED_DB_NAME=opportunityai_test`,
  `REQUIRE_DB_TESTS=1`, a `TEST_DATABASE_URL` built from the password file, and
  `--test-concurrency=1`.
- The audit also ran read-only catalog queries through `psql -w` inside the
  disposable container. No write statement was executed by the audit.

---

## 0. Verdict summary

| # | Requirement | Verdict |
|---|---|---|
| 1 | 0003 is additive and transactional | PASS |
| 2 | FKs, indexes, CHECK constraints, defaults, nullability | PASS |
| 3 | Backfill is repeat-run idempotent (no duplicates, no overwrites) | PASS |
| 4 | Existing opportunities/evidence/bookmarks/plans/tasks/history preserved | PASS |
| 5 | Backfill fidelity to the architecture (canonical fallback, events) | PARTIAL |
| 6 | Separate discovery per provider for one canonical URL | PASS (data layer) / PARTIAL (run-view counts) |
| 7 | Document versioning | PASS (code level) / DB immutability NOT VERIFIED |
| 8 | Claim immutability and no deletion | PASS (code level) / DB immutability NOT VERIFIED |
| 9 | Claim lifecycle and timestamps | PARTIAL |
| 10 | Claim supersession correctness | PARTIAL |
| 11 | Authority assignment (document level) | PARTIAL |
| 12 | Per-fact authority | FAIL (module exists, not wired) |
| 13 | Publisher-level independence | PARTIAL |
| 14 | Corroboration counting | FAIL (functions exist, not wired) |
| 15 | `public` / `run_private` isolation in SQL | PASS |
| 16 | No private data leak through other endpoints | PASS for current endpoints; latent risk noted |
| 17 | Reuse policies `link_only` / `quote_only` / `excerpt` | PARTIAL |
| 18 | `link_only` enforced separately | PASS |
| 19 | RLS and DB append-only triggers | FAIL by design (deliberate compromise) |
| 20 | 38 new unit tests | PASS as executed; coverage PARTIAL |
| 21 | 5 provenance integration tests | PASS as executed; coverage PARTIAL |
| 22 | CI workflow execution | NOT VERIFIED (not run on GitHub) |
| 23 | Type checking | PASS |
| 24 | No AI extraction, reconciliation tables, or Phase 3 work | PASS |

There is **no critical blocker in the currently reachable runtime**. The two
highest-risk correctness gaps (independence reset on re-fetch and
publication-precondition bypass) do not create a user-visible false verification
today because (a) opportunity visibility is still owner/saved-only and (b) no
corroboration or per-fact authority result is surfaced. They become blockers
before corroboration, public sharing, or reconciliation is enabled.

---

## 1. Migration and backfill

Files:

- `lib/db/migrations/0003_phase2_6_provenance.sql` (292 lines).
- `lib/db/migrations/0003_phase2_6_provenance_backfill.sql` (226 lines).
- Legacy baseline: `lib/db/migrations/0001_phase1_isolation.sql`.

### 1.1 Additive and transactional

**PASS.**

- 0003 is explicitly additive (`0003_phase2_6_provenance.sql:8-14`) and wrapped
  in a single transaction (`BEGIN` line 24, `COMMIT` line 292).
- The backfill is separately transactional (`0003_phase2_6_provenance_backfill.sql:15,226`).
- No `DROP`, `TRUNCATE`, or `DELETE` statement exists in either file. The only
  `ON DELETE` text is in foreign-key actions (`0003_phase2_6_provenance.sql:67-95,
  157-180,204-243`). A grep over both files confirms this.
- Tables and indexes use `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT
  EXISTS`; added columns use `ADD COLUMN IF NOT EXISTS`
  (`0003_phase2_6_provenance.sql:26,65,91,155,172,199-244`).
- New CHECK constraints are added in a `DO` block that checks `pg_constraint`
  by name before adding (`0003_phase2_6_provenance.sql:251-290`).

The one non-additive consequence is operational: `ADD COLUMN ... NOT NULL
DEFAULT` on existing large tables rewrites/locks them. The report already calls
this out (limitation 12) and the audit confirms it.

### 1.2 Schema objects, foreign keys, indexes, constraints, defaults

**PASS.**

Day-one tables (live catalog confirmed: exactly these five exist; deferred
`fact_resolutions`, `fact_conflicts`, and `fact_resolution_events` do not):

1. `source_documents` — `0003_phase2_6_provenance.sql:26-50`.
   - `id` PK, `canonical_url`/`content_hash`/`title`/`domain`/`retrieved_at`
     NOT NULL; the remaining descriptive fields nullable.
   - `created_at` / `updated_at` default `now()`.
   - `page_kind` CHECK allows the eight documented kinds or NULL
     (`:44-49`).
   - UNIQUE `(canonical_url, content_hash)` (`:52-53`).
   - Indexes on `(canonical_url, retrieved_at)`, `content_hash`,
     `content_fingerprint`, `copy_cluster_id`, `(domain, retrieved_at)`
     (`:54-63`).
2. `candidate_discoveries` — `:65-78`.
   - FKs: `run_id -> agent_runs(id) ON DELETE CASCADE`,
     `candidate_id -> research_candidates(id) ON DELETE SET NULL`.
   - UNIQUE `(run_id, source_key, canonical_url, coalesce(query, ''))`
     (`:80-81`). This is provider- and query-aware.
   - Indexes on `(run_id, source_key)`, `candidate_id`, `canonical_url`,
     `observed_at` (`:82-89`).
3. `fact_claims` — `:91-137`.
   - FKs to `opportunities` (CASCADE), `opportunity_sources` (CASCADE),
     `source_documents` (RESTRICT), self-reference `superseded_by_claim_id`
     (SET NULL) (`:93-95,115`).
   - Generated `value_hash = md5(coalesce(normalized_value,''))` (`:101`).
   - CHECKs: status, confidence range, evidence/locator presence, extraction
     method, rejection consistency, supersession consistency (`:121-136`).
   - Partial UNIQUE `(document_id, source_id, fact_key, value_hash) WHERE
     claim_status NOT IN ('rejected','ambiguous')` (`:139-141`). Live catalog
     confirms the predicate.
   - Indexes for opportunity/fact/observed, source/fact, document, superseded,
     status, value hash (`:142-153`).
4. `source_events` — `:155-165`.
   - FK `source_id` CASCADE, `document_id` SET NULL.
   - `event_type` CHECK is `NOT VALID` (`:281-289`).
   - Indexes `(source_id, occurred_at)` and `(event_type, occurred_at)`
     (`:167-169`).
5. `opportunity_identity_decisions` — `:172-188`.
   - FKs to runs/candidates/opportunities are SET NULL.
   - `raw`/`signals` JSON defaults.
   - Indexes on created/matched/canonical/decided (`:190-197`).
   - **No unique constraint** on the decision key. This is a race-prone spot;
     `recordIdentityDecision` performs select-before-insert without a database
     uniqueness guarantee (`repository.ts:568-583`).

Compatibility columns (`:199-249`) are additive and correctly nullable/defaulted:

- `opportunities`: `provenance_status NOT NULL DEFAULT 'discovery_only'`,
  `last_reconciled_at` nullable.
- `opportunity_sources`: `document_id` (SET NULL), `authority NOT NULL DEFAULT
  'unknown'`, `independence_status NOT NULL DEFAULT 'unknown'`, `reuse_policy
  NOT NULL DEFAULT 'quote_only'`, `is_active NOT NULL DEFAULT true`,
  `visibility NOT NULL DEFAULT 'run_private'`, plus nullable timestamps/reasons.
- `evidence_records`: `document_id`, `fact_claim_id` (both SET NULL).
- `research_candidates`: `document_id`, `extraction_status NOT NULL DEFAULT
  'pending'`, `last_processed_at`.
- `research_run_opportunities`: `candidate_id`, `discovery_id`, `document_id`,
  `source_key`.

Live read-only verification (2026-10-31, disposable container):

- The five tables exist; the three deferred tables are absent.
- `fact_claims` has six CHECK constraints.
- There are 12 foreign keys across the five new tables.
- All indexes listed above exist, including the partial unique claim index and
  `source_documents_url_hash_idx`.
- `opportunity_sources_role_check` is the legacy constraint
  `CHECK (source_role IN ('discovery','official','supporting')) NOT VALID`
  (`0001_phase1_isolation.sql:108-112`). The expanded constraint that 0003
  attempts at `:253-257` was not created because the name already exists.

### 1.3 Idempotency of repeat runs

**PASS**, with two low-risk caveats.

Deterministic keys:

- Synthetic legacy source: `md5('legacy-src:' || evidence.id)`
  (`backfill:18-47`).
- Legacy document: `md5('legacy-doc:' || source.id)` and hash
  `'legacy:' || md5(url | retrieved_at)` (`backfill:60-84`).
- Legacy claim: `md5('legacy-claim:' || source_id || ':' || field || ':' ||
  md5(value))` (`backfill:97-137`).
- Legacy discovery: `md5('legacy-discovery:' || candidate.id)`
  (`backfill:152-173`).
- Legacy identity decision: `md5('legacy-decision:' || opportunity.id)`
  (`backfill:178-209`).

Every INSERT ends with `ON CONFLICT DO NOTHING`
(`backfill:47,84,137,173,209`). Every UPDATE is a set-based fill of a
currently-NULL linkage or a `coalesce`/conditional visibility change
(`backfill:50-55,87-92,140-148,214-224`).

Integration test A applies 0003 and the backfill twice and asserts stable source,
document, claim, decision counts and identical sorted IDs
(`provenance.integration.test.mjs:110-223`, especially `:189-211`). The audit
re-ran it under the hardened guard; it passed.

Caveats:

- Step 3 creates a synthetic document for any source with a NULL
  `document_id`, without first checking whether a real document already exists
  at the same `canonical_url` (`backfill:60-84`). On a first migration no such
  row exists, and on a normal rerun the source is already linked. It is only
  reachable if a source row is left with a NULL document while a document for
  the same URL exists. Low risk; not observed.
- Step 9 sets `visibility='public'` for legacy `source_role='official'` rows
  without writing a `source_events` row (`backfill:214-224`). This is
  idempotent, but it is not the "public only through a recorded transition"
  rule used at runtime (`persist.ts:596-608`). See §1.5.

### 1.4 Preservation of existing data

**PASS.**

- The backfill header states that no opportunity scalar is updated and
  `last_verified_at` is never set (`backfill:3-13`). Step 9 only touches
  `first_seen_at`, `last_seen_at`, and `visibility` (`:214-224`).
- The DDL adds columns/tables/indexes; it does not alter or drop existing
  columns of opportunities, evidence, bookmarks, application plans, tasks, or
  history tables.
- The only existing-row writes in the backfill are:
  - `evidence_records.source_id` and `source_id`-based claim anchoring
    (`backfill:50-55,140-148`);
  - `evidence_records.fact_claim_id` (`:140-148`);
  - `opportunity_sources.document_id` (`:87-92`).
  These populate previously empty provenance links; they do not rewrite legacy
  values, quotes, statuses, or timestamps.
- Integration test A inserts an opportunity, evidence, bookmark, application
  plan, and application task; after two migration/backfill runs it asserts the
  opportunity description is unchanged, `lastVerifiedAt` is still null, and the
  bookmark, plan, and task still exist (`provenance.integration.test.mjs:147-212`).
- History tables (`agent_events`, run events) are not referenced by 0003 or the
  backfill at all.

The test does not explicitly assert the evidence value after backfill, but static
review shows only FK assignments. It also does not cover every history table;
that part is static-review evidence only.

### 1.5 Backfill fidelity gaps

**PARTIAL.**

Confirmed deviations from the architecture:

1. **No canonical-URL fallback.** Architecture §8.1 step 2 requires matching
   legacy evidence first by exact URL, then by canonical URL
   (`docs/PHASE_2_4_ARCHITECTURE.md:1319`). The backfill matches exact
   `s.url = e.source_url` only (`backfill:18-47,50-55`). Two URL variants of
   the same page can therefore produce two synthetic sources/documents.
2. **Legacy claims bypass the closed fact vocabulary and claim validation.**
   Step 5 uses `e.field` directly as `fact_key` and copies `e.value`/`e.quote`
   without the quote/value/locator validation applied to runtime claims
   (`backfill:97-137`). The backfill header documents that this is deliberate
   legacy fidelity, but a non-vocabulary legacy field becomes a fact claim.
3. **Public promotion without an event and with `authority='unknown'`.**
   Step 9 makes legacy official-role sources public (`backfill:214-224`), while
   the runtime rule requires an authority transition recorded in
   `source_events` (`docs/PHASE_2_4_ARCHITECTURE.md:1199`; runtime event at
   `persist.ts:596-608`). The backfill section of the architecture explicitly
   allows the direct visibility set (`docs/PHASE_2_4_ARCHITECTURE.md:1333`), so
   this is an inconsistency between two parts of the design rather than a code
   defect. It does not widen exposure beyond the legacy official-source behavior.
4. **No fingerprints, publication dates, or source events for legacy rows.**
   Documents have `published_at`/fingerprint NULL and no `created`/`retrieved`
   events. This is documented in the backfill header and in report limitation 8.
5. **Report wording inaccuracy.** `docs/PHASE_2_6_REPORT.md` limitation 1 says
   0003 can only add a broader constraint "under a new name". That is not what
   the code does: 0003 attempts the same name and skips
   (`0003_phase2_6_provenance.sql:253-257`). A broader constraint under a new
   name would coexist with, and be defeated by, the legacy constraint. Fixing it
   requires replacing the legacy constraint (or introducing a new column), and
   the replacement must retain `supporting` for legacy rows.

---

## 2. Provenance

### 2.1 Separate discoveries per provider on one canonical URL

**PASS at the data layer; PARTIAL in run reporting.**

- Discovery is recorded before the "already persisted" skip:
  `job-runner.ts:349-350`. The skip happens after `ensureCandidate` has already
  written the discovery.
- `candidate_discoveries` is keyed by
  `(run_id, source_key, canonical_url, coalesce(query,''))`
  (`0003_phase2_6_provenance.sql:80-81`), so two providers, or two queries from
  one provider, get distinct rows for the same URL.
- `recordCandidateDiscovery` inserts with `onConflictDoNothing`; on conflict it
  finds the existing provider/query row and only backfills `candidate_id`
  (`repository.ts:51-108`).
- Integration test B creates Tavily and Brave candidates for the same URL,
  asserts one candidate row, two discovery rows, correct provider/query/rank
  preservation, and idempotency for the repeated Tavily call
  (`provenance.integration.test.mjs:225-283`).

Gaps:

- The unique key includes `query`, so the same provider returning the same URL
  for the same query with a different `rank` or snippet is treated as the same
  discovery and the new rank/snippet is not stored. This is a deliberate
  deduplication choice but is not documented as "first observation wins".
- The run view counts discoveries from `research_candidates`, not from
  `candidate_discoveries` (`run-view.ts:99-129`). When provider B re-finds a URL
  already persisted by provider A, `ensureCandidate` returns `isNew=false`, so
  the per-source UI count for B does not increase even though a discovery row
  exists. Provenance is preserved; the displayed count understates it.

### 2.2 Document versioning

**PASS at the code level; database-level immutability NOT VERIFIED.**

- A document is `(canonical_url, content_hash)` unique
  (`0003_phase2_6_provenance.sql:52-53`). A changed page has a different hash and
  creates a new row; the old row is never updated or deleted
  (`repository.ts:248-279`).
- The source is repointed to the newest document
  (`persist.ts:493-510`), and the previous document remains queryable.
- Integration test C fetches v1 and v2 with different deadlines, asserts two
  documents with two hashes, both excerpts preserved, and the source pointing at
  v2 (`provenance.integration.test.mjs:285-341`).
- Re-fetching the exact same content hits the early return in
  `repository.ts:148-169` and does not insert.

There is no database trigger preventing `UPDATE`/`DELETE` on `source_documents`.
The append-only property is a code invariant, not a database guarantee.

### 2.3 Fact claim immutability and no deletion

**PASS at the code level; database-level immutability NOT VERIFIED.**

- Claim IDs are deterministic from document, source, fact key, value hash,
  status, and rejection reason (`repository.ts:385-404`). Duplicate inserts
  converge on the same row via `onConflictDoNothing`
  (`repository.ts:480-506`).
- Supersession only updates `superseded_at`, `superseded_by_claim_id`, and
  `updated_at` on older claims; it never rewrites `original_value`, `quote`,
  `normalized_value`, `observed_at`, or `extracted_at`
  (`repository.ts:509-534`).
- Integration test C asserts the old deadline claim keeps its original value and
  quote, gets `superseded_at`/`superseded_by_claim_id`, and the new claim is a
  separate row (`provenance.integration.test.mjs:330-350`).
- Rejected claims are inserted with `claim_status='rejected'`, rejection
  metadata, and are retained for audit (`repository.ts:427-455`;
  test C `:421-451`).
- There is no `DELETE` of claims anywhere. The only claim updates are
  supersession bookkeeping.

Gaps:

- No database trigger or role restriction prevents a direct `UPDATE`/`DELETE`.
  The report acknowledges this (limitation 5).
- `superseded_at` is set to wall-clock `new Date()`, not the new claim's
  `observed_at` (`repository.ts:527`). This is bookkeeping, not a data-loss
  issue, but it makes the supersession time inconsistent with claim timestamps.

### 2.4 Claim lifecycle and timestamps

**PARTIAL.**

Column contract: `observed_at`, `extracted_at`, `last_confirmed_at` are NOT
NULL; `superseded_at`, `rejected_at`, `rejected_by`, `rejection_reason` are
nullable (`0003_phase2_6_provenance.sql:107-119`). Claims are assigned
`last_confirmed_at = observed_at` at creation (`claims.ts:404`;
`repository.ts:447`).

Statuses behave as designed:

- `stated`/`derived` claims can supersede older same-source claims.
- `ambiguous` claims carry no normalized value (`claims.ts:398-401`).
- Out-of-cycle deadline/cost/application facts become `ambiguous`
  (`claims.ts:407-420`).
- `rejected` claims are persisted for audit but not projected publicly
  (`docs/PHASE_2_4_ARCHITECTURE.md:1175`).

Two lifecycle defects:

1. **`last_confirmed_at` never advances on re-observation.**
   `persistClaimsForDocument` inserts with `onConflictDoNothing`; when a claim
   already exists it selects the stored row and returns it without updating
   `last_confirmed_at` (`repository.ts:480-506`). The source-level timestamp does
   advance (`persist.ts:503`), but the claim-level one does not. This contradicts
   the explicit requirement that re-observation of the same value advances
   `last_confirmed_at` (`docs/PHASE_2_4_ARCHITECTURE.md:762,789`;
   `docs/PHASE_2_5_REVIEW.md:129,209`).
2. **Supersession is ordered by observation time, not publication/version.**
   The older-claim predicate uses `observed_at <= new.observed_at`
   (`repository.ts:521`). `published_at` is nullable and is never populated by
   the automatic page adapter (`official-page.ts:100-113`), so a stale page
   fetched later can supersede a more current claim. The design separates
   publication and observation precisely to avoid this
   (`docs/PHASE_2_5_REVIEW.md:132`).

Additionally, claims are not projected through `evidence[]`. The architecture
requires one evidence entry per current fact claim
(`docs/PHASE_2_4_ARCHITECTURE.md:1175`), but the API still projects
`evidence_records` (`domain.ts:312-346`). Extracted deadline/cost/eligibility
claims are therefore internal-only. Only the description evidence is linked to
its claim (`persist.ts:649-657`), and that linkage is not returned by the API.
This is a scope gap rather than a security defect, but the report's "immutable
documents and claims" row should not be read as "claims are user-visible".

### 2.5 Authority assignment

**PARTIAL (document-level); per-fact authority FAIL (not wired).**

What works:

- Page-level ownership accepts only `publisherMetadata`, `footerLegalEntity`,
  `bylineAffiliation`, `crossLinkFromPrimary`, or an explicit
  `organizerDomainAllowlist` (`authority.ts:103-111`).
- `domainOnly`, `titleClaimsOfficial`, `fetchedByAdapter`, and
  `searchProviderRank` are explicitly excluded (`authority.ts:31-38`), and unit
  tests assert they cannot create ownership (`authority.test.mjs:28-44`).
- Integration test D uses a page titled "Official ..." fetched by an adapter and
  asserts `authority='unknown'`, `visibility='run_private'`, and no
  `visibility_changed` event (`provenance.integration.test.mjs:455-506`).
- Official tiers require ownership, relevance, a known/undated cycle, a primary
  or organizer-controlled secondary page, and no syndication
  (`authority.ts:160-202`). Directory pages fall to T3; structured databases and
  established news are T2, never official (`authority.ts:142-149,204-230`).
- If 0003 is absent, `provenanceSchemaReady` keeps the legacy path
  (`repository.ts:38-49`), so an unmigrated database does not fail jobs.

Defects:

1. **The publication precondition is computed but not enforced.**
   `publicationRecorded` is calculated at `authority.ts:133` and returned in
   `preconditions`, but `officialEligible` is only
   `ownership && cycleKnown && !syndicatedCopy` (`authority.ts:160`). A page can
   receive `official_primary` with `published_at = NULL`. Integration test C
   actually encodes this: v2 is persisted without `publishedAt` and still
   asserts `official_primary` (`provenance.integration.test.mjs:315-350`).
2. **Per-fact authority is not used.** `evaluateFactAuthority`
   (`authority.ts:256-277`) exists and is unit-tested
   (`authority.test.mjs:126-147`) but is never called by the pipeline.
   Production stores only document/source authority. There is no
   `fact_claims.authority` column and no per-claim downgrade for a fact that the
   page does not explicitly support.
3. **Automatic adapters cannot supply the official path.**
   `createOfficialPageAdapter().fetch` returns only final URL, title, domain,
   retrieval time, text, and links (`official-page.ts:100-113`). It drops
   `publisherName`, `publishedAt`, `declaredOriginUrl`, `httpStatus`, and
   `contentType`. `persist.ts` therefore receives no ownership metadata
   (`persist.ts:448-456`), and automatic runs get `authority='unknown'`. This is
   fail-closed and safe, but it also means no automated source can become
   public today.

### 2.6 Publisher-level independence

**PARTIAL.**

What works:

- Publisher identity precedence is explicit override, then normalized publisher
  name, then registrable domain (eTLD+1), else `null`
  (`independence.ts:103-122`). Overrides are currently empty
  (`independence.ts:26`).
- Unknown identity returns `status='unknown'`, `group=null`, and never counts
  (`independence.ts:134-145`); unit test covers it
  (`independence.test.mjs:83-100`).
- A declared origin yields `syndicated_copy` and inherits the origin group
  (`independence.ts:151-159`).
- A copy cluster owned by a different publisher yields `mirror`
  (`independence.ts:160-170`).
- Distinct groups count only independent sources
  (`independence.ts:180-195`).
- Integration test D persists one source and asserts `independent` with a group
  (`provenance.integration.test.mjs:493-499`).

Defects:

1. **Independence resets on a normal re-fetch.** When the same document hash is
   seen again, `recordDocument` returns `clusterPublisherKeys: []` and all three
   duplicate IDs `null` (`repository.ts:148-169`). `persist.ts` builds
   `copyCluster` only when one of those IDs is truthy (`persist.ts:473-486`), so
   the assignment falls through to `independent`. A source previously stored as
   `mirror` or `syndicated_copy` is overwritten to `independent`
   (`repository.ts:363-378`, `persist.ts:493-510`). That is false corroboration
   material. It does not surface today because nothing aggregates independence,
   but it is the highest-priority provenance defect.
2. **Cluster publisher selection is arbitrary.** `assignIndependence` sorts the
   cluster's publisher keys and takes the first (`independence.ts:160-170`). If a
   cluster contains several publishers, the lexicographically first one defines
   the group. Depending on ingest order, the original publisher may be labeled
   the mirror or the copy may be labeled the origin. Unit tests use a
   single-key cluster only (`independence.test.mjs:60-100`), so this is untested.
3. **Corroboration counting is not wired.** `countsTowardCorroboration` and
   `distinctIndependenceGroups` exist (`independence.ts:180-195`) but are called
   only from tests (`independence.test.mjs:49,91`). No production path computes
   a corroboration count. The report correctly lists reconciliation as future
   work; the gap is that the claim "publisher-level independence" is only a
   per-source label today.
4. **No persisted copy-cluster deduplication across runs.** The cluster is
   derived during insert from recently retrieved documents (up to 100,
   `repository.ts:190-211`) and is not recomputed for an existing document. A
   late-arriving copy that is inserted before its origin can define the cluster
   group. There is no post-hoc cluster merge.

---

## 3. Privacy and reuse policies

### 3.1 Complete read/write inventory

**Writes** (all provenance tables are only touched by the provenance repository
and the pipeline; no route writes them):

- `recordCandidateDiscovery` — `repository.ts:51-108`.
- `recordDocument` — `repository.ts:128-312` (document, fingerprint, copy
  cluster).
- `recordSourceEvent` — `repository.ts:314-341` (insert-only).
- `updateSourceProvenance` — `repository.ts:363-381`.
- `persistClaimsForDocument` — `repository.ts:466-540`.
- `recordIdentityDecision` — `repository.ts:542-606`.
- Pipeline callers: `persist.ts:165-732` and `job-runner.ts:349-350,381-425`.
- Schema probe: `provenanceSchemaReady` — `repository.ts:38-49`.

**Reads exposed to users:**

- `getOpportunityDetail` — source/evidence projection only
  (`domain.ts:257-350`).
- `buildOpportunityViews` / list / upcoming — opportunity scalars only
  (`domain.ts:220-235,350-400`).
- `getRunView` — opportunity views plus per-source candidate counts
  (`run-view.ts:88-129`); it does not read `source_documents`,
  `candidate_discoveries`, `fact_claims`, `source_events`, or
  `opportunity_identity_decisions`.
- The only route file is `routes/opportunity-ai.ts`; no admin/debug endpoint
  exposes provenance tables.

This matches the design intent that queries, snippets, raw metadata, and private
documents are not returned (`docs/PHASE_2_4_ARCHITECTURE.md:1198`).

### 3.2 `public` / `run_private` enforcement in SQL

**PASS.**

`getOpportunityDetail` builds the owner predicate in SQL:

```sql
exists (
  select 1
  from research_run_opportunities
  join agent_runs on agent_runs.id = research_run_opportunities.run_id
  where research_run_opportunities.source_id = opportunity_sources.id
    and research_run_opportunities.opportunity_id = opportunity_sources.opportunity_id
    and agent_runs.user_id = $userId
)
```

(`domain.ts:262-269`). The source query then selects
`visibility = 'public' OR ownerLink` (`domain.ts:281-298`). If 0003 is absent,
the legacy branch selects `source_role = 'official' OR ownerLink` and assigns a
synthetic `run_private`/`quote_only` policy (`domain.ts:290-300`).

Evidence is then selected only through those accessible source IDs, plus the
legacy NULL-source branch matched by an accessible source URL
(`domain.ts:312-323`). This is not a "select all evidence then filter in
TypeScript" path; the SQL restricts by accessible IDs first, matching the
architecture requirement (`docs/PHASE_2_4_ARCHITECTURE.md:1221`). The JS filter
at `domain.ts:324-331` only removes `link_only` content from the already
restricted set.

Cross-user coverage:

- Integration test E creates owner, other user, public source, link-only source,
  and private source; it asserts the other user sees only public/link-only
  sources and never private evidence, and that the serialized JSON contains no
  private value, URL, query, or snippet (`provenance.integration.test.mjs:508-623`).
- Isolation test B asserts a stranger gets `isOpportunityVisible=false`, zero
  sources, and zero evidence for a direct ID (`isolation.integration.test.mjs:118-176`).
- Isolation tests A/C assert no run mixing and no result leakage between users
  (`isolation.integration.test.mjs:54-116,178-232`).

### 3.3 Leak analysis per endpoint

| Endpoint / projection | What it returns | Provenance fields | Verdict |
|---|---|---|---|
| `GET /opportunity-ai/opportunities/:id` (`routes/opportunity-ai.ts:223-228`) | `getOpportunityDetail` after `isOpportunityVisible` and Zod parse | sources (id,url,title,domain,type,role,retrievedAt), evidence (id,field,value,sourceUrl,sourceTitle,sourceType,retrievedAt,confidence,quote,evidenceStatus), requirements, eligibility | No visibility/reuse/document/claim/authority/independence fields. PASS for current data. |
| Run view (`run-view.ts:88-129`) | opportunity views + candidate counts by source | none | Owner-scoped at `run-view.ts:58,68`. No URLs/queries/snippets. PASS. |
| List / upcoming (`domain.ts:350-400`) | opportunity scalars | none | `visibleOpportunityCondition` filters by run link or save. PASS. |
| Save/match/plan/task routes (`routes/opportunity-ai.ts:378-452`) | opportunity/task scalars | none | `isOpportunityVisible` gate. PASS. |

Zod parsing does not strip fields by itself; it validates the shape. The
projection is what excludes internal fields, so the security does not rely on
serialization. Test E asserts absence on the raw object, not only on the JSON
string (`provenance.integration.test.mjs:596-610`), which is stronger.

Latent risk (not currently exploitable):

- `toOpportunityView` returns `opportunity.officialUrl` and
  `opportunity.description` (`domain.ts:184-217`). The pipeline sets
  `officialUrl` to the fetched page URL and `description` to the first 1,200
  characters of the page (`persist.ts:173,211`). If opportunity-level visibility
  ever becomes public independently of source visibility, a `run_private`
  source's URL and a page excerpt would be exposed through the opportunity
  object. Today `visibleOpportunityCondition` restricts opportunities to run
  owners and users who saved them (`domain.ts:160-175`), so this is latent.
- The run view's `persistedCount` and `candidateCount` are derived from
  `research_candidates` (`run-view.ts:99-129`), not from private discovery
  records, so they do not leak queries or URLs. They may understate discoveries
  as noted in §2.1.

### 3.4 `link_only` vs `quote_only` vs `excerpt`

**`link_only` works separately: PASS. Policy split: PARTIAL.**

- `link_only` withholds evidence content for every caller, including the owner;
  only source attribution and URL remain (`domain.ts:324-331`). Test E asserts
  `link_only` evidence is absent even for the owner
  (`provenance.integration.test.mjs:596-601`).
- `quote_only` and `excerpt` are identical in behavior. The only filter is
  `policy !== 'link_only'` (`domain.ts:330`). Both return the full evidence
  `value` (the description excerpt, up to 1,200 characters, `persist.ts:173`)
  and the stored `quote` (up to 480 characters, `research-source.ts:421-426`).
- There is no separate "excerpt" column or length cap. The architecture defines
  `quote_only` as the default and `excerpt` as a distinct policy
  (`docs/PHASE_2_4_ARCHITECTURE.md:1229`), but the implementation does not
  distinguish them.
- Over-exposure risk: `quote_only` currently serves up to 1,200 characters of
  page content through `value`, which is more than a quote. If a source is
  marked `excerpt`, it gets the same treatment, not a policy-specific cap. This
  is a licensing/compliance risk rather than a cross-user privacy leak, and it
  is currently limited because automatic sources are `run_private` and only the
  owner can read them.

### 3.5 Is security only frontend or response serialization?

**No.** The current path has three server-side layers:

1. Route-level `isOpportunityVisible` before reading detail
   (`routes/opportunity-ai.ts:224-228`).
2. SQL-level source/evidence restriction inside `getOpportunityDetail`
   (`domain.ts:262-323`).
3. Owner-scoped run queries (`run-view.ts:58,68`) and save/plan gates.

Test E exercises the SQL restriction directly against real PostgreSQL. It does
not go through the HTTP route or Zod, so the route-level check is covered by
static review and isolation tests, not by an HTTP test.

Residual risks:

- `link_only` is a JavaScript post-filter, not a SQL predicate. A future query
  that reads `evidence_records` without this filter would serve `link_only`
  content.
- There is no RLS; any new SQL consumer must reproduce the predicate.
- There are no DB triggers; a direct database writer can update/delete documents,
  claims, and events.

These are deliberate Phase 2.6 compromises, documented in report limitations
4 and 5.

---

## 4. Known limitations — concrete answers

### A. Legacy role CHECK does not allow `secondary` and `corroborating`

**What is blocked?**

The live constraint is
`CHECK (source_role IN ('discovery','official','supporting')) NOT VALID`
(`0001_phase1_isolation.sql:108-112`; confirmed in the disposable database).
The TypeScript contract allows
`"discovery" | "official" | "secondary" | "corroborating"`
(`persist.ts:83`). If a caller passes `provenance.sourceRole = "secondary"` or
`"corroborating"`, `updateSourceProvenance` writes it
(`repository.ts:363-378`) and PostgreSQL rejects the row, aborting the
persistence transaction. No production code currently writes those values
(a grep finds them only in the migration and the type), so there is no current
failure.

**Can it cause incorrect classification?**

Not today, because the pipeline always starts sources as `discovery`
(`persist.ts:230-238`) and only a caller can request another role. It does block
the architecture's future ability to represent corroborating/secondary sources.
Because the failure is a hard database error rather than a silent downgrade, it
is fail-loud, not misclassification.

**Is a separate additive CHECK change needed?**

Yes, but not as "another additive constraint". A second broader CHECK under a
new name would coexist with the legacy one, and the legacy one would still
reject `secondary`/`corroborating`. The fix requires a reviewed migration that
drops and replaces `opportunity_sources_role_check` (or introduces a new column
with the new vocabulary), and it must keep `supporting` valid for legacy rows.
The report's limitation 1 wording should be corrected accordingly.

### B. Automatic adapters leave sources `run_private`

**What becomes invisible?**

For another user: the source rows and evidence, because detail SQL returns only
`public` sources or sources linked to the caller's own runs
(`domain.ts:281-298`). In practice the whole opportunity is also invisible to
another user unless that user ran the discovery or saved it
(`domain.ts:160-175`), so there is no broader audience today.

For the owner: the sources and evidence are visible as `run_private`; the
limitation is that they cannot become public or be shared.

**Is the behavior safe?**

Yes, it is fail-closed. Public requires official authority
(`persist.ts:488-491`), and automatic adapters cannot supply publisher metadata
or ownership evidence (`official-page.ts:100-113`), so authority stays `unknown`
and visibility stays `run_private`. Integration test D confirms this
(`provenance.integration.test.mjs:493-499`).

**Minimal next step**

1. Extract page-level publisher identity, publication date, and declared origin
   in the official-page adapter (publisher name/legal entity, publication
   metadata, canonical origin), and pass them through `page.publisherName`,
   `page.publishedAt`, `page.declaredOriginUrl`.
2. Require page-proven ownership signals, not domain/TLD/title/adaptor
   identity, before authority can rise.
3. Implement an explicit publication policy and record a `visibility_changed`
   event on every transition (the runtime path already does this at
   `persist.ts:596-608`).
4. Decide the opportunity-level sharing rule separately; source visibility
   currently only matters to users who can already see the opportunity.

### C. `quote_only` and `excerpt` share one implementation

**What differences should exist?**

- `link_only`: attribution and URL only, no content. Implemented.
- `quote_only`: a short verbatim quote, not the full description value.
- `excerpt`: a bounded, policy-defined excerpt (length/fields), with attribution.

**What can be over-exposed?**

The API returns `value` (the description excerpt, up to 1,200 characters) and
`quote` (up to 480) for both `quote_only` and `excerpt`
(`domain.ts:335-346`, `persist.ts:173`, `research-source.ts:421-426`). A
`quote_only` source therefore exposes more than a quote, and `excerpt` has no
separate cap. This is a licensing/terms risk, not a cross-user leak.

**Can it remain until the next phase?**

Yes, conditionally:

- Keep every automated/third-party source `run_private` and do not set
  `excerpt` until the policy is implemented.
- Treat the existing `value` as an internal/owner-visible description, or trim
  it to the quote for `quote_only` in the next phase.
- Do not widen `reuse_policy` automatically; the architecture already requires
  this (`docs/PHASE_2_4_ARCHITECTURE.md:359`).

### D. No RLS and no DB triggers

**What is guaranteed now?**

- All detail source/evidence reads go through SQL predicates scoped to public
  sources or the caller's run links (`domain.ts:262-323`).
- Run views are owner-scoped (`run-view.ts:58,68`).
- Save/plan/match routes check `isOpportunityVisible` before writing or reading
  opportunity-linked data (`routes/opportunity-ai.ts:224-228,378-452`).
- Provenance writes are confined to the pipeline/repository and use
  deterministic IDs and conflict handling.

**What can bypass these checks?**

- Any new SQL consumer that queries `opportunity_sources` or
  `evidence_records` without the predicate.
- A direct database client, admin tool, compromised application credentials, or
  a future analytics/export job.
- A new query that reads evidence without the `link_only` JS filter.
- Direct `UPDATE`/`DELETE` on documents, claims, or events; there is no
  database-level append-only guard.

**Real security blocker or deliberate compromise?**

For the current single-application, single-database deployment with all
reviewed read paths going through `getOpportunityDetail`, it is a deliberate and
acceptable defense-in-depth gap, not a reachable vulnerability. It becomes a
blocker when any of the following happens: a second database consumer, public
opportunity sharing, an analytics/export path, or a compliance requirement for
database-enforced access control. The report documents this in limitations 4
and 5. The recommended next step is a visibility view (or RLS) and append-only
triggers before adding a second consumer, not an emergency fix now.

---

## 5. Tests

### 5.1 Executed during this audit

| Suite | Command | Result |
|---|---|---|
| Unit | `pnpm --filter @workspace/api-server run test:unit` | tests 126, pass 126, fail 0, skipped 0, todo 0 |
| DB integration | guarded `node --test --test-concurrency=1` over isolation + queue + provenance | tests 21, pass 21, fail 0, skipped 0, todo 0 |
| Typecheck | `pnpm run typecheck` | `tsc --build` plus api-server, opportunity-ai, mockup-sandbox, scripts all Done, no errors |

The DB run used the hardened guard: `ALLOW_TEST_DB_RESET=1`,
`TEST_EXPECTED_DB_NAME=opportunityai_test`, `REQUIRE_DB_TESTS=1`, and
`assertConnectedDatabaseMatches` against `current_database()`
(`test-db-guard.mjs:239-269`). The suite ran serially; the package script and CI
both pass `--test-concurrency=1` (`artifacts/api-server/package.json:11-13`;
`.github/workflows/ci.yml:93-104`). No test was skipped or counted as passed by
being skipped.

CI is **NOT VERIFIED as executed**: the workflow statically applies
0001/0002/0003/backfill, runs the three DB files serially, and fails on skipped
or anything other than tests 21/pass 21/skipped 0 (`.github/workflows/ci.yml:78-110`),
but it was not run on GitHub in this audit.

### 5.2 The 38 unit tests

They are pure-function tests; there are no mocks and no database. Counts:
`claims.test.mjs` 13, `authority.test.mjs` 10, `independence.test.mjs` 8,
`fingerprint.test.mjs` 7.

| File | What is genuinely asserted | Gaps / false-positive risk |
|---|---|---|
| `claims.test.mjs` | Closed vocabulary; verbatim quote; value-in-quote; locator bounds; structured-data selector resolution; normalization reproducibility; ambiguous claims carry no value; out-of-cycle becomes ambiguous; schema rejection; deterministic extraction; no season-as-deadline; URL must appear in text; normalizers. | No test for `last_confirmed_at` advancement (the behavior does not exist); no backfill validation; no persistence/idempotency in this file (covered by test C). |
| `authority.test.mjs` | Domain/title/rank/adapter cannot create ownership; official tiers require ownership/relevance/cycle/primary; syndication blocks official; directory is T3; secondary tiers require prerequisites; structured/news are never official; `evaluateFactAuthority` behavior; cycle and page-kind detection. | `publicationRecorded` is never tested as a blocking precondition, and production does not enforce it; `evaluateFactAuthority` is tested but not wired to persistence, so passing tests do not prove per-fact authority exists in the pipeline. |
| `independence.test.mjs` | Same-domain grouping; declared origin; copy-cluster mirror; same-publisher cluster stays independent; unknown identity; distinct groups count only independent sources. | Only single-key copy clusters are tested; no multi-publisher `.sort()[0]` case; no re-fetch/early-return path; no persisted mirror → independent flip test. |
| `fingerprint.test.mjs` | Normalization/whitespace; content hash stability; shingles/Jaccard; simhash Hamming distance; near-duplicate decision; deterministic cluster ID. | No persistence or cluster-merge test; no threshold edge cases against real documents. |

### 5.3 The 5 provenance integration tests

All five use real PostgreSQL through `@workspace/db` and apply the actual
migration/backfill SQL; there are no DB mocks. They are skip-gated when the
guard is absent, and CI fails on skipped.

| Test | Covers | Gaps |
|---|---|---|
| A. idempotency/preservation (`:110-223`) | Migration + backfill twice; one synthetic source/doc/claim/decision; stable counts and IDs; evidence linked to source and claim; opportunity description unchanged; `lastVerifiedAt` null; bookmark/plan/task survive. | Does not cover canonical-URL fallback; does not assert a `source_events` row for legacy public promotion; does not assert evidence value/quote preservation after backfill; one source only. |
| B. multi-provider (`:225-283`) | Two providers, same URL, one candidate, two discoveries, provider/query/rank preserved, repeated call idempotent, canonical URL stripped of UTM. | Does not test same provider/same query/different rank; does not exercise `job-runner` end-to-end; does not test run-view counts. |
| C. document/claim versions (`:285-453`) | Two document versions, two hashes, source points at v2, old claim superseded with original value preserved, `retrieved`/`content_changed`/`claim_superseded` events, description evidence linked, opportunity scalars untouched, rejected claim persisted with `rejected_at`. | v2 is asserted `official_primary` without `publishedAt`, which encodes the publication-precondition bypass; no `last_confirmed_at` re-observation assertion; no re-fetch independence test. |
| D. authority/independence (`:455-506`) | Title "Official" + adapter + public request cannot grant authority; visibility stays `run_private`; no visibility event; source is independent with a group. | One source only; no persisted mirror/syndicated source; no re-fetch; no per-fact authority. |
| E. privacy (`:508-623`) | Real SQL separation owner/other; public vs run_private vs link_only; link_only withheld from owner; private value/URL/query/snippet absent from serialized JSON; internal fields absent; `isOpportunityVisible` behavior. | Calls `getOpportunityDetail` directly, not the HTTP route or Zod; no run-view cross-user test; no list/upcoming cross-user test; no test that an inaccessible private source URL is absent from all opportunity projections (only the detail object). |

### 5.4 False positives and missing coverage

No test is tautological: assertions check concrete IDs, values, counts, and
serialized absence. However, several report claims are stronger than the tests:

- "Authority with page-level ownership prerequisites — Done": tests prove the
  function's prerequisites, not that publication is enforced or that adapters
  can supply them.
- "Immutable documents and fact claims — Done": tests prove code-level
  immutability, not database-level immutability.
- "Publisher-level independence — Done": tests prove the pure function for
  simple clusters, not the production re-fetch path or multi-publisher clusters.
- "SQL-enforced visibility — Done": test E is strong for detail access, but there
  is no HTTP-level test.
- No test covers the legacy role CHECK rejection, canonical fallback, backfill
  fact-key vocabulary, per-fact authority wiring, `last_confirmed_at`
  advancement, or supersession under null `published_at`.

### 5.5 Tests not run / blocked

| Item | Status | Reason |
|---|---|---|
| GitHub Actions workflow | NOT RUN | Not pushed/committed; static inspection only |
| Production/permanent DB migration | NOT RUN (by constraint) | Explicitly prohibited |
| Deployment/live-server smoke test | NOT RUN (by constraint) | Explicitly prohibited |
| Frontend manual testing | NOT RUN | No frontend behavior changed |
| RLS/trigger/append-only DB tests | NOT RUN | No RLS/triggers exist |
| HTTP-level route/auth test | NOT RUN | No such test exists |
| Concurrent migration under production load | NOT RUN | Would require a permanent DB / load harness |
| `psql` catalog inspection | RUN (read-only) | Through the disposable container; no writes |

---

## 6. Final assessment

### 6.1 Status per requirement

| Requirement | Status | Evidence |
|---|---|---|
| 0003 additive, transactional, no destructive DDL | PASS | `0003:8-14,24,292`; grep; backfill `:15,226` |
| Tables, FKs, indexes, CHECKs, defaults | PASS | `0003:26-244,251-290`; live catalog |
| Backfill repeat-run idempotency | PASS | deterministic IDs; `ON CONFLICT`; test A |
| No duplicate/overwritten historical rows | PASS | test A; set-based updates |
| Preservation of opportunities/evidence/bookmarks/plans/tasks/history | PASS | test A `:147-212`; static review |
| Backfill fidelity (canonical fallback, events) | PARTIAL | `backfill:18-55,214-224` vs architecture `:1319,1199` |
| Provider-separated discoveries | PASS | `candidate_discoveries` unique `:80-81`; test B |
| Run-view reflects all discoveries | PARTIAL | `run-view.ts:99-129` reads candidates |
| Document versioning | PASS (code) | `repository.ts:248-279`; test C |
| Document DB-level immutability | NOT VERIFIED | no trigger |
| Claim immutability / no deletion | PASS (code) | `repository.ts:509-534`; test C |
| Claim DB-level immutability | NOT VERIFIED | no trigger |
| Claim lifecycle/timestamps | PARTIAL | `last_confirmed_at` frozen; supersession by observed time |
| Authority assignment (document) | PARTIAL | publication not enforced; adapters cannot supply ownership |
| Per-fact authority | FAIL (not wired) | `evaluateFactAuthority` only in tests |
| Publisher independence | PARTIAL | re-fetch flip; arbitrary cluster sort |
| Corroboration counting | FAIL (not wired) | functions only in tests |
| `public` / `run_private` SQL isolation | PASS | `domain.ts:262-323`; tests E/B |
| No private leak via current endpoints | PASS | endpoint inventory; test E |
| Latent opportunity-level URL/description exposure | PARTIAL | `domain.ts:184-217`; currently owner/saved-only |
| `link_only` separation | PASS | `domain.ts:324-331`; test E |
| `quote_only` / `excerpt` distinction | PARTIAL | same implementation; `value` up to 1,200 |
| RLS / append-only triggers | FAIL by design | no RLS/triggers; documented compromise |
| 38 unit tests | PASS as executed | 126/126 overall, 0 skipped |
| 5 provenance integration tests | PASS as executed | 21/21 DB suite, 0 skipped |
| Test coverage of claimed invariants | PARTIAL | gaps listed in §5.4 |
| CI execution | NOT VERIFIED | workflow not run |
| Typecheck | PASS | four projects Done |
| No AI/reconciliation/Phase 3 | PASS | no such code/tables |

### 6.2 Critical blockers

**None in the current reachable runtime.** The system is fail-closed: automatic
sources are private, authority stays unknown without page-proven ownership, and
no corroboration or per-fact authority result is exposed. The following become
blockers before the corresponding feature is enabled:

- Enable corroboration or "verified by N sources" → fix the independence
  re-fetch flip and multi-publisher cluster selection first.
- Enable public opportunity sharing → close the latent `officialUrl` /
  `description` exposure and implement the visibility view/RLS.
- Enable per-fact verification or reconciliation → wire and enforce
  `evaluateFactAuthority`, publication preconditions, and claim timestamps.
- Allow `secondary`/`corroborating` roles → replace the legacy CHECK first.

### 6.3 High-priority issues

1. **Independence is reset to `independent` on a normal re-fetch**
   (`repository.ts:148-169`; `persist.ts:473-486,493-510`).
2. **Publication precondition is computed but not enforced**
   (`authority.ts:133,160`); test C encodes the bypass.
3. **`evidence[]` is still projected from `evidence_records`, not
   `fact_claims`** (`domain.ts:312-346`), so extracted claims are not visible;
   architecture §7.2 (`:1175`) is not implemented.
4. **Claim `last_confirmed_at` never advances** on re-observation
   (`repository.ts:480-506`), contrary to architecture `:762,789` and review
   `:129,209`.
5. **Supersession is ordered by observation time with null `published_at`**
   (`repository.ts:521`; adapters drop publication metadata), so a later-fetched
   stale page can supersede a current claim.
6. **Per-fact authority and corroboration counting are unused**
   (`authority.ts:256-277`; `independence.ts:180-195`).
7. **Copy-cluster publisher selection uses `.sort()[0]`**
   (`independence.ts:160-170`), so group ownership depends on lexical order and
   ingest order.
8. **Backfill fidelity:** no canonical-URL fallback, raw legacy `field` becomes
   `fact_key`, and legacy public promotion has no event
   (`backfill:18-55,97-137,214-224`).
9. **Legacy role CHECK blocks `secondary`/`corroborating`**
   (`0001:108-112`; 0003 skip at `:253-257`).
10. **Adapters cannot populate publication/ownership metadata**
    (`official-page.ts:100-113`), so no automated source can become public.
11. **Run-view counts come from candidates, not discoveries**
    (`run-view.ts:99-129`), understating multi-provider discoveries.
12. **Latent opportunity-level exposure** of `officialUrl`/`description`
    (`domain.ts:184-217`).
13. **Identity decisions have no unique constraint**
    (`0003:172-197`; `repository.ts:568-583`), allowing race duplicates.
14. **`link_only` is a JS filter, and `quote_only` returns up to 1,200 chars**
    (`domain.ts:324-346`).

### 6.4 Non-blocking limitations

- `detectPageKind` never returns `program_page` (`authority.ts:297-324`);
  `NEGATIVE_AUTHORITY_SIGNALS` is dead code (`authority.ts:72-80`);
  `PUBLISHER_GROUP_OVERRIDES` is empty (`independence.ts:26`).
- `source_events` type and the new `opportunity_sources` CHECKs are `NOT VALID`;
  existing rows are unchecked, new writes are checked.
- No fingerprints/published dates/events on backfilled documents.
- Test cleanup leaves content-addressed documents from some ingestion tests
  (report limitation 11).
- No HTTP-level tests; route-level auth is covered only by static review and
  domain-level tests.
- The migration is not production-ready without a reviewed lock window
  (report limitation 12).
- Report limitation 1's "new name" wording is inaccurate; a replacement is
  required.
- Backfill step 3 lacks an existing-document guard for a source with a NULL
  `document_id` (low risk).
- Supersession `superseded_at` uses wall-clock time, not `observed_at`.

### 6.5 Must fix before the next phase

If Phase 3 includes reconciliation, conflict resolution, corroboration, or
per-fact verification, the following are prerequisites:

1. Make independence stable across re-fetches and make cluster group selection
   deterministic (origin-aware, not `.sort()[0]`).
2. Enforce or explicitly waive the publication precondition in authority
   evaluation, and document the decision.
3. Wire per-fact authority and corroboration counting, or remove the unused
   functions from the "delivered" claim until they are wired.
4. Advance `last_confirmed_at` on re-observation and order supersession by
   publication/version when available, not only observation time.
5. Decide whether `evidence[]` must project `fact_claims`; if yes, implement it
   before presenting claims as verified facts.
6. Add the canonical-URL fallback and a fact-key guard to the backfill.
7. Replace the legacy role CHECK (retaining `supporting`) before writing new
   roles.
8. Add a visibility event (or an explicit documented exception) for legacy
   public promotion.
9. Add tests for the above, especially re-fetch independence, multi-publisher
   clusters, `last_confirmed_at`, null `published_at`, and the role CHECK.

### 6.6 Safe to defer

- Distinct `quote_only` / `excerpt` rendering, provided no source is marked
  `excerpt` and `run_private` remains the default. The next phase should still
  trim `quote_only` to the quote.
- RLS and append-only triggers until a second database consumer, public sharing,
  analytics/export, or a compliance requirement appears.
- Adapter publication metadata and promotion policy until publication is
  actually enabled.
- `program_page` detection, dead negative-signal constants, empty publisher
  overrides, and test cleanup residue.
- HTTP/E2E route tests, browser testing, and production migration rehearsal.
- Identity-decision unique constraint (fix when identity races become
  observable or when reconciliation starts relying on the table).

---

## Appendix A — Evidence index

Primary files reviewed:

- `lib/db/migrations/0003_phase2_6_provenance.sql`
- `lib/db/migrations/0003_phase2_6_provenance_backfill.sql`
- `lib/db/migrations/0001_phase1_isolation.sql`
- `artifacts/api-server/src/lib/provenance/repository.ts`
- `artifacts/api-server/src/lib/provenance/authority.ts`
- `artifacts/api-server/src/lib/provenance/independence.ts`
- `artifacts/api-server/src/lib/provenance/claims.ts`
- `artifacts/api-server/src/lib/provenance/fingerprint.ts`
- `artifacts/api-server/src/lib/research-engine/persist.ts`
- `artifacts/api-server/src/lib/research-engine/job-runner.ts`
- `artifacts/api-server/src/lib/research-engine/run-view.ts`
- `artifacts/api-server/src/lib/sources/official-page.ts`
- `artifacts/api-server/src/lib/domain.ts`
- `artifacts/api-server/src/routes/opportunity-ai.ts`
- `artifacts/api-server/src/lib/test-db-guard.mjs`
- `artifacts/api-server/package.json`
- `.github/workflows/ci.yml`
- The four provenance unit test files and the three DB integration test files.

Design requirements cross-checked:

- `docs/PHASE_2_4_ARCHITECTURE.md:359,367,507,762,789,1175,1198-1199,1221,1229,1319,1333`
- `docs/PHASE_2_5_REVIEW.md:129,132,209`
- `docs/PHASE_2_6_REPORT.md` sections 1-10.

## Appendix B — Audit commands

```
npx --yes pnpm@9.15.9 --filter @workspace/api-server run test:unit
# tests 126, pass 126, fail 0, skipped 0

ALLOW_TEST_DB_RESET=1 \
TEST_EXPECTED_DB_NAME=opportunityai_test \
TEST_DATABASE_URL="postgresql://oa_test:<from /tmp/oa_pg_test_password>@127.0.0.1:55432/opportunityai_test" \
REQUIRE_DB_TESTS=1 \
node --test --test-reporter=tap --test-concurrency=1 \
  src/lib/isolation.integration.test.mjs \
  src/lib/research-engine/queue.integration.test.mjs \
  src/lib/provenance.integration.test.mjs
# tests 21, pass 21, fail 0, skipped 0

npx --yes pnpm@9.15.9 run typecheck
# tsc --build + four project typechecks: all Done
```

Read-only catalog queries (no writes) confirmed the five tables, the absence of
the three deferred tables, six `fact_claims` CHECK constraints, 12 foreign keys,
the partial unique claim index, and the legacy role CHECK.

## Appendix C — Discrepancies with `PHASE_2_6_REPORT.md`

1. **Authority "Done" vs enforcement.** The report's row "Deterministic authority
   with page-level ownership prerequisites — Done" is only accurate for the
   function's ownership/relevance/cycle logic. The publication precondition is
   not enforced (`authority.ts:160`), and adapters cannot supply ownership
   (`official-page.ts:100-113`). Correct status: PARTIAL.
2. **Immutability "Done" vs database guarantees.** Documents/claims are
   immutable by code, not by the database. If the claim is scoped to code, it is
   accurate; if it implies DB enforcement, it is not. Correct status: PASS at
   code level, NOT VERIFIED at DB level.
3. **Role limitation wording.** Limitation 1 says a broader constraint can be
   added "under a new name". The code attempts the same name and skips
   (`0003:253-257`). A new name would not fix the rejection; the legacy
   constraint must be replaced. Correct the report.
4. **Independence "Done" vs re-fetch behavior.** The report describes
   publisher-level independence as done. The pure function is implemented, but
   the production re-fetch path resets a mirror/syndicated assignment to
   independent. Correct status: PARTIAL.
5. **Tests.** The reported 126 unit / 21 DB results are reproducible and were
   confirmed. CI itself remains NOT RUN.

---

## Audit conclusion

Phase 2.6 is a sound, additive, fail-closed foundation. The schema, backfill
idempotency, provider-separated discoveries, document versioning, code-level
claim immutability, and SQL detail isolation are genuinely implemented and
tested against real PostgreSQL. The main gaps are not data-loss or cross-user
leaks today; they are correctness gaps that matter once corroboration,
publication, or per-fact verification is enabled: independence instability on
re-fetch, the unenforced publication precondition, unwired per-fact authority
and corroboration counting, frozen claim `last_confirmed_at`, observation-time
supersession, and evidence not yet projected from claims. The legacy role
constraint, missing canonical fallback, and lack of RLS/triggers are documented,
non-blocking compromises with clear next steps. No critical blocker exists for
the code as currently reachable; the high-priority items above should be closed
before the next phase depends on them.
