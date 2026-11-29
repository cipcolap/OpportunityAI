# Phase 2.4 — Multi-Source Provenance and Fact-Level Evidence Architecture

**Status:** Design only. No application code, Drizzle schema, migration, database, API contract, or frontend file has been modified in this phase. Revised by Phase 2.5 clarifications (authority tiers, independence, lifecycle, extraction contract, privacy, minimum viable schema); the decision record is [docs/PHASE_2_5_REVIEW.md](PHASE_2_5_REVIEW.md).

**Scope:** Replace the current "one opportunity, one source row, one description excerpt" model with a provenance model that preserves every discovery, every source document version, every fact claim, every conflict, and every reconciliation decision, while keeping the existing public API response shape and all user data intact.

**Non-goals for this phase:** implementing the design, applying migrations, connecting to a database, auto-merging opportunities, adding an LLM extraction pipeline, adding a periodic re-verification scheduler, or starting Phase 3.

---

## 1. Current Implementation Assessment

### 1.1 What exists today

The inspected implementation is internally consistent but optimized for single-source ingestion:

| Area | Current behavior | Location |
| --- | --- | --- |
| Opportunity identity | A persisted page creates an opportunity keyed by page title, page domain as organizer, and final URL. Exact matching requires normalized title + organizer + URL; probable/possible matches create a separate opportunity with a discriminator slug. | `artifacts/api-server/src/lib/research-engine/persist.ts:65`, `:161-182`; `artifacts/api-server/src/lib/dedupe.ts:78-121` |
| Source links | One row per `(opportunity_id, url)`. `source_role` defaults to `discovery` and is hardcoded to `discovery` on write. | `lib/db/src/schema/opportunity-ai.ts:132-149`; `persist.ts:91-99` |
| Official sources | The official page adapter is used only as a fetch transport. No code assigns `sourceRole = "official"`. `getOpportunityDetail` has a filter for `sourceRole === "official"`, but nothing produces such rows. | `artifacts/api-server/src/lib/sources/official-page.ts:1-120`; `job-runner.ts:182-199`; `domain.ts:257` |
| Evidence | Exactly one evidence row is written per source: `field = "description"`, confidence `0.700`, status `source_supported`. There is no per-fact extraction and no conflict model. | `persist.ts:100-111`, `:215-237` |
| Evidence uniqueness | Enforced only by an application-level lookup on `(opportunity_id, source_url, field)`; there is no database unique constraint. First write wins; later content is ignored. | `persist.ts:215-236`; schema `:151-173` |
| Candidate discovery | `research_candidates` is unique per `(run_id, canonical_url)`. A row stores exactly one `source_key` (the first provider). | `lib/db/src/schema/opportunity-ai.ts:310-333`; `job-runner.ts:117-153` |
| Multi-provider discovery | After a candidate is persisted or classified as a directory, the worker skips it before recording anything for the current provider. A second provider returning the same canonical URL in the same run is silently dropped. | `job-runner.ts:302-315` |
| Candidate event provenance | `candidate_persisted` metadata records the provider key that processed the candidate and a hardcoded `sourceRole: "discovery"`. | `job-runner.ts:389-405` |
| Run links | One row per `(run_id, opportunity_id, source_id)` with a retrieval method, but no direct link to the provider discovery that produced it. | schema `:266-283` |
| Source documents | No document entity. `opportunity_sources` stores a single `retrieved_at`; content changes, versions, hashes, and availability transitions are not recorded. | schema `:132-149` |
| Source health | `source_registry` stores adapter definition plus last success/failure. It is operational health, not source reliability or authority. | `research-engine/health.ts:6-55`; schema `:335-350` |
| Detail API | Returns scalar opportunity fields plus `sources`, `evidence`, `requirements`, and `eligibility`. Sources visible to a user are official-role sources or sources linked to that user's own runs. | `domain.ts:244-307` |
| Frontend | Cards show scalar facts and a `Source only` badge when `availabilityStatus === "unverified"`. Detail labels `sourceRole === "official"` as "Official source" and `discovery` as "Discovery source", and renders evidence excerpts per field. | `artifacts/opportunity-ai/src/components/shared.tsx:57`; `src/pages/pages.tsx:66-70` |
| Fact→evidence links | `requirements.evidenceIds`, `eligibility.evidenceIds`, `matchResults.evidenceIds`, and `applicationTasks.sourceEvidenceIds` are opaque string arrays, not foreign keys. | schema `:175-201`, `:217-233`, `:249-263` |

### 1.2 Gap-to-requirement mapping

| Requirement | Current state | Gap |
| --- | --- | --- |
| One opportunity has multiple discovery sources | One `source_key` per candidate; second provider skipped after persistence | Provenance is lost |
| Multiple official and non-official verification sources | No official role is ever assigned | Verification is impossible |
| One source supports multiple facts | Only a `description` evidence row exists | No fact-level model |
| Per-fact source provenance | Evidence row has a source URL, but no fact key or document version | Missing |
| Conflicts preserved, never silently overwritten | Repeated evidence lookup discards later values | Missing |
| Duplicate discoveries do not destroy provenance | `if (row.status === "persisted") continue` skips recording | Missing |
| Distinguish discovery, verification, corroboration, conflict | Only a free-text `sourceType` classification exists | Missing |
| Explicit source roles and reliability | `sourceRole` exists but is always `discovery` | Missing |
| Historical evidence retained | One row per `(opportunity, URL, field)`; no versions | Missing |
| Unknown is not false and not verified | Good intent, but corroboration and verification cannot be represented | Partially met |
| Never mark verified merely because discovered | Preserved by current defaults | Must remain invariant |

### 1.3 Current invariants that must survive

1. Existing opportunity IDs, slugs, saved bookmarks, application plans, tasks, match results, and run history must not change.
2. `unknown` and `unverified` defaults must remain the default for newly discovered pages.
3. An HTTP 200 page is not evidence of eligibility, authority, or a fact.
4. The public API request/response contract must not be removed, renamed, or tightened in this design.
5. The existing user-isolation model must not weaken.
6. No migration in this design may delete or rewrite legacy rows.

### 1.4 Design constraints

- PostgreSQL 16 (`NULLS NOT DISTINCT` is available; `CREATE INDEX CONCURRENTLY` cannot run inside the migration transaction).
- Drizzle migrations are additive; new tables and nullable/defaulted columns only.
- Deterministic reconciliation: no LLM, no heuristic ranking, no hidden tie-breaker in the resolution step.
- Extraction may be rule-based first. If model-assisted extraction is added later, it must be gated, quote-bound, versioned, and unable to create a value absent from the quoted source text.

---

## 2. Proposed Data Model

### 2.1 Principles

1. **Documents are versions; sources are relationships.** A URL is not an opportunity and not a source. A retrieved page is a `source_document` version. Its attachment to an opportunity is an `opportunity_sources` row with a role, authority, and independence group.
2. **Discovery is append-only.** Every provider result is recorded in `candidate_discoveries`, including results for URLs already persisted or previously discovered.
3. **Facts are claims, not columns.** Every factual statement becomes a `fact_claims` row tied to one document and one source link, with a quote and a locator.
4. **Conflicts are first-class.** Disagreement produces `fact_conflicts` rows and is never resolved by overwriting a claim.
5. **Resolution is a projection.** `fact_resolutions` is the current deterministic view of claims per opportunity and fact key. It is updated transactionally and every change is appended to `fact_resolution_events`.
6. **Identity is a decision, not a URL.** `opportunity_identity_decisions` records why a discovery was linked, kept separate, or flagged. No automatic merge beyond exact identity.
7. **Authority and independence are separate axes.** One official source outranks many third-party pages. Two providers returning the same URL are one source, not corroboration.
8. **Unknown is a valid state.** Missing claims, ambiguous claims, and unavailable sources never become `false` or `verified`.

### 2.2 New tables

All new tables use `id text primary key` (UUID generated by the application, matching the existing schema style), `created_at` / `updated_at timestamptz not null default now()` where mutable, and `jsonb` for open metadata.

#### 2.2.1 `source_documents`

Purpose: immutable version of a retrieved document. One URL can have many documents over time (scenario E and F). Identical content retrieved twice is one version. The source's own publication date (`published_at`) is stored separately from the system's observation time (`retrieved_at`); they are never conflated.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `canonical_url` | `text not null` | Output of `canonicalizeSourceUrl` |
| `content_hash` | `text not null` | SHA-256 of normalized extracted text; legacy backfill uses `legacy:<md5>` |
| `content_fingerprint` | `text null` | Near-duplicate fingerprint (64-bit simhash of shingles over normalized text) used to cluster syndicated copies; null for legacy rows |
| `copy_cluster_id` | `text null` | Identifier of the copy cluster derived from `content_fingerprint`; documents in one cluster count as one independence unit |
| `title` | `text not null` | Extracted page title |
| `domain` | `text not null` | Hostname |
| `page_kind` | `text null` | `program_page`, `application_portal`, `official_pdf`, `faq`, `news`, `blog`, `social_post`, `directory`; a page-level classification, not authority |
| `published_at` | `timestamptz null` | Publication or last-updated date **declared by the source** (structured data, meta tags, visible byline). Null when the source does not state it; never substituted with `retrieved_at` |
| `retrieved_at` | `timestamptz not null` | First observation of this version by the system |
| `http_status` | `integer null` | Final status |
| `content_type` | `text null` | Normalized media type |
| `content_length` | `integer null` | Byte length after SSRF limits |
| `text_excerpt` | `text null` | Bounded excerpt (policy: 20,000 chars); full text is not stored in this phase |
| `extraction_version` | `text null` | Parser/extractor build identifier |
| `created_at` / `updated_at` | `timestamptz not null` | |

Constraints and indexes:

- `unique (canonical_url, content_hash)` — a version is content-addressed.
- Index `(canonical_url, retrieved_at desc)`, `(content_hash)`, `(content_fingerprint)`, `(copy_cluster_id)`, `(domain, retrieved_at desc)`.

Deletion behavior:

- Referenced by `fact_claims.document_id` with `on delete restrict`, and by `source_events.document_id`, `opportunity_sources.document_id`, `evidence_records.document_id`, `research_candidates.document_id`, and `research_run_opportunities.document_id` with `on delete set null`.
- Documents are provenance and are never cascade-deleted when an opportunity or run disappears. A separate, explicit retention job may anonymize `text_excerpt` after a policy window; it must not delete referenced identity/content hashes silently.

#### 2.2.2 `candidate_discoveries`

Purpose: append-only record that a specific provider surfaced a specific canonical URL for a specific run and query. This is the fix for scenarios A and B and for the "duplicate discoveries must not destroy provenance" requirement.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `run_id` | `text not null` | FK `agent_runs(id) on delete cascade` |
| `candidate_id` | `text null` | FK `research_candidates(id) on delete set null` |
| `source_key` | `text not null` | Provider/adapter key (`tavily`, `jasa`, ...) |
| `query` | `text null` | Search query that produced the result |
| `discovery_url` | `text not null` | URL exactly as returned by the provider |
| `canonical_url` | `text not null` | Canonical form used for identity |
| `rank` | `integer null` | Provider result position when available |
| `snippet` | `text null` | Provider snippet, bounded |
| `observed_at` | `timestamptz not null` | Discovery time |
| `raw_metadata` | `jsonb not null default '{}'` | Provider-specific metadata, no secrets |
| `created_at` | `timestamptz not null` | |

Constraints and indexes:

- `unique (run_id, source_key, canonical_url, query) nulls not distinct` — repeated identical provider/query results collapse, but different providers or different queries remain distinct. On PostgreSQL versions without `NULLS NOT DISTINCT`, use a unique index on `(run_id, source_key, canonical_url, coalesce(query, ''))`.
- Index `(run_id, source_key)`, `(candidate_id)`, `(canonical_url)`, `(observed_at)`.

Deletion behavior:

- Cascades from `agent_runs`, matching the existing run-history model.
- `candidate_id` becomes null if a candidate row is deleted.
- Rows are append-only; no updates.

Write rule: **record the discovery before the candidate status check.** The existing `if (row.status === "persisted" || row.status === "directory") continue;` at `job-runner.ts:306` must be replaced by a discovery write followed by the processing skip. The skip may still avoid re-fetching, but it must never avoid provenance.

#### 2.2.3 `source_events`

Purpose: append-only history of a source link: discovery, retrieval, role assignment, content change, unavailability, recovery, and re-verification. This is the history that answers "why is this source official now?" and "what happened when the page disappeared?"

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `source_id` | `text not null` | FK `opportunity_sources(id) on delete cascade` |
| `document_id` | `text null` | FK `source_documents(id) on delete set null` |
| `event_type` | `text not null` | `discovered`, `retrieved`, `role_assigned`, `visibility_changed`, `content_changed`, `unavailable`, `recovered`, `reverified`, `claim_superseded` |
| `role_before` | `text null` | Previous role |
| `role_after` | `text null` | New role |
| `details` | `jsonb not null default '{}'` | Reason, hashes, status codes, prior document ID |
| `occurred_at` | `timestamptz not null` | |
| `created_at` | `timestamptz not null` | |

Constraints and indexes:

- No unique constraint; events are naturally repeatable.
- Index `(source_id, occurred_at desc)`, `(event_type, occurred_at desc)`.

Deletion behavior: cascades with the source link; documents become null. Append-only.

#### 2.2.4 `fact_claims`

Purpose: one factual assertion extracted from one document attached through one source link. This is the core of per-fact provenance and scenario H.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `opportunity_id` | `text not null` | FK `opportunities(id) on delete cascade` |
| `source_id` | `text not null` | FK `opportunity_sources(id) on delete cascade` |
| `document_id` | `text not null` | FK `source_documents(id) on delete restrict` |
| `fact_key` | `text not null` | Controlled vocabulary, section 2.5 |
| `original_value` | `text null` | Verbatim value as written in the source (`"15 March 2027"`, `"€5.000"`), copied exactly from the quoted text |
| `value_text` | `text null` | Human-readable normalized display value |
| `value_json` | `jsonb null` | Structured/array value |
| `normalized_value` | `text null` | Canonical comparison form; nullable only for `ambiguous`/`rejected` claims |
| `value_hash` | `text generated always as (md5(coalesce(normalized_value, ''))) stored` | Conflict/unique key without nullable-column problems |
| `unit` | `text null` | `total`, `per_year`, `per_month`, `EUR`, `remote`, etc. |
| `currency` | `text null` | ISO 4217 when applicable |
| `quote` | `text null` | Verbatim supporting excerpt; must be an exact substring of the document excerpt. Null only when `locator` contains a machine-resolvable structured-data selector |
| `locator` | `jsonb null` | `{heading, paragraph, charStart, charEnd, selector}`; character offsets are relative to the stored excerpt |
| `confidence` | `numeric(4,3) not null` | Extractor confidence, `check (confidence >= 0 and confidence <= 1)`; internal review only, never returned by the API |
| `claim_status` | `text not null` | `stated`, `derived`, `ambiguous`, `rejected` |
| `extraction_method` | `text not null` | `structured_data`, `deterministic_rule`, `model_assisted`, `manual`, `legacy_backfill` |
| `extractor_version` | `text not null` | Code/prompt/schema version for reproducibility |
| `extraction_model` | `text null` | Model identifier when `extraction_method = 'model_assisted'` |
| `observed_at` | `timestamptz not null` | When the document version was first observed (`source_documents.retrieved_at`) |
| `extracted_at` | `timestamptz not null` | When this claim was produced by the extractor |
| `last_confirmed_at` | `timestamptz not null` | Last time the same value was observed in a document version |
| `superseded_at` | `timestamptz null` | Set when a newer document from the same source replaces this claim |
| `superseded_by_claim_id` | `text null` | Self-FK `fact_claims(id) on delete set null` |
| `rejected_at` | `timestamptz null` | Set when validation or a reviewer rejects the claim |
| `rejected_by` | `text null` | `rule` or `human` |
| `rejection_reason` | `text null` | Sanitized reason (`quote_not_verbatim`, `unsupported_inference`, `out_of_cycle`, ...) |
| `created_at` / `updated_at` | `timestamptz not null` | |

Constraints and indexes:

- Partial unique index `(document_id, source_id, fact_key, value_hash) where claim_status not in ('rejected','ambiguous')` — one live comparable claim per document/source/fact/value; contradictory text within one document remains two claims; audit and ambiguous rows may repeat.
- `check (claim_status in ('stated','derived','ambiguous','rejected'))`, `check (confidence between 0 and 1)`, `check (quote is not null or locator is not null or extraction_method = 'legacy_backfill')`.
- `check (rejected_at is null or claim_status = 'rejected')`, `check (superseded_at is null or superseded_by_claim_id is not null)`.
- Index `(opportunity_id, fact_key, observed_at desc)`, `(source_id, fact_key)`, `(document_id)`, `(superseded_at)`, `(claim_status)`, `(value_hash)`.

Deletion behavior: cascades with the opportunity or source link; restricted by documents. Superseded and rejected claims stay. No update path sets a claim to deleted.

Reliability rules:

- `confidence` is a statement about extraction certainty, not source authority. It is internal review data; the legacy compatibility `evidence` row may still carry a numeric value to satisfy the unchanged contract, but it must never be presented as a user-facing reliability score.
- `claim_status = 'ambiguous'` claims are retained as evidence but never participate in winner selection.
- `claim_status = 'rejected'` claims are retained for audit and are never eligible; rejection is a recorded decision, not a deletion.
- A claim without a quote is eligible only when `locator` contains a structured-data selector that resolves to the value in the stored document version.
- `original_value` must be a verbatim substring of `quote`; `normalized_value` must be traceable to `original_value` by a documented normalization rule. Both are validated before persistence (section 4.7).

#### 2.2.5 `fact_resolutions`

Purpose: current deterministic resolution for one opportunity and fact key. One row per `(opportunity_id, fact_key)`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `opportunity_id` | `text not null` | FK `opportunities(id) on delete cascade` |
| `fact_key` | `text not null` | |
| `status` | `text not null` | `unknown`, `single_source`, `corroborated`, `conflicted`, `verified_official`, `outdated` |
| `verification_level` | `text not null` | `none`, `discovery_only`, `third_party_supported`, `official_supported`, `official_confirmed` |
| `resolved_value_text` | `text null` | Null when `conflicted` or `unknown` |
| `resolved_value_json` | `jsonb null` | |
| `resolved_unit` | `text null` | |
| `resolved_currency` | `text null` | |
| `winning_claim_id` | `text null` | FK `fact_claims(id) on delete set null` |
| `supporting_claim_ids` | `text[] not null default '{}'` | All claims supporting the resolved value |
| `conflicting_claim_ids` | `text[] not null default '{}'` | All claims with a different current value |
| `authority_basis` | `text null` | `official_primary`, `official_secondary`, `third_party_structured`, `third_party_unverified`, `corroborated_third_party`, `none` |
| `independence_count` | `integer not null default 0` | Distinct independence groups supporting the value |
| `first_observed_at` | `timestamptz null` | |
| `last_evaluated_at` | `timestamptz not null` | Reconciliation run time |
| `last_confirmed_at` | `timestamptz null` | Latest supporting claim confirmation |
| `policy_version` | `text not null` | e.g. `fact-policy-1` |
| `created_at` / `updated_at` | `timestamptz not null` | |

Constraints and indexes:

- `unique (opportunity_id, fact_key)`.
- Index `(opportunity_id, status)`, `(status, last_evaluated_at)`.

Deletion behavior: cascades with the opportunity. The row is a projection; the authoritative history is `fact_claims` plus `fact_resolution_events`.

Supersession is recorded at the claim level (`superseded_at`, `superseded_by_claim_id`), not by deleting or renaming a resolution. A resolution moves to the new current value (with a `fact_resolution_events` row) or to `outdated`/`unknown`; the old claim and its quote remain queryable as history.

#### 2.2.6 `fact_conflicts`

Purpose: explicit, durable pairwise conflict records. A conflict is never represented by deleting or overwriting a claim.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `opportunity_id` | `text not null` | FK `opportunities(id) on delete cascade` |
| `fact_key` | `text not null` | |
| `claim_a_id` | `text not null` | FK `fact_claims(id) on delete cascade` |
| `claim_b_id` | `text not null` | FK `fact_claims(id) on delete cascade` |
| `conflict_type` | `text not null` | `date_mismatch`, `amount_mismatch`, `currency_mismatch`, `scope_mismatch`, `value_mismatch` |
| `resolution_status` | `text not null` | `open`, `resolved_by_authority`, `resolved_by_newer_official`, `superseded`, `unresolved` |
| `winning_claim_id` | `text null` | FK `fact_claims(id) on delete set null` |
| `detected_at` | `timestamptz not null` | |
| `resolved_at` | `timestamptz null` | |
| `policy_version` | `text not null` | |
| `details` | `jsonb not null default '{}'` | Values, authority tiers, reason |

Constraints and indexes:

- `unique (claim_a_id, claim_b_id, conflict_type)` with the application ordering pairs canonically (`claim_a_id < claim_b_id`) to avoid mirrored duplicates.
- Index `(opportunity_id, fact_key, resolution_status)`, `(detected_at)`.

Deletion behavior: cascades with the opportunity or the claims. Closure is an update to `resolution_status`, `winning_claim_id`, and `resolved_at`; the row is never deleted to "hide" a conflict.

#### 2.2.7 `fact_resolution_events`

Purpose: append-only history of resolution state changes, supporting auditability and scenario E/F.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `opportunity_id` | `text not null` | FK `opportunities(id) on delete cascade` |
| `fact_key` | `text not null` | |
| `previous_status` | `text null` | |
| `new_status` | `text not null` | |
| `previous_winning_claim_id` | `text null` | FK `fact_claims(id) on delete set null` |
| `new_winning_claim_id` | `text null` | FK `fact_claims(id) on delete set null` |
| `conflict_ids` | `text[] not null default '{}'` | |
| `reason` | `text not null` | `new_claim`, `official_supersedes`, `source_unavailable`, `reverified`, `corroboration_added`, `conflict_detected`, `conflict_resolved` |
| `policy_version` | `text not null` | |
| `created_at` | `timestamptz not null` | |

Indexes: `(opportunity_id, fact_key, created_at desc)`. Append-only; cascades with the opportunity.

#### 2.2.8 `opportunity_identity_decisions`

Purpose: record every identity/dedupe decision without treating URL as the identity, and without destroying either record when uncertain.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` | PK |
| `run_id` | `text null` | FK `agent_runs(id) on delete set null` |
| `candidate_id` | `text null` | FK `research_candidates(id) on delete set null` |
| `source_key` | `text null` | Provider that surfaced the discovery |
| `discovery_url` | `text null` | Raw URL |
| `canonical_url` | `text not null` | |
| `matched_opportunity_id` | `text null` | FK `opportunities(id) on delete set null` |
| `created_opportunity_id` | `text null` | FK `opportunities(id) on delete set null` |
| `decision` | `text not null` | `created_new`, `linked_exact_url`, `linked_exact_identity`, `probable_pending`, `possible_pending`, `manual_merge`, `manual_split` |
| `signals` | `jsonb not null default '{}'` | Snapshot of normalized title/organizer/URL flags and edition signals |
| `normalized_title` | `text null` | Snapshot |
| `normalized_organizer` | `text null` | Snapshot |
| `decided_by` | `text not null` | `rule`, `human` |
| `policy_version` | `text not null` | |
| `decided_at` | `timestamptz not null` | |

Indexes: `(created_opportunity_id)`, `(matched_opportunity_id)`, `(canonical_url)`, `(decided_at)`. Append-only. Future human merges are represented by a new `manual_merge` decision plus a separate, reviewed data-migration job; this phase does not merge.

### 2.3 Evolution of existing tables

All alterations are additive and nullable or defaulted.

#### `opportunities`

| Addition | Type / default | Purpose |
| --- | --- | --- |
| `provenance_status` | `text not null default 'discovery_only'` | Coarse projection: `discovery_only`, `third_party_supported`, `official_supported`, `official_confirmed` |
| `last_reconciled_at` | `timestamptz null` | When reconciliation last ran for this opportunity |

Not added in this phase: `merged_into_opportunity_id`, physical merge, or any change to `official_url` uniqueness. `official_url` remains the URL of the first persisted page for backward compatibility, but it is no longer treated as identity. Multiple official URLs are represented by multiple `opportunity_sources` rows.

Existing scalar fields keep their semantics:

- `deadline`, `cost_amount`, `cost_currency`, `is_free`, `age_min`, `age_max`, `application_url`, `countries`, `fields`, `languages` are projected **only** from resolutions at `verification_level >= official_supported`, except for legacy rows already populated by earlier phases.
- `eligibility_status` and `availability_status` are never upgraded by discovery or third-party corroboration.
- `last_verified_at` is set only from `fact_resolutions.last_confirmed_at` for official claims, never from ingestion time.

#### `opportunity_sources`

| Addition | Type / default | Purpose |
| --- | --- | --- |
| `document_id` | `text null` FK `source_documents(id) on delete set null` | Most recent document version |
| `authority` | `text not null default 'unknown'` | `official_primary` (T0), `official_secondary` (T1), `third_party_structured` (T2), `third_party_unverified` (T3), `unknown`; assigned per source document, never per domain alone (section 2.4) |
| `authority_reason` | `text null` | Machine-readable rule ID that assigned the current authority (e.g. `organizer_domain_allowlist`, `linked_from_primary`, `institutional_publisher`) |
| `independence_group` | `text null` | Publisher identity used for corroboration counting (section 2.4). Null when publisher identity cannot be established |
| `independence_status` | `text not null default 'unknown'` | `independent`, `mirror`, `syndicated_copy`, `unknown`; only `independent` counts toward corroboration |
| `independence_basis` | `text null` | `publisher_metadata`, `registrable_domain`, `copy_cluster`, `canonical_origin`, `config_group` |
| `reuse_policy` | `text not null default 'quote_only'` | `link_only`, `quote_only`, `excerpt`; caps what may be displayed publicly and is never widened automatically |
| `first_seen_at` | `timestamptz null` | Backfilled from `retrieved_at` |
| `last_seen_at` | `timestamptz null` | Last successful retrieval |
| `last_confirmed_at` | `timestamptz null` | Last retrieval whose content hash matched a current claim |
| `is_active` | `boolean not null default true` | False after an authoritative unavailable signal |
| `unavailable_at` | `timestamptz null` | |
| `unavailable_reason` | `text null` | Sanitized reason |
| `role_reason` | `text null` | Why the role was assigned |
| `visibility` | `text not null default 'run_private'` | `public` for official/secondary provenance intended for all viewers; `run_private` for discovery results owned by the requesting user |

Existing `source_role` gains the vocabulary `discovery`, `official`, `secondary`, `corroborating`; existing rows remain `discovery`. A `NOT VALID` check can be added for new rows without scanning or failing legacy data. `source_type` remains the page classification (`directory`, `program_candidate`, `secondary_source`, `search_result`) and is not overloaded to mean authority.

Unique `(opportunity_id, url)` stays. Different URLs for the same opportunity are separate source rows. The same URL discovered by two providers is one source row with two `candidate_discoveries` rows and two `source_events` rows.

#### `evidence_records`

| Addition | Type / default | Purpose |
| --- | --- | --- |
| `document_id` | `text null` FK `source_documents(id) on delete set null` | Version backing the excerpt |
| `fact_claim_id` | `text null` FK `fact_claims(id) on delete set null` | Claim projection |

Add a non-unique index on `fact_claim_id`. Keep the table and all rows. New pipeline writes a compatibility evidence row for every claim used in requirements, eligibility, match factors, or plan tasks, so existing `evidenceIds` arrays continue to reference `evidence_records.id` and the public response shape remains valid. Legacy duplicate evidence rows may share one claim after backfill; a unique index would fail on such data, so it is deliberately not added. `evidence_records` becomes a compatibility projection, not the source of truth.

#### `research_candidates`

| Addition | Type / default | Purpose |
| --- | --- | --- |
| `document_id` | `text null` FK `source_documents(id) on delete set null` | Last document retrieved for this candidate |
| `extraction_status` | `text not null default 'pending'` | `pending`, `extracted`, `no_facts`, `failed`, `skipped` |
| `last_processed_at` | `timestamptz null` | |

`source_key` remains the first provider for backward compatibility; `candidate_discoveries` is authoritative for all providers. The unique `(run_id, canonical_url)` stays, so one run still has one work item per canonical URL while provenance records all providers.

#### `research_run_opportunities`

| Addition | Type / default | Purpose |
| --- | --- | --- |
| `candidate_id` | `text null` FK `research_candidates(id) on delete set null` | Exact work item |
| `discovery_id` | `text null` FK `candidate_discoveries(id) on delete set null` | Exact provider discovery |
| `document_id` | `text null` FK `source_documents(id) on delete set null` | Document used |
| `source_key` | `text null` | Provider/retrieval route for this link |

Unique `(run_id, opportunity_id, source_id)` stays. If the same run reaches the same opportunity through two providers, the discovery table preserves both; the run link may point at the latest or at each provider depending on the source row. The design recommends one link per `(run, opportunity, source)` and keeping `discovery_id` on the first link; `candidate_discoveries` remains the complete provider history.

#### `source_registry`

No authority change. `source_registry` remains adapter definition plus operational health. Authority is a property of the document/relationship, not the registry, because the same search provider can return an official page or a blog. A later optional `publisher_group` column could support independence grouping, but it is not required for the first implementation.

### 2.4 Source roles, authority, and independence

These are three different concepts and must not collapse into one string:

| Concept | Values | Meaning |
| --- | --- | --- |
| Role (relationship) | `discovery`, `official`, `secondary`, `corroborating` | Why the source is attached to this opportunity |
| Authority (evidential weight) | `official_primary`, `official_secondary`, `third_party_structured`, `third_party_unverified`, `unknown` | How much weight a claim from this source receives |
| Independence | `independence_group` | Whether two sources are genuinely separate for corroboration |

Authority is assigned **per source document and per fact context**. A domain is a signal, never a verdict: the same organizer domain can publish a current program page, an archived prior-edition page, an unrelated event, and a staff blog post. Only the first can be `official_primary`, and even it is authoritative only for facts it actually states.

Concretely: authority is evaluated against a specific `source_documents` version; `opportunity_sources.authority` stores the current assignment for the current version. When a new version changes authority, the previous version's claims are superseded as same-source claims, so eligible claims use the current link assignment; `source_events` preserves every prior evaluation for audit. A claim does not carry its own authority column; reconciliation records the tier used in `fact_resolution_events` and `fact_conflicts.details`.

#### 2.4.1 Preconditions for any non-`unknown` authority

All five must hold before a tier is assigned:

1. **Ownership is established** from page-level evidence, not the hostname alone: structured-data `publisher`/`organization`, site footer legal entity, byline with an organizational affiliation, or a verified cross-link from an already `official_primary` page in the same opportunity. A configured organizer-domain allowlist can confirm ownership; an unlisted `.gov`/`.edu`/`.org` domain proves nothing by itself.
2. **Relevance is established**: the page is about this opportunity (identity signals in section 5), not a directory listing, category page, or an unrelated program from the same publisher.
3. **Program cycle is established**: the page addresses the current cycle/year, or the program is explicitly undated/always-open. A page for a prior edition can support historical claims but cannot supply a current deadline, cost, or availability.
4. **Publication freshness is recorded**: `source_documents.published_at` when the source declares it. A stale page never outranks a newer official page for the same fact.
5. **The fact is explicitly supported**: the page text (or structured data) states the fact. Authority does not transfer to facts the page does not state, and authority never licenses inference.

If any precondition is missing, the source stays `unknown` (or `third_party_unverified` when it is clearly third-party). It never supplies official weight; it can participate only as a non-official claim when independence is separately established.

#### 2.4.2 Deterministic tier assignment

Evaluate in order; the first rule that matches wins. The rule ID is stored in `opportunity_sources.authority_reason` and in `source_events.details`.

| Tier | Rule ID | Deterministic criteria |
| --- | --- | --- |
| **T0 `official_primary`** | `organizer_primary_page` | Ownership established **and** the page is the organizer's primary program page for this opportunity (linked as the canonical program page from the organizer root/allowlisted domain, or is the organizer root program page) **and** current cycle **and** not a directory/listing. |
| **T1 `official_secondary`** | `organizer_secondary_property` | Ownership established **and** the page is an organizer-controlled secondary property: official application portal, official PDF, official subdomain, official FAQ. Not the primary program page. |
| **T1 `official_secondary`** | `institutional_publisher` | The publisher institution (government body, university, public funder) **owns, funds, or administers** this program, proven by structured data/footer plus a program-administering statement on the page; current cycle or undated. Not merely a university that lists someone else's program. |
| **T1 `official_secondary`** | `affiliated_partner` | A partner organization explicitly named on the T0 page or in structured data as administrator/co-organizer, and the partner page itself identifies that role. A partner that merely advertises the program is not T1. |
| **T2 `third_party_structured`** | `structured_database` | Independent opportunity database or aggregator with structured data (schema.org/JSON-LD) **and** a visible editorial/update process, not proven organizer-controlled. |
| **T2 `third_party_structured`** | `established_news` | Reputable news article with named byline, publication date, and an editorial organization; reports the fact rather than syndicating a press release verbatim. |
| **T3 `third_party_unverified`** | `unverified_secondary` | Blogs, social media posts, forums, unverified aggregators, directories, search snippets, and any page failing the preconditions but not clearly fraudulent. |
| **`unknown`** | `insufficient_signals` | Ownership, relevance, or cycle cannot be established; publisher identity missing; conflicting ownership signals. |

Publisher-kind mapping (the list this phase was asked to settle):

| Publisher kind | Typical tier | Condition that changes it |
| --- | --- | --- |
| Official organizer website | T0 | Only the primary program page; other pages on the same domain are T1 or T3 depending on role |
| Government or university website | T1 | Only when the institution owns/funds/administers the program; otherwise T3 for a listing of someone else's program, T2 if a structured database |
| Official program application portal | T1 | T0 only if it is also the primary program page; a portal alone is secondary |
| Recognized partner organization | T1 | Only with an explicit administrator/co-organizer role; advertising-only partner is T2/T3 |
| Independent educational/opportunity database | T2 | T3 without structured data or editorial process |
| News article | T2 | T3 for syndicated copies, uncredited content, or opinion pieces |
| Social media post | T3 | Never higher; may corroborate only if independence is established |
| Search-engine result / aggregator snippet | T3 | The snippet is discovery metadata, not evidence; the fetched page is tiered on its own |

#### 2.4.3 Negative rules (never sufficient for official authority)

- Being fetched by the official-page adapter (it fetches arbitrary URLs).
- Being ranked first by a search provider.
- The word "official" in the title, meta tags, or URL.
- A `.gov`, `.edu`, `.org`, or `https` scheme.
- Having an application form or a donate button.
- A link from a directory or from another third-party page.
- A page that merely repeats a press release without ownership evidence.

#### 2.4.4 Demotion and re-evaluation

- Authority is attached to a document version. A newer version from the same source is re-evaluated; it can be promoted or demoted.
- Every change writes `source_events` (`role_assigned` with `role_before`, `role_after`, and the rule ID) and triggers reconciliation.
- If ownership evidence later disappears (domain sold, page moved to a third-party host, archive copy), demote to `unknown`/`third_party_unverified`; never keep T0 silently.
- A human override is a `manual` decision with a reason and actor; it is an event, not an in-place edit.

#### 2.4.5 Independence

Independence is a property of the **publisher**, established separately from authority. Two pages can both be T2 and still be one independence unit.

`independence_group` is assigned deterministically:

1. Prefer publisher identity: structured-data `publisher.name`/`organization`, byline affiliation, or footer legal entity, normalized to a stable publisher key.
2. Otherwise use the registrable domain (eTLD+1).
3. Override with a versioned publisher-group config when one company operates several domains (config changes bump `policy_version`).
4. If none can be established, leave `independence_group = null` and `independence_status = 'unknown'`; an unknown publisher **never** counts as corroboration.

Copy and syndication detection, in order:

1. **Exact copy:** identical `content_hash` (normalized text) → same copy cluster.
2. **Near duplicate:** `content_fingerprint` similarity at or above the policy threshold (initial proposal: 5-gram shingle Jaccard ≥ 0.90, or simhash Hamming distance ≤ 3) → same copy cluster. The threshold is policy-versioned.
3. **Declared origin:** `rel=canonical`, "originally published by", a named wire service, or a press-release template marker → all members are `syndicated_copy` of the origin.
4. **Cross-domain mirror:** identical content under different domains with no independent byline → `mirror`.

Rules:

- Documents in one copy cluster are **one independence unit**, regardless of domain or provider.
- A syndicated copy inherits the origin's publisher group and is never counted on its own.
- T0 and T1 from the same organizer are one authority family, not independent corroboration.
- Two `candidate_discoveries` rows for the same canonical URL are one source, not two.
- Corroboration counts only sources with `independence_status = 'independent'` and distinct non-null `independence_group` values; provider keys never count.
- **Independence can change.** New evidence (a discovered canonical link, byline, or matching fingerprint) can merge or split groups. The change writes `source_events` (`independence_updated` with before/after group and basis) and triggers reconciliation; a resolution that loses corroboration is downgraded with a `fact_resolution_events` row. Nothing is silently recounted.

Uncertainty is explicit: `independence_status = 'unknown'` and `independence_group = null` mean "not established", which is never treated as independent and never displayed as corroboration.

Visibility is a separate axis: a source can be authoritative but still `run_private` until an authority transition marks it public. It is never inferred from `sourceType`, provider key, ranking, or the fact that a claim was extracted.

### 2.5 Fact vocabulary and normalization

`fact_key` is a controlled vocabulary. Initial set:

| Fact key | Value shape | Normalization |
| --- | --- | --- |
| `description` | text | Whitespace-collapsed excerpt |
| `deadline` | `{date, time?, timezone?, qualifier}` | ISO date or `rolling` / `unknown`; timezone preserved |
| `application.url` | URI | Canonical URL; no tracking params |
| `official.url` | URI | Canonical URL |
| `cost.is_free` | boolean | Only from explicit text/structured field |
| `cost.amount_total` | decimal + currency | Total program cost |
| `cost.amount_per_year` | decimal + currency | Annual cost |
| `cost.amount_per_month` | decimal + currency | Monthly cost |
| `cost.currency` | ISO 4217 | Uppercase; never converts between currencies |
| `eligibility.age_min` / `eligibility.age_max` | integer | Whole years |
| `eligibility.countries` | string[] | Normalized country names/ISO codes as sets |
| `eligibility.fields` | string[] | Normalized lowercase sets |
| `eligibility.languages` | string[] | Normalized lowercase sets |
| `eligibility.education` | text | Controlled level when stated |
| `location.countries` | string[] | Set |
| `location.city` | text | Trimmed |
| `location.mode` | `on_site`, `remote`, `hybrid` | Enum |
| `organizer.name` | text | Display string |
| `organizer.website` | URI | Canonical URL |
| `requirements` | text[] | One claim per explicit requirement, key `requirements.<slug>` |

Rules:

- A fact key is never invented to fit a source sentence. If a sentence does not map to the vocabulary, it stays in `description` or is not stored as a fact.
- `normalized_value` is what conflict comparison uses. `value_text` is what humans read.
- Arrays are compared as sets after normalization; order is not significant.
- Dates with different timezones are not silently converted if the source did not state a timezone; they remain ambiguous/conflicted.
- Currency conversion is not performed. Different currencies for the same amount basis are a `currency_mismatch` conflict, not a numeric comparison.
- `unknown` is represented by absence of a claim plus a resolution row with `status = 'unknown'`; it is never represented by an empty string or `false`.

### 2.6 Deletion and retention

| Table | Cascade source | Historical retention |
| --- | --- | --- |
| `source_documents` | None from opportunities/runs | Retained; explicit retention job only |
| `candidate_discoveries` | `agent_runs` | Follows existing run-history deletion |
| `source_events` | `opportunity_sources` / opportunity | Retained until the opportunity is deleted |
| `fact_claims` | Opportunity or source link | Superseded claims retained |
| `fact_resolutions` | Opportunity | Current projection only |
| `fact_conflicts` | Opportunity or claims | Closed conflicts retained |
| `fact_resolution_events` | Opportunity | Append-only |
| `opportunity_identity_decisions` | Opportunity via `on delete set null` for references | Retained as decision history; run deletion nulls `run_id` |

Notes:

- Deleting an `agent_run` retains source documents, source links, claims, conflicts, and resolutions that are not owned by the run; only `candidate_discoveries` and run links follow the existing run-history cascade. This matches the current behavior for run links and preserves opportunity evidence.
- No existing FK on `saved_opportunities`, `application_plans`, `application_tasks`, `match_results`, or `research_run_opportunities` changes. No opportunity is deleted or re-keyed by this design.

### 2.7 Why new tables instead of rewriting `evidence_records`

`evidence_records` is exposed in the API and referenced by several `text[]` columns. Reusing it as the claim table would require making `source_url`, `source_title`, `source_type`, `retrieved_at`, `confidence`, and `evidence_status` change meaning, adding nullable document/claim/authority columns, and migrating every reader at once. That is not additive and would violate the backward-compatibility constraint.

Keeping `evidence_records` as a compatibility projection:

- preserves every existing row and API response,
- lets `evidenceIds` continue to reference stable IDs,
- allows the new claim model to carry the richer semantics,
- makes rollback a matter of switching reads back, not rebuilding data.

---

## 3. Mermaid ERD

```mermaid
erDiagram
  opportunities ||--o{ opportunity_sources : "attaches sources"
  opportunities ||--o{ fact_claims : "has claims"
  opportunities ||--o{ fact_resolutions : "has current resolutions"
  opportunities ||--o{ fact_conflicts : "has conflicts"
  opportunities ||--o{ fact_resolution_events : "has resolution history"
  opportunities ||--o{ research_run_opportunities : "appears in runs"
  opportunities ||--o{ opportunity_identity_decisions : "created or matched"

  opportunity_sources ||--o{ source_events : "has events"
  opportunity_sources ||--o{ fact_claims : "supports claims"
  opportunity_sources }o--o| source_documents : "current document"

  source_documents ||--o{ fact_claims : "versions claims"
  source_documents ||--o{ source_events : "referenced by"
  source_documents ||--o{ evidence_records : "backs legacy evidence"

  fact_claims }o--o{ fact_conflicts : "participates (claim A/B)"
  fact_claims ||--o| fact_resolutions : "winning claim"
  fact_claims ||--o{ evidence_records : "compatibility projection"

  agent_runs ||--o{ candidate_discoveries : "records discoveries"
  agent_runs ||--o{ research_candidates : "has candidates"
  agent_runs ||--o{ research_run_opportunities : "links results"
  research_candidates ||--o{ candidate_discoveries : "groups provider results"
  research_candidates ||--o{ research_run_opportunities : "originates"

  opportunities {
    text id PK
    text title
    text organizer_name
    text official_url
    text availability_status
    text eligibility_status
    timestamptz last_verified_at
    text provenance_status
    timestamptz last_reconciled_at
  }
  opportunity_sources {
    text id PK
    text opportunity_id FK
    text url
    text source_type
    text source_role
    text authority
    text authority_reason
    text independence_group
    text independence_status
    text independence_basis
    text reuse_policy
    text visibility
    text document_id FK
    boolean is_active
    timestamptz last_confirmed_at
  }
  source_documents {
    text id PK
    text canonical_url
    text content_hash
    text content_fingerprint
    text copy_cluster_id
    text domain
    text page_kind
    timestamptz published_at
    timestamptz retrieved_at
    text text_excerpt
  }
  candidate_discoveries {
    text id PK
    text run_id FK
    text candidate_id FK
    text source_key
    text query
    text canonical_url
    timestamptz observed_at
  }
  source_events {
    text id PK
    text source_id FK
    text document_id FK
    text event_type
    jsonb details
    timestamptz occurred_at
  }
  fact_claims {
    text id PK
    text opportunity_id FK
    text source_id FK
    text document_id FK
    text fact_key
    text original_value
    text normalized_value
    text claim_status
    text extraction_method
    text extractor_version
    numeric confidence
    jsonb locator
    timestamptz observed_at
    timestamptz extracted_at
    timestamptz last_confirmed_at
    timestamptz superseded_at
    timestamptz rejected_at
  }
  fact_resolutions {
    text id PK
    text opportunity_id FK
    text fact_key
    text status
    text verification_level
    text winning_claim_id FK
    text[] supporting_claim_ids
    text[] conflicting_claim_ids
    text policy_version
    timestamptz last_evaluated_at
  }
  fact_conflicts {
    text id PK
    text opportunity_id FK
    text fact_key
    text claim_a_id FK
    text claim_b_id FK
    text conflict_type
    text resolution_status
    timestamptz detected_at
  }
  fact_resolution_events {
    text id PK
    text opportunity_id FK
    text fact_key
    text previous_status
    text new_status
    text reason
    timestamptz created_at
  }
  opportunity_identity_decisions {
    text id PK
    text canonical_url
    text matched_opportunity_id FK
    text created_opportunity_id FK
    text decision
    jsonb signals
    text policy_version
    timestamptz decided_at
  }
  research_candidates {
    text id PK
    text run_id FK
    text source_key
    text canonical_url
    text status
    text opportunity_id FK
    text document_id FK
  }
  research_run_opportunities {
    text id PK
    text run_id FK
    text opportunity_id FK
    text source_id FK
    text candidate_id FK
    text discovery_id FK
    text document_id FK
  }
  evidence_records {
    text id PK
    text opportunity_id FK
    text source_id FK
    text fact_claim_id FK
    text document_id FK
    text field
    text value
  }
```

---

## 4. Fact Provenance Lifecycle

### 4.1 Stages

1. **Discovery.** A provider adapter returns a result. Write `candidate_discoveries` and upsert `research_candidates`. This happens even if the candidate is already persisted or previously classified as a directory. Discovery never changes facts or verification.
2. **Retrieval.** Fetch the page through the SSRF-safe fetcher. Compute the normalized text hash and write or reuse `source_documents`. Attach or update the `opportunity_sources` link, and write `source_events` (`discovered`, `retrieved`, `content_changed` when the hash differs).
3. **Role and authority.** Apply the authority rules from section 2.4. Write `role_assigned` / `content_changed` / `unavailable` events. A role change never rewrites a claim.
4. **Extraction.** Produce `fact_claims` per fact key with `original_value`, normalized value, quote, structured locator, `extracted_at`, confidence, method, and extractor version. Every claim passes the validation pipeline in section 4.7 before persistence; failures become `rejected` claims (retained for audit) or produce no claim at all when the source does not state the fact. A document can yield many claims; unrelated statements are not stored as facts (scenario H).
5. **Claim maintenance.** If the same document hash is observed again, update `last_confirmed_at` only. If a new hash appears for the same source, create new claims and mark the previous source claims `superseded_at` / `superseded_by_claim_id`. Never delete old claims.
6. **Reconciliation.** Evaluate all current claims for one opportunity and fact key, detect conflicts, write/update `fact_resolutions`, open/close `fact_conflicts`, and append `fact_resolution_events`.
7. **Projection.** Update opportunity scalars only when the resolution allows it (official supported or confirmed). Always update `provenance_status`, `last_reconciled_at`, and, where applicable, `last_verified_at`. Leave scalar fields null/unknown for third-party-only claims.
8. **Re-verification.** Triggered on every new retrieval. A periodic scheduler is out of scope for this phase, but the timestamps and statuses support it without schema changes.

Notes:

- Provider-level discovery is recorded in `candidate_discoveries` before a source link exists. `source_events.discovered` is the link-level event written when the source row is first created; the two records are complementary, and the discovery row is the authoritative provider history.
- Directory pages are retrieved and hashed like any other document, but they do not produce opportunity fact claims or an `opportunity_sources` link. They remain `research_candidates.status = 'directory'` and their document/event history is retained for audit. Program links queued from a directory carry `raw_metadata.discoveredFromDirectory = true` and a normal provider discovery row.

### 4.2 Timestamp model

Four different times must never collapse into one:

| Timestamp | Stored on | Meaning | Never confused with |
| --- | --- | --- | --- |
| `published_at` | `source_documents` | Publication or last-updated date **declared by the source** (structured data, meta, visible byline). Null when not stated | Observation time; freshness of the system |
| `retrieved_at` | `source_documents` | First time the system observed this exact content version | Source publication; last confirmation |
| `observed_at` | `fact_claims` | The document version's observation time (`retrieved_at`) | Extraction time; publication time |
| `extracted_at` | `fact_claims` | When the extractor produced the claim | Observation; publication |
| `last_confirmed_at` | `fact_claims` | Last time the same value was re-observed in a document version | First observation; publication |
| `first_seen_at` / `last_seen_at` | `opportunity_sources` | First and latest successful retrieval of the source | Confirmation of content |
| `first_observed_at` / `last_evaluated_at` / `last_confirmed_at` | `fact_resolutions` | When the fact first had eligible support, when reconciliation last ran, and the latest supporting confirmation | Source publication |

Rules:

- When a source states a publication date, store it; when it does not, leave `published_at` null. Never copy `retrieved_at` into `published_at`.
- `last_confirmed_at` advances only when the same normalized value is actually observed again; it never advances merely because reconciliation ran.
- The public API exposes `retrievedAt` only. Showing "published" or "last checked" requires an additive optional field and is deferred (section 7).

### 4.3 Claim lifecycle

Claim states describe the evidence itself; `corroborated`, `conflicted`, `outdated`, and `verified_official` belong to the resolution (section 4.5), not to a claim.

```text
extracted ──validation pass──> validated ──policy eligible──> eligible ──used──> active
    │                              │
    └──validation fail──> rejected └──review reject──> rejected

extracted ──explicit but unresolvable──> ambiguous
active ──newer version from same source──> superseded ──> historical
eligible ──newer version before selection──> superseded
active/rejected/ambiguous ──human decision──> rejected | historical
```

| State | Storage | Meaning |
| --- | --- | --- |
| `extracted` | initial row | Written by the extractor, not yet validated |
| `validated` | derived from validation fields | Quote is verbatim, locator resolves, normalization traceable |
| `eligible` | derived per policy | Passes section 6.3 participation criteria |
| `active` | derived | Currently used by a resolution |
| `superseded` | `superseded_at`, `superseded_by_claim_id` | Replaced by a newer version from the **same source** |
| `rejected` | `claim_status = 'rejected'`, `rejected_at`, `rejected_by`, `rejection_reason` | Failed validation or rejected by a human; retained for audit |
| `ambiguous` | `claim_status = 'ambiguous'` | Explicit but unresolvable (e.g. "spring 2027"); evidence only |
| `historical` | derived | Retained, not current; still queryable and returned as evidence with a status label |

Invariants:

- No claim transitions to deleted. Superseded and rejected claims remain queryable.
- A claim from a different publisher can never supersede another; supersession is same-source only.
- Rejection is reversible only by a human decision that creates a new claim or explicitly clears the rejection through a recorded event; reconciliation never clears it.
- `active` is never stored as a mutable flag; it is recomputed from eligibility and resolution membership.

### 4.4 Source link lifecycle

```text
discovered
  -> retrieved (document v1)
  -> role_assigned (discovery | secondary | official)
  -> content_changed (document v2) -> claims superseded
  -> unavailable (is_active = false)
  -> recovered (is_active = true)
  -> reverified (last_confirmed_at updated)
```

Discovery, role assignment, content change, unavailability, and recovery are all events. None of them deletes a source, document, or claim.

Unavailability policy:

- `404`/`410`, an explicit "program closed" page, or a permanent redirect to an unrelated host is an authoritative unavailable signal. Set `is_active = false`, write `source_events.unavailable`, and keep every claim.
- `429`, `5xx`, DNS failures, and timeouts are transient. Retry per the existing policy; do not mark a source unavailable until a repeated-failure threshold is exceeded, and record the threshold in `source_events.details`.
- A `404` can be temporary during site restructuring. The status is still recorded, but the resolution becomes `outdated` only when the fact is time-sensitive and the freshness policy is exceeded; otherwise the last confirmed claim stays visible. A stale-warning surface in the API/UI needs an additive field and is deferred.

### 4.5 Resolution lifecycle

```text
unknown
  -> single_source        (one current eligible claim)
  -> corroborated         (>=2 independent groups, same value, no official)
  -> verified_official    (official current claim, no official conflict)
  -> conflicted           (current values disagree without an authoritative winner)
  -> outdated             (previously resolved, but current support is stale or unavailable)
```

Allowed transitions:

| From | To | Trigger |
| --- | --- | --- |
| `unknown` | `single_source` | First eligible claim |
| `single_source` | `corroborated` | Independently established second group agrees |
| `single_source` / `corroborated` | `verified_official` | Official T0/T1 claim supports the value and no official conflict |
| any resolved state | `conflicted` | Current eligible claims disagree without an authoritative winner |
| `conflicted` | `verified_official` | Official claim resolves it; conflict closed `resolved_by_authority` |
| `conflicted` | `single_source` / `corroborated` / `unknown` | Competing claims are superseded/rejected and support collapses |
| `verified_official` / `corroborated` | `outdated` | Time-sensitive fact exceeds freshness, or the supporting source becomes unavailable |
| `outdated` | `verified_official` / `corroborated` / `single_source` / `unknown` | Re-observation, recovery, or confirmation that support is gone |

Transitions are recorded in `fact_resolution_events`. `conflicted` never silently becomes `verified_official`; it requires an official claim that resolves it, and the conflict row is closed as `resolved_by_authority` with the prior claims still present. `outdated` never silently returns to a verified state without a new confirmation event.

#### 4.5.1 Worked timeline: official deadline changes

| Step | Time | Data written | Resolution |
| --- | --- | --- | --- |
| 1. Initial page | `published_at = 2026-09-01`, `retrieved_at = 2026-09-03` | Document v1; claim A `deadline = 2027-03-15`, `observed_at = 2026-09-03`, `extracted_at = 2026-09-03`, quote "Applications close on 15 March 2027." | `verified_official`, value `2027-03-15`; scalar projected |
| 2. Organizer updates | `published_at = 2026-10-20`, `retrieved_at = 2026-10-20` | New `content_hash` → document v2; claim B `deadline = 2027-03-30`; claim A gets `superseded_at = 2026-10-20`, `superseded_by_claim_id = B` | Reconciliation runs: B is the only current official claim → `verified_official` `2027-03-30`; event reason `official_supersedes`; scalar updated |
| 3. User opens detail | — | Both claims are eligible for evidence projection: A with `evidenceStatus = superseded`, B with `source_supported` | User sees the new deadline and the prior value labelled superseded; no claim is deleted |

Notes:

- Claim A's `published_at` (source publication of v1) and `observed_at` (system discovery) are preserved separately; `last_confirmed_at` stops advancing for A once it is superseded.
- The change is visible through the existing `evidence[]` array (same `field`, multiple rows, `evidenceStatus`) without an API change.
- If the new version had moved the deadline later but came from a third-party publisher, it would not supersede the official claim; it would be a conflict or corroboration at its own tier.

### 4.6 What each state may project to the opportunity

| Resolution status | Scalar field projection | `last_verified_at` | Detail display |
| --- | --- | --- | --- |
| `unknown` | No (leave null/unknown) | No | Unknown, with no negative implication |
| `single_source` | No (unless legacy) | No | Claim shown with source; confidence is not presented as a reliability score |
| `corroborated` | No in this phase | No | Each claim with its source; an explicit corroboration count requires an additive field (deferred) |
| `conflicted` | No | No | All competing values, labelled |
| `verified_official` | Yes, official value only | Yes | Official value plus preserved conflicts |
| `outdated` | Keep last accepted value internally; flag stale | No new value | Last accepted claim stays visible; an explicit date/stale warning needs an additive field (deferred) |

The conservative choice not to project third-party corroboration into opportunity scalars is deliberate: it preserves the current contract that discovery is not verification and avoids making match scores look authoritative.

### 4.7 Extraction contract

Every claim is produced by a contract that a deterministic validator can check **before** persistence. The contract applies to rule-based, structured-data, and model-assisted extraction alike.

#### 4.7.1 Required fields

| Field | Requirement |
| --- | --- |
| Fact type | One controlled `fact_key` from section 2.5; no free-form fact types |
| Original value | `original_value`, copied verbatim from the source text |
| Normalized value | `normalized_value`, produced only by a documented normalization rule; traceable back to `original_value` |
| Supporting quotation | `quote`, an exact substring of the stored excerpt (whitespace-normalized comparison only) |
| Source document | `document_id` + `content_hash`, pointing at the exact version |
| Locator | `locator = {heading, paragraph, charStart, charEnd, selector}`; offsets must index the stored excerpt |
| Extraction time | `extracted_at` |
| Method and version | `extraction_method`, `extractor_version`, optional `extraction_model` |
| Confidence | Internal numeric value for triage only; never displayed or returned as a reliability score |
| Claim status | `stated`, `derived`, `ambiguous`, or `rejected` |

#### 4.7.2 Hard rules

1. **No quotation, no evidence-backed claim.** A claim without a resolvable structured-data selector is `rejected`; it is not silently dropped, so the failure is auditable.
2. **No inference.** The extractor must not add a deadline, cost, eligibility criterion, funding amount, country, or age limit that the source does not explicitly state. "Applications open in spring" does not yield a date.
3. **Explicit vs. interpretive.** Explicit statements are `stated`; a value computed by a documented rule from explicit text is `derived` (e.g. summing a stated total from itemized fees is **not** allowed in this phase; `derived` is limited to normalization such as turning "15 March 2027" into an ISO date). Interpretations that require judgment are `ambiguous` at best.
4. **Conflicts are retained.** Two different values for the same fact key from the same document or different sources both produce claims; neither is overwritten.
5. **Normalization is traceable.** `normalized_value` must be reproducible from `original_value` by the named rule; if it cannot be, the claim is `rejected`.
6. **Unsupported facts stay unknown.** Absence of a claim is `unknown`; it is never `false`, "free", "global", "not listed", or "no deadline".
7. **Quote binding for model-assisted extraction.** A model may propose a claim only with an exact quote and locator; any proposal failing substring validation is rejected, not repaired by the model.
8. **Version everything.** Changing a rule, prompt, or model requires a new `extractor_version`; claims are never rewritten in place under a new version.
9. **No cross-document completion.** The extractor works per document. It cannot fill a missing field from another source; reconciliation decides whether multiple sources together support a value.
10. **Internal confidence only.** Thresholds may exclude a claim from winning, but the number is never shown to users or used as a public reliability score.

#### 4.7.3 Validation pipeline

```text
raw candidate
  -> schema check (fact_key, types, required fields)
  -> quote is exact substring of document excerpt          (fail -> rejected: quote_not_verbatim)
  -> original_value is substring of quote                  (fail -> rejected: value_not_in_quote)
  -> locator resolves inside the excerpt                   (fail -> rejected: locator_invalid)
  -> normalization rule reproduces normalized_value        (fail -> rejected: normalization_untraceable)
  -> fact explicit in text or structured data              (fail -> rejected: unsupported_inference)
  -> cycle/relevance check for current-fact keys           (fail -> ambiguous or rejected: out_of_cycle)
  -> persist claim (status stated | derived | ambiguous)
```

Validation is deterministic and runs in the same transaction that writes the claim. Model-assisted proposals use the identical pipeline; the model gets no bypass.

#### 4.7.4 Examples

**Deadline (explicit, stated)**

- Source text: `"The application deadline is 15 March 2027 at 23:59 CET."`
- Claim: `fact_key = deadline`, `original_value = "15 March 2027"`, `normalized_value = "2027-03-15"`, `quote = "The application deadline is 15 March 2027 at 23:59 CET."`, `locator = {paragraph: 4, charStart: 812, charEnd: 876}`, `claim_status = stated`, `extraction_method = deterministic_rule`, `extractor_version = extract-1`.
- Rejected alternative: a model proposes `deadline = 2027-03-31` with the same quote → `value_not_in_quote`.

**Cost (structured data)**

- JSON-LD: `"price": "500", "priceCurrency": "EUR"` under an offer for this program.
- Claim: `fact_key = cost.amount_total`, `original_value = "500"`, `normalized_value = "500.00"`, `currency = EUR`, `quote = null` only because `locator.selector = "jsonld:offers[0].price"` resolves in the stored version; `claim_status = stated`, `extraction_method = structured_data`.
- Never inferred: a page that lists "scholarship available" yields no `cost.amount_*` claim.

**Eligibility (explicit, set-valued)**

- Source text: `"Open to students from Germany, Austria, and Switzerland."`
- Claim: `eligibility.countries = ["DE","AT","CH"]` with `value_json` and the quote; array comparison is set-based.
- Rejected: "Open to European students" narrowed to a country list by the model → `unsupported_inference`.

**Ambiguous (retained, never wins)**

- Source text: `"Applications open in spring 2027."`
- Claim: `deadline` with `original_value = "spring 2027"`, `normalized_value = null`, `claim_status = ambiguous`, quote + locator present. It appears as evidence, cannot win, and does not become a date.

**Absent (no claim)**

- Source text says nothing about cost. No `cost.*` claim is written; the resolution is `unknown`. A "Free" badge would require an explicit `cost.is_free = true` claim.

### 4.8 Scenario walkthroughs A–H

| Scenario | Data outcome | Provenance outcome | Resolution outcome |
| --- | --- | --- | --- |
| **A. Tavily + official page, same canonical URL** | One `opportunity_sources` row, one `source_documents` version (or two if content differs), two `candidate_discoveries` only if the URL was returned by a search provider; the page fetch itself is a retrieval, not a discovery | Tavily discovery is recorded; retrieval event; official role assignment event if authority passes | Official claims are `verified_official`; if the page is not authoritative, stays `single_source` / `discovery_only` |
| **B. Two providers, different URLs, same opportunity** | Two discovery rows, two source links, possibly two documents; identity decision records `linked_exact_identity`, `probable_pending`, or `possible_pending` | Both provider discoveries retained; both URLs retained; no source overwritten | Claims from both sources evaluated together; official wins; non-official difference becomes a conflict |
| **C. Official deadline vs another source's deadline** | Two claims; `fact_conflicts` row (`date_mismatch`); both retained | Authority tiers stored; conflict records both claim IDs | `verified_official` with official value; conflict closed `resolved_by_authority`; other value still readable |
| **D. Different funding amounts** | Claims under basis-specific `cost.amount_*` keys with explicit currency; different bases are different fact keys | Each claim tied to its source and document | Same basis/currency: official wins or conflict; different basis: two independent facts, no false conflict |
| **E. Official deadline changes after discovery** | New document hash at the same URL; new claim; old claim `superseded_at` | `content_changed` and `claim_superseded` events | `official_supersedes`; scalar updated; old value retained; no conflict against the old official version |
| **F. Source becomes unavailable or content changes** | `is_active = false` plus `unavailable` event, or a new document version plus `content_changed` | Source and claims retained; last confirmed timestamp preserved | Time-sensitive facts become `outdated` after policy freshness; otherwise the last confirmed claim stays visible (a stale-warning surface is deferred); no deletion |
| **G. Several independent sources corroborate** | Multiple claims with distinct `independence_group`; same normalized value | Each source retained; one source row per URL | `corroborated`, `third_party_supported`; no official verification, no `last_verified_at` |
| **H. One source has several facts, only some relevant/reliable** | Multiple `fact_claims` from one document; unrelated text not stored; ambiguous claims marked | Per-claim confidence, quote, locator, extractor version | Only `stated`/`derived` claims participate; low-confidence/ambiguous claims remain evidence but cannot win |

---

## 5. Dedupe and Identity Resolution

### 5.1 Identity signals

Identity is evaluated from signals, not from a single URL:

- `normalized_title` (existing `normalizeIdentity`)
- `normalized_organizer` (organizer name or organizer domain)
- `canonical_url` of the page (URL is a signal, not the identity)
- `official_url` / `application_url` claims
- same organizer domain / registrable domain
- same edition/year after removing a year token
- explicit structured identifiers when a source provides them (future)

### 5.2 Decision procedure

For every persisted source page:

1. Canonicalize the final URL.
2. Look up existing `opportunity_sources` by URL.
   - Found: use that opportunity, record `linked_exact_url`, append the discovery and source event. Do not insert a duplicate source row.
   - Not found: continue.
3. Compare against opportunities sharing the organizer domain or normalized title:
   - **Exact identity** (normalized title + organizer + canonical URL): link, record `linked_exact_identity`. This is the only automatic merge beyond exact URL.
   - **Strong identity without a URL match** (same organizer domain and same application URL, or same official URL path with only query/tracking differences): link only if no year/edition conflict; record `linked_exact_identity` with the signals used. This is a narrow extension and must be policy-versioned.
   - **Probable** (same title + organizer, different URL; or same URL, different title/organizer): do not merge. Create a separate opportunity and record `probable_pending` with both IDs. The decision is stored; surfacing it in the UI requires an additive optional field and is deferred, not turned into a silent merge.
   - **Possible** (year variant, same title different organizer): separate, `possible_pending`.
4. If nothing matches, create a new opportunity and record `created_new` with the signal snapshot.

### 5.3 URL rules

- `canonicalizeSourceUrl` remains the canonical form for comparison (hash, tracking params, parameter order, trailing slash).
- Different URLs can legitimately identify the same opportunity: program page, application page, regional page, PDF. They remain separate `opportunity_sources` rows under one opportunity when identity is established. Do not create a fake merged URL.
- The same URL can legitimately appear under different titles across providers. The URL match wins for linking, and the provider titles remain in `candidate_discoveries`.
- A redirect that lands on a different URL creates/updates a source link for the final URL; the original discovery URL is preserved in the discovery row and source event.

### 5.4 Merge policy

- Automatic physical merges are out of scope. `probable_pending` and `possible_pending` are recorded states, not silent merges; surfacing them to users requires an additive optional API field and is deferred.
- If a human merge is later approved, it must be a separate migration with its own review: create a `manual_merge` identity decision, reassign `opportunity_sources`, `fact_claims`, `research_run_opportunities`, `saved_opportunities`, `application_plans`, and `match_results` in one transaction, resolve unique conflicts explicitly, and preserve the merged opportunity as an alias or tombstone. That work is not part of the initial implementation.
- The design never merges merely because two pages share a title, a provider, or a search query.

### 5.5 Why this solves A and B

- A: same URL from Tavily and from a direct fetch is one source row, but the Tavily discovery is still a separate append-only row; official authority is assigned to the relationship, not to the provider.
- B: different URLs from two providers produce two source rows. If identity is exact, both attach to one opportunity; if not, both opportunities survive with a recorded pending decision. In neither case is a discovery or a claim destroyed.

---

## 6. Conflict Reconciliation Rules

### 6.1 Authority tiers

| Tier | Value | Deterministic definition | What it can win |
| --- | --- | --- | --- |
| **T0** | `official_primary` | The organizer's primary program page for this opportunity, ownership proven, current cycle, fact explicitly stated | The value, and `official_confirmed` when it is the designated primary page and current |
| **T1** | `official_secondary` | Organizer-controlled secondary property (application portal, official PDF/subdomain/FAQ), or a government/university/funder that owns or administers the program, or an explicitly affiliated administrator partner, current cycle or undated | The value, at `official_supported`; T0 beats T1 only because the tier is explicitly higher |
| **T2** | `third_party_structured` | Independent opportunity database with structured data and an editorial process, or established news with byline and publication date, not proven organizer-controlled | Never a scalar; can win a conflict only when policy explicitly allows for that fact type, otherwise it produces `conflicted` |
| **T3** | `third_party_unverified` | Blogs, social posts, forums, unverified aggregators/directories, search snippets, syndicated copies | Never a scalar; can corroborate only if independence is established; otherwise evidence only |
| **—** | `unknown` | Ownership/relevance/cycle cannot be established, or signals conflict | Never official; may participate as a non-official claim only if independence is separately established |

Authority is assigned per source **document** and applies only to facts the document explicitly supports. It is not a property of the domain, the adapter, the provider rank, or the page title (section 2.4). A prior-edition page from a T0 domain is not T0 for the current deadline; it may still supply historical claims.

The mapping from `authority` to numeric tier is fixed: `official_primary`=0, `official_secondary`=1, `third_party_structured`=2, `third_party_unverified`=3, `unknown`=none. Reconciliation compares tiers numerically, never by recency across tiers.

### 6.2 Independence

- Independence is established at the publisher level, not the domain or provider level (section 2.4.5).
- Corroboration requires distinct non-null `independence_group` values with `independence_status = 'independent'`.
- Provider keys do not count as independence.
- Mirror and syndicated copies, exact `content_hash` matches, and near-duplicate `content_fingerprint` matches within the policy threshold are one independence unit.
- A copy inherits the origin's publisher group; the syndicating site is recorded but does not add a confirmation.
- T0 and T1 from the same organizer are the same authority family, not independent corroboration.
- `independence_status = 'unknown'` never counts. It is not displayed as corroboration and is never silently upgraded.
- Group membership is versioned: merges/splits write `source_events` and re-run reconciliation, so corroboration cannot appear or disappear without an audit trail.

### 6.3 Eligible claims for reconciliation

A claim participates only when all of the following are true:

1. `superseded_at is null` and `claim_status <> 'rejected'`.
2. `claim_status in ('stated','derived')`.
3. `confidence >= policy threshold` for the fact type (e.g. 0.5 for dates, 0.7 for amounts; policy-versioned).
4. The source link exists and belongs to the opportunity, and its authority preconditions hold for this fact (relevance, cycle, explicit support; section 2.4.1).
5. The document exists and is not retracted by a later version from the same source.

`ambiguous`, `rejected`, and below-threshold claims stay visible as evidence but never win. A rejected claim is excluded permanently unless a human explicitly supersedes the rejection with a new claim; rejection is never silently reversed by reconciliation.

### 6.4 Deterministic algorithm

For each `(opportunity_id, fact_key)`:

1. Group eligible claims by `normalized_value` (and unit/currency/basis where relevant).
2. Determine the highest authority tier present in each group.
3. Apply, in order:
   - **No eligible claims:** `status = unknown`, `verification_level = none`, no value.
   - **One value group:**
     - T0/T1 present and current → `verified_official`, `official_supported` (or `official_confirmed` if the source is the designated primary official page and the claim is current).
     - No official, ≥2 independent groups → `corroborated`, `third_party_supported`.
     - Otherwise → `single_source`, `discovery_only`.
   - **Multiple value groups:**
     - Find the highest authority tier present across current claims (T0 beats T1 beats T2 beats T3).
     - If exactly one value group has a claim at that highest tier:
       - Tier T0/T1 → that group wins, `verified_official`, conflict rows closed `resolved_by_authority`; `authority_basis` records the tier.
       - Tier T2/T3 → that group becomes the displayed non-official value: `single_source` if only one independence group supports it, `corroborated` if at least two independent groups support it. Conflicts against lower-tier values remain `unresolved`; no scalar field is projected and no `last_verified_at` is set.
     - If two or more value groups share the highest tier → `conflicted`, no resolved value, all conflict rows `unresolved`. Two sources at the same official tier that disagree never receive a hidden preference; T0 beats T1 only because T0 is explicitly higher, not because of recency.
     - No official, disagreement across independent groups → `conflicted`; if one group is corroborated by independent sources and the other is a mirror or single low-authority claim, the corroborated group wins only if the policy explicitly says so for that fact type; otherwise `conflicted`.
   - **Previously resolved value, no current eligible support:** if the fact is time-sensitive and past freshness → `outdated` with the previous value retained and a stale flag; otherwise keep `verified_official`/`corroborated` with `last_confirmed_at`, and record a `source_unavailable` or `reverified` event.
4. Tie-break deterministically only within the same authority tier and same independence status: latest source-declared `published_at` when both claims declare it, then latest `observed_at`, then claim ID. Never use provider rank, text similarity, or confidence.
5. Upsert `fact_resolutions`; create/close `fact_conflicts`; append `fact_resolution_events` with the authority tier, independence count, and policy version used; set `policy_version`.

The algorithm is pure with respect to stored claims. Running it twice on the same input produces the same result; the second run is a no-op except for `last_evaluated_at`.

### 6.5 Fact-type examples

#### Deadline

- Official claim `2027-01-15`, third-party claim `2027-02-01`: resolution `verified_official` = `2027-01-15`; `fact_conflicts` `date_mismatch`, closed `resolved_by_authority`; third-party claim retained.
- Official claim changes from `2027-01-15` to `2027-01-20` in a new document hash: old official claim `superseded`; resolution update event reason `official_supersedes`; scalar updates; no fake conflict against the superseded official value.
- Two official pages disagree: `conflicted`, scalar `deadline` unchanged or null; both values displayed; no `last_verified_at` update.
- No deadline stated: `unknown`; never "no deadline".
- "Rolling": normalize to `qualifier = rolling`; a date claim and a rolling claim conflict only if one official source says both; otherwise authority decides.

#### Eligibility

- Facts are the stated criteria: `eligibility.age_min`, `eligibility.age_max`, `eligibility.countries`, `eligibility.fields`, `eligibility.education`.
- `opportunity.eligibility_status` becomes `verified` only when official eligibility claims exist and reconcile without conflict; otherwise it stays `unknown`.
- Conflicting official criteria produce `conflicted` and `eligibility_status = unknown`; user-specific `met` / `not_met` remains a match-layer evaluation and is not stored as a fact.
- Missing eligibility text is `unknown`, not "everyone eligible".

#### Funding amount

- Amounts use basis-specific keys: `cost.amount_total`, `cost.amount_per_year`, `cost.amount_per_month`; each is paired with `cost.currency`.
- Official total `5,000 EUR` vs third-party total `3,000 EUR`: official wins; conflict retained.
- Official `5,000 EUR total` vs official `500 EUR per month`: different fact keys (`cost.amount_total` vs `cost.amount_per_month`); no conflict.
- Different currencies without an official conversion: `currency_mismatch`, no numeric winner.
- "Free" is `cost.is_free` from explicit text; absence of a fee is not free.

#### Location

- `location.countries`, `location.city`, `location.mode` are separate keys.
- Official list `["Germany", "Austria"]` vs third-party `["Germany"]`: official wins, conflict retained.
- Remote vs on-site disagreement between official sources: `conflicted`; no default.
- No location statement: `unknown`; do not infer global.

#### Application URL

- Official page states an application portal: `application.url` official claim wins over a third-party link.
- Multiple official portals (e.g. regional routes): keep both claims; resolution may be `official_supported` with an array and an explicit `oneOf` marker in `value_json`; do not invent a single canonical portal.
- A third-party URL whose link is dead: mark the source event `unavailable`, keep the claim, never promote it.
- A redirect from an old portal to a new one: new document/source link; old claim retained as superseded, not deleted.

### 6.6 Conflict rules summary

1. Never overwrite a claim to resolve a conflict.
2. Never delete a losing claim, source, document, or conflict row.
3. Authority beats recency across tiers; recency only breaks ties within the same authority tier and uses the source's declared publication date before observation time.
4. Independence is counted only across distinct, established publisher groups; unknown independence never counts.
5. Corroboration is not verification.
6. Two sources at the same official tier that disagree remain `conflicted`; no hidden preference. A higher official tier may win only under the explicit tier policy (T0 over T1).
7. Supersession applies to a newer version from the same source, not to a different publisher.
8. Unknown, ambiguous, and rejected are terminal states until new evidence arrives; rejection is reversed only by an explicit human decision.
9. Every resolution change has a `fact_resolution_events` row with the policy version and the authority/independence basis used.
10. Reconciliation contains no model calls and no nondeterministic ordering.
11. Authority is per document and per fact; a domain, adapter, rank, title, or TLD is never sufficient.

---

## 7. API and Frontend Impact

### 7.1 Public API contract

This phase does **not** change the OpenAPI document or the generated Zod schemas. The existing response shapes remain valid:

- `Opportunity` keeps scalar fields and `match`.
- `OpportunityDetail` keeps `sources`, `evidence`, `requirements`, and `eligibility`.
- `Source` keeps `id`, `url`, `title`, `domain`, `sourceType`, optional `sourceRole`, `retrievedAt`.
- `Evidence` keeps `id`, `field`, `value`, `sourceUrl`, `sourceTitle`, `sourceType`, `retrievedAt`, `confidence`, `quote`, `evidenceStatus`.
- `AgentEvent.metadata` remains an open object.

### 7.2 Mapping the new model onto the existing shapes

| API field | New source of truth | Compatibility rule |
| --- | --- | --- |
| `sources[]` | One entry per `opportunity_sources` row | `sourceRole` now reflects `official` / `secondary` / `discovery` / `corroborating`; `sourceType` remains the page classification. Existing clients that only branch on `official`/`discovery` keep working. |
| `evidence[]` | One entry per current `fact_claim` (plus superseded/ambiguous claims where useful) | `field` = `fact_key`; `value` = formatted value; `quote` = claim quote; `evidenceStatus` maps `stated`/`derived` → `source_supported`, `ambiguous` → `ambiguous`, `superseded` → `superseded`, conflict participants → `conflicted`. Multiple rows for the same field are now meaningful: they represent competing claims, not duplicates. `rejected` claims are audit-only and never projected to the API. |
| `requirements[]` / `eligibility[]` | Official claims and explicit source requirements | New rows keep `evidenceIds` pointing to compatibility `evidence_records.id` values. |
| `match.evidenceIds` | Compatibility evidence IDs for the claims used | May be populated; empty remains valid. |
| `deadline`, `costAmount`, `isFree`, `applicationUrl`, `countries`, `fields`, `languages`, `ageMin`, `ageMax` | `fact_resolutions` at official verification levels | Third-party-only values stay null/unknown exactly as today. |
| `availabilityStatus` | Resolution of availability/deadline facts | `unverified` until a current official claim supports `open`/`closed`. |
| `eligibilityStatus` | Resolution of eligibility facts | `unknown` until official eligibility claims exist and reconcile. |
| `lastVerifiedAt` | `fact_resolutions.last_confirmed_at` for official claims | Never set from discovery or ingestion time. |

The `visibility` value is enforced server-side inside `getOpportunityDetail` and is never exposed as an API field. If product later wants explicit authority, independence count, source health, resolution status, source availability/`lastConfirmedAt`, or a duplicate-decision marker in the API, those are **additive optional fields** in `Source`/`Evidence`/`OpportunityDetail` and require an approved API-spec change. The default Phase 2.4 design does not add them.

### 7.3 Detail access control

Current behavior (`domain.ts:244-307`) exposes:

- all `sourceRole = "official"` sources for the opportunity,
- sources linked to the requesting user's own runs,
- evidence referencing those accessible source IDs or legacy URLs.

This already filters in SQL by building `accessibleSourceIds` from official-role sources and the user's own run links. The provenance model must keep that property **and make visibility explicit**, because role alone no longer distinguishes public verification from another user's private research.

#### 7.3.1 Visibility model

- `visibility = 'public'`: official (T0/T1) sources attached to the opportunity, plus secondary sources explicitly linked from a public official source, provided their `reuse_policy` and terms allow display. Visible to any user who can see the opportunity.
- `visibility = 'run_private'`: every discovery source, every third-party source, and every source created by another user's run. Hidden, including queries, snippets, raw metadata, and documents.
- A source link created by a run starts `run_private`. It becomes `public` only through an authority transition recorded in `source_events` (`visibility_changed`), never by inference from `sourceType`, provider key, rank, or the existence of a claim.
- The owner of a run continues to see their own discovery sources.

#### 7.3.2 Enforcement is at the database query level

Every detail, export, and search projection applies the predicate in SQL, not in application or frontend filtering:

```sql
-- accessible sources
WHERE opportunity_id = :opportunityId
  AND (
    visibility = 'public'
    OR id IN (
      SELECT rro.source_id
      FROM research_run_opportunities rro
      JOIN agent_runs ar ON ar.id = rro.run_id
      WHERE rro.opportunity_id = :opportunityId
        AND ar.user_id = :userId
    )
  )
```

- Evidence and claims are selected only through accessible `source_id` values (or the legacy URL branch for pre-migration rows). There is no "select all evidence then filter in TypeScript" path.
- `source_documents`, `fact_claims`, `candidate_discoveries`, and `opportunity_identity_decisions` are never returned directly by the detail API. Only the mapped `sources`, `evidence`, `requirements`, and `eligibility` projections are.
- Counts, ordering, and error messages must not reveal hidden sources. Do not include hidden-source counts in responses or logs returned to the client.
- Run endpoints keep filtering by `agent_runs.user_id`; `candidate_discoveries.query` and `snippet` appear only there, for the owner.
- A hidden third-party claim may influence a resolution, but the detail exposes only the resolution status and the public/official supporting evidence; the hidden URL, query, and snippet are never emitted.

#### 7.3.3 Reuse and licensing

- Public visibility requires **both** authority/reuse permission and an allowed terms status. `reuse_policy` is `link_only`, `quote_only` (default), or `excerpt`; the API never serves more than the policy allows.
- Only bounded quotes with attribution are shown. Full document text (`text_excerpt`) remains internal and is never returned.
- Sources with `termsStatus = 'restricted'` or unknown terms cannot become public; they stay `run_private` and may contribute only to internal reconciliation.
- Provider snippets are discovery metadata, not licensed content; they are never exposed outside the owner's run view.
- A licensing or terms change demotes visibility and writes a `source_events` row; it never silently keeps serving content.

#### 7.3.4 Required invariants and tests

1. Two users, same opportunity, different runs: the non-owner receives zero run-private sources and zero evidence from them; the owner receives their own.
2. Official public sources are visible to both.
3. `GET` detail for a user with no runs on the opportunity still returns public official provenance.
4. No response field, log line, or error message contains another user's query, snippet, or private URL.
5. A hidden-source contribution to a resolution changes the status but not the visible URL set.
6. Deleting a run removes that user's private view without removing public provenance.
7. Any user-authored notes or annotations introduced later are run-private by default and use the same predicate.

This is an access-scope behavior change inside `getOpportunityDetail` and any sibling projection, not an API shape change. It must be covered by SQL-level user-isolation tests before implementation.

### 7.4 Frontend

Cards (`components/shared.tsx:57`):

- Keep the existing `Source only` badge for `availabilityStatus === "unverified"`.
- Do not show a verified badge for corroborated third-party facts. With the unchanged API, `availabilityStatus` and `lastVerifiedAt` already carry the only verification signal the cards receive; no new badge is added.
- Do not project third-party values into card facts.

Detail (`pages/pages.tsx:66-70`):

- Sources: one card per source, labelled "Official source", "Secondary source", "Discovery source", or "Corroborating source" using the existing `sourceRole`. Multiple official URLs are listed separately.
- Evidence: group by `field`; when two current claims disagree, render both with source labels instead of choosing silently. Superseded claims are returned with `evidenceStatus = "superseded"` so a changed value is visible using existing fields; collapsing them into an expandable history is UI work, not an API change. Rejected claims are never returned.
- Unknowns: keep the current explicit unknown copy; do not convert missing facts into "Global" or "Not listed" unless the source explicitly said so.
- Unavailable sources: the current API exposes only `retrievedAt`, so a "Source unavailable" or `lastConfirmedAt` badge requires an additive field and is deferred. The historical claim stays visible.
- Possible duplicates: `probable_pending`/`possible_pending` are recorded server-side only. A non-blocking UI notice requires an additive optional field and is deferred; no merge or redirect happens automatically.
- Research run page: continue to show per-provider counts. If discovery counts are added, derive them from `candidate_discoveries`, not from the single candidate row.

No frontend file is modified in this phase. The design preserves all component contracts.

### 7.5 Research engine behavior

- Registry: adapters keep `search`/`fetch`/`normalize` contracts. A new capability flag such as `fact_extraction` is optional and only describes pipeline support; it does not grant authority.
- Candidate persistence: write `candidate_discoveries` before every status check; upsert the candidate; keep the candidate's `source_key` as the first provider.
- Page persistence: create/reuse document by `(canonical_url, content_hash)`, attach the source link, write source events, and extract claims.
- Extraction: new deterministic module, e.g. `research-engine/extract.ts`, preferring structured data (`application/ld+json`, meta tags) and then bounded text rules. Every claim stores a quote and locator. Model-assisted extraction is opt-in, versioned, and quote-validated.
- Reconciliation: a pure module, e.g. `research-engine/reconcile.ts`, called in the same transaction that writes claims/returns from a source job, or in a dedicated job step after persistence. It writes resolutions, conflicts, and events, and only then projects safe scalars.
- Run view: keep the existing `sources` and counters. Add no fields to the public schema; per-provider counts come from `candidate_discoveries`.
- Source health: continue recording adapter health in `source_registry`; add `source_events` for per-source availability and role transitions.

---

## 8. Migration and Rollback Strategy

### 8.1 Migration `0003_phase2_4_provenance.sql` (additive only)

Order matters to keep locks short and foreign keys valid:

1. Create `source_documents`.
2. Create `candidate_discoveries`.
3. Create `source_events`.
4. Create `fact_claims` (depends on `source_documents`, `opportunity_sources`, `opportunities`).
5. Create `fact_resolutions`.
6. Create `fact_conflicts`.
7. Create `fact_resolution_events`.
8. Create `opportunity_identity_decisions`.
9. `alter table opportunity_sources` add `document_id`, `authority`, `authority_reason`, `independence_group`, `independence_status`, `independence_basis`, `reuse_policy`, `first_seen_at`, `last_seen_at`, `last_confirmed_at`, `is_active`, `unavailable_at`, `unavailable_reason`, `role_reason`, `visibility`, plus indexes; add a `not valid` check for the expanded role vocabulary.
10. `alter table evidence_records` add `document_id`, `fact_claim_id`, and a non-unique index on `fact_claim_id`.
11. `alter table research_candidates` add `document_id`, `extraction_status`, `last_processed_at`.
12. `alter table research_run_opportunities` add `candidate_id`, `discovery_id`, `document_id`, `source_key`.
13. `alter table opportunities` add `provenance_status`, `last_reconciled_at`.
14. Create all supporting indexes.

Rules:

- No `not null` column without a default on a populated table.
- No changes to existing primary keys, foreign keys, cascades, or unique constraints.
- No opportunity ID rewrite, slug rewrite, or source URL rewrite.
- No destructive down migration in production. Index creation is non-concurrent inside the migration; at current scale this is acceptable. If production tables are large, move index creation to a separately reviewed concurrent script outside the Drizzle transaction.
- All DDL runs in a transaction; a failure rolls back the whole migration.

### 8.2 Backfill (idempotent, separate from DDL)

Run after DDL, in batched transactions with a progress key:

1. **Documents from sources.** For each existing `opportunity_sources`, create a document if none exists:
   - `canonical_url = source.url`
   - `content_hash = 'legacy:' || md5(source.url || '|' || source.retrieved_at)`
   - `title`, `domain`, `retrieved_at` from the source row
   - `published_at = null`, `content_fingerprint = null`, `copy_cluster_id = null`, `page_kind = null` (legacy rows do not claim knowledge they lack)
   - `text_excerpt` from the linked description evidence quote when available
   - `extraction_version = 'legacy_backfill'`
   - set `opportunity_sources.document_id` to the created/reused document
2. **Legacy evidence without a source.** For any existing `evidence_records` row whose `source_id` is null, find an existing source by `(opportunity_id, url)` using the exact URL first and the canonical URL second. If none exists, insert one `opportunity_sources` row with `url = canonicalizeSourceUrl(source_url)` (falling back to the raw URL if canonicalization fails), `sourceType = evidence.source_type`, `sourceRole = 'discovery'`, `authority = 'unknown'`, `visibility = 'run_private'`, and `retrievedAt = evidence.retrieved_at`; also create or reuse a `source_documents` row for that URL with a `legacy:<md5>` hash and set `opportunity_sources.document_id`. This is the only backfill action that can increase the source count, and it never modifies an existing source row.
3. **Claims from evidence.** For each existing `evidence_records` row, create one `fact_claim`:
   - `fact_key = field` (`description` stays `description`)
   - `original_value = value`, `value_text = value`
   - `normalized_value = value` (trimmed/collapsed) for description; specialized normalization is not attempted for legacy rows
   - `quote = quote`, `locator = null`
   - `confidence = confidence`
   - `claim_status = 'stated'` when the legacy row has a quote, otherwise `'ambiguous'`
   - `extraction_method = 'legacy_backfill'`, `extractor_version = 'legacy_backfill'`
   - `observed_at = extracted_at = last_confirmed_at = retrieved_at`
   - `document_id` from step 1 or step 2, `source_id` resolved in step 2
   - set `evidence_records.fact_claim_id`
4. **Discoveries from candidates.** For each `research_candidates` row, create one `candidate_discoveries` row with `source_key`, `discovery_url`, `canonical_url`, `observed_at = discovered_at`, `query = null`, `rank = null`, `snippet`, `raw_metadata`. This restores first-provider history.
5. **Identity decisions.** For each opportunity with no decision, append a `created_new` decision with `decided_by = 'rule'`, policy `legacy_backfill`, and the stored title/organizer/URL snapshot. This is history, not a merge.
6. **Source fields.** Set `first_seen_at = retrieved_at`, `last_seen_at = retrieved_at`, leave `last_confirmed_at = null`, `is_active = true`, `authority = 'unknown'` unless a legacy row is already `official` (none is produced by current code). Set `independence_group = null`, `independence_status = 'unknown'`, `independence_basis = null`, `reuse_policy = 'quote_only'`. Set `visibility = 'public'` only when `source_role = 'official'`; otherwise `run_private`. Legacy rows never receive an authority or independence claim that the backfill cannot prove.
7. **Resolutions.** Optional in the first backfill: create `unknown` resolution rows only for fact keys present in legacy claims, or leave resolution rows to the first reconciliation. The recommended choice is to run a dry-run reconciliation after claims exist and then write resolutions.
8. **Verification.** Compare counts before/after: opportunities unchanged, existing source rows unchanged (new synthetic sources are reported explicitly), evidence unchanged, saved/plans/tasks/match unchanged, every evidence row has a `fact_claim_id` (duplicate legacy rows may share one claim), one discovery per candidate row, and one `created_new` decision per previously undecided opportunity. Re-run the backfill on the disposable test DB and assert zero new rows on the second pass.

Backfill never updates opportunity scalar values and never sets `last_verified_at`.

### 8.3 Compatibility modes

Introduce a non-public server setting during rollout:

- `PROVENANCE_WRITE_MODE = legacy | dual | new` (default `legacy` until migration is accepted).
- `PROVENANCE_READ_MODE = legacy | shadow | new` (default `legacy` until backfill is verified).

Rollout sequence:

1. Apply 0003 to the disposable test DB, run backfill twice, run all tests.
2. Deploy code with `write=dual`, `read=legacy`; verify no API differences.
3. Run shadow reads; compare old and new detail projections; log differences, never return them.
4. Switch `read=new` for internal/admin users or a small allowlist; verify conflicts, official promotion, and privacy.
5. Switch globally. Keep `legacy` writes disabled only after a full verification window.
6. Keep legacy tables and columns indefinitely in this phase. Dropping them is a separate, later, approved migration.

### 8.4 Rollback

Application rollback:

- Revert to the prior app version. It ignores the new nullable/defaulted columns and tables. Existing reads and writes continue from the legacy tables.
- Set `PROVENANCE_WRITE_MODE=legacy` and `PROVENANCE_READ_MODE=legacy` if the new code remains deployed.
- Do not run a destructive down migration against a database that contains user data. The additive schema is safe to leave in place.

Disposable test DB rollback (`0003_down.sql`) may:

- drop the new tables in reverse dependency order,
- drop the added columns,
- drop the added indexes.

It must never run against any database that contains production or user data. The test-DB guard from Phase 2.3 remains in force for any destructive reset.

### 8.5 Rollback risks

| Risk | Mitigation |
| --- | --- |
| Backfill creates duplicate claims | Partial unique `(document_id, source_id, fact_key, value_hash)` excluding rejected/ambiguous rows and idempotent re-run |
| Backfill is slow or locks source/evidence tables | Batched transactions, no table rewrites, progress markers |
| Legacy evidence lacks document content | Synthetic hash and excerpt; mark `legacy_backfill`; never present as official |
| New writes diverge from legacy reads | Dual-write + shadow-read comparison before cutover |
| Index creation blocks writes | Current scale; concurrent index script if needed |
| A future merge corrupts bookmarks/plans | No automatic merge; manual merge is a separate reviewed migration |
| Source documents retain sensitive text | Bounded excerpt, retention policy, no full-text storage in this phase |
| API shape drift | No schema change; parse every response with existing Zod contracts in tests |

### 8.6 User data preservation checklist

- `opportunities.id`, `slug`, `official_url` unchanged.
- `saved_opportunities`, `application_plans`, `application_tasks`, `match_results` rows and FKs unchanged.
- `research_run_opportunities` unique key unchanged.
- `agent_runs` / `agent_events` history unchanged.
- No delete statements in the migration or backfill.
- No change to `on delete cascade` on existing relationships.
- Existing user-visible opportunity cards and detail responses remain parseable.

---

## 9. Testing Strategy

All database tests must use the Phase 2.3 hardened guard (`ALLOW_TEST_DB_RESET=1`, `TEST_DATABASE_URL`, expected database name, local/allowlisted host) and the disposable `opportunityai-pg-test` database. No production database, no mocks for integration paths, no skipped tests reported as passed.

### 9.1 Unit tests

| Area | Tests |
| --- | --- |
| Documents | Hash stability across whitespace; same content → one version; changed content → new version; legacy hashes distinct |
| Discoveries | Two providers same URL → two rows; same provider same query twice → one row; same provider different query → two rows; persisted candidate still records discovery |
| Authority | Organizer primary page → T0; organizer secondary/PDF/portal → T1; government/university that administers the program → T1; university listing someone else's program → T3; partner without administrator role → T2/T3; news with byline → T2; social post → T3; `.gov`/`.edu` alone → not T1; prior-edition page on T0 domain → not T0 for current facts; "official" in title/adapter/rank → not official; missing ownership → `unknown` |
| Independence | Same URL two providers → one unit; same eTLD+1 → one group; different publishers → two groups; exact content mirror → one unit; near-duplicate above threshold → one unit; syndicated copy inherits origin group; missing publisher → `unknown` and never counts; group merge/split writes an event and downgrades corroboration |
| Claim extraction | Required-field schema; deadline/date/rolling; funding basis/currency; countries as sets; application URL canonicalization; quote must be an exact substring; `original_value` must be inside the quote; locator resolves; unsupported inference rejected; absent fact produces no claim |
| Lifecycle | Claim states extracted/validated/ambiguous/rejected/superseded/historical; resolution transitions unknown→single→corroborated→verified→conflicted→outdated and back; published vs observed vs extracted vs last-confirmed timestamps never conflated |
| Identity | Exact URL link; exact title+organizer+URL; probable/possible create separate records and pending decisions; year variant not merged; URL not identity |
| Reconciliation | Truth table for unknown/single/corroborated/conflicted/verified/outdated; official vs third-party; two official conflict; supersession; no eligible claims; deterministic order/permutation |
| Projection | Third-party never updates scalars; official updates scalars and `last_verified_at`; `eligibilityStatus` remains unknown on conflict; `availabilityStatus` remains unverified on discovery |
| Conflict retention | Loser claim and conflict row survive; superseded claim survives; resolution event appended |
| Access control | Hidden run-private source not exposed; official public source exposed; query text never leaked |

### 9.2 Integration tests (real PostgreSQL)

| Test | Scenario |
| --- | --- |
| `0003` migration on populated fixture | Existing opportunities/sources/evidence/candidates/runs/links/bookmarks/plans preserved; counts match |
| Backfill twice | Second run inserts zero rows; every evidence row maps to a claim (duplicate legacy rows may share one); discoveries map one-to-one with candidates |
| Same URL, two providers | One source row, two discoveries, correct official/third-party roles, no lost provenance |
| Different URLs, same opportunity | Identity decision links exact; two sources; claims coexist; no source overwritten |
| Official deadline vs third-party deadline | Conflict row, official resolution, third-party claim retained |
| Official deadline change | New document, superseded claim, scalar update, resolution event, old value retained |
| Funding amount mismatch | Conflict or distinct basis facts; no silent override |
| Source 404/410 | Unavailable event, `is_active=false`, claims retained, time-sensitive resolution becomes outdated |
| Content change without source change | New document hash, content-changed event, new claims, old claims superseded |
| Official deadline update history | v1 deadline claim superseded by v2; resolution event `official_supersedes`; detail evidence returns both with `superseded`/`source_supported`; old value never deleted |
| Authority re-evaluation | Prior-edition page on an organizer domain does not win a current deadline; demotion writes `role_assigned` and recomputes |
| Syndicated copies | Two domains with near-duplicate fingerprints form one independence unit; corroboration is not counted twice |
| Corroboration | Two established independent publishers → corroborated; copies/unknown publishers → single source |
| SQL-level privacy | Non-owner query returns zero private source IDs/evidence; owner returns own; official public returned to both; no query/snippet fields in detail |
| Extraction validation | Quote-not-verbatim, value-not-in-quote, locator-invalid, unsupported-inference each produce a rejected claim, not a silent drop |
| Ambiguous/low-confidence claim | Retained, not selected |
| Deterministic reconciliation | Shuffled claim insertion order yields identical resolution and events |
| Deletion | Deleting an opportunity cascades sources/claims/resolutions/conflicts; documents remain; no orphan claims |
| Concurrent same URL | Unique constraints prevent duplicates; one source link; multiple discoveries |
| Run visibility | Owner sees run-private discovery; another user does not; both see official source |
| Legacy API compatibility | Existing `GetOpportunityResponse`/list/detail fixtures still parse; no required field removed |
| Plan/bookmark preservation | Existing plans, tasks, saved rows still reference the same opportunity IDs after migration/backfill |

### 9.3 Migration tests

- Apply `0001` + `0002` + `0003` to an empty disposable database.
- Apply `0003` to a populated legacy fixture.
- Assert no `NOT NULL` violation, no duplicate unique key, no invalid FK.
- Run `0003_down.sql` only on the disposable DB and assert the old schema still works with the legacy app tests.
- Assert the migration and backfill are idempotent and do not mutate legacy scalar values.
- Verify `EXPLAIN` uses the intended indexes for detail queries and reconciliation scans.

### 9.4 Dedupe and provenance tests (scenarios A–H)

| Scenario | Required assertions |
| --- | --- |
| A | Tavily discovery row + one source + one document; official role only if authority rules pass; role event present; discovery survives |
| B | Two discoveries + two URLs; exact link or pending decision; both sources visible per access rules; no claim overwritten |
| C | Two claims; conflict `date_mismatch`; official resolution; losing claim present |
| D | Basis-aware facts; same-basis conflict; official winner; different-basis no false conflict |
| E | Two document versions; old claim superseded; one resolution history event; scalar updated; detail evidence shows both values with statuses, so the change is visible without an API change |
| F | Unavailable event and `is_active=false`; claims and last confirmed retained; outdated only when policy says stale; content change creates a new version |
| G | `corroborated` with independent count; no `last_verified_at`; mirrors not counted |
| H | Multiple claims from one document; unrelated text absent; ambiguous claim excluded from winner; quote and version present |

### 9.5 Conflict-preservation invariants

Every test that resolves a conflict must also assert:

1. The losing claim still exists with its original value and quote.
2. A `fact_conflicts` row exists with both claim IDs and a terminal status.
3. A `fact_resolution_events` row records the transition and policy version.
4. No `DELETE` or in-place `UPDATE` changed the losing claim's value.
5. The API evidence array contains both claims (subject to access rules).

### 9.6 Test commands (planned, not executed in this phase)

```bash
# Unit
npx --yes pnpm@9.15.9 --filter @workspace/api-server test:unit

# PostgreSQL integration (disposable test DB only)
ALLOW_TEST_DB_RESET=1 \
TEST_DATABASE_URL="postgres://...@127.0.0.1:55432/opportunityai_test" \
TEST_EXPECTED_DB_NAME=opportunityai_test \
REQUIRE_DB_TESTS=1 \
npx --yes pnpm@9.15.9 --filter @workspace/api-server test:db

# Typecheck/build
npx --yes pnpm@9.15.9 run typecheck
npx --yes pnpm@9.15.9 run build
```

The exact new test filenames will be decided during implementation, but they must live alongside the existing `*.test.mjs` / `*.integration.test.mjs` conventions.

---

## 10. Risks and Unresolved Decisions

| Risk / decision | Impact | Mitigation / open question |
| --- | --- | --- |
| Official authority is hard to prove | A wrong "verified" badge is worse than unknown | Page-level ownership/relevance/cycle checks; allowlist plus cross-link proof; human override; never infer from domain/TLD/title/rank/adapter |
| Prior-edition or unrelated page on an official domain | Stale or wrong facts | Cycle check and fact-support precondition; demotion events; never T0 by hostname |
| Near-duplicate detection merges distinct sources | Lost corroboration | Versioned threshold; copy cluster is an independence signal only, never a truth signal; split event + reconciliation on new evidence |
| Source-declared publication date is missing or wrong | Incorrect freshness/ties | `published_at` is optional and never fabricated; freshness falls back to observation time with an explicit limitation |
| Syndication not detected | False corroboration | Fingerprint + canonical/byline signals; unknown independence never counts; conservative default |
| Licensing or terms not respected | Legal exposure | `reuse_policy` + terms status gate public display; bounded quotes only; demotion event on change |
| Extraction errors or hallucination | Fabricated facts | Deterministic rules first; quotes and locators mandatory; model-assisted extraction gated and quote-validated; affected claims rejected, not repaired |
| Legacy evidence has no document text | Backfilled claims are weaker | Mark `legacy_backfill`; never promote them to official; re-fetch and version when possible |
| Identity merging across users | Could corrupt bookmarks/plans | No automatic merge; pending decisions; future manual merge is a separately reviewed migration |
| Two official sources disagree | No valid single value | `conflicted`; show both; leave scalars unchanged; product decision needed on display priority |
| Independence grouping via eTLD+1 is approximate | False corroboration | Publisher allowlist/mirror detection; identical content hash downgrades independence; document limitation |
| Source text retention and licensing | Storage/privacy risk | Store hashes and bounded excerpts only; retention policy; no full-text storage in this phase |
| Claim/document growth | Storage and query cost | Content-addressed documents; unique claims; indexes; retention job; monitor table sizes |
| Deadline timezone ambiguity | Wrong date shown | Preserve stated timezone; date-only values are not converted; conflict if ambiguous |
| Periodic re-verification is absent | Facts can become stale | Timestamps and `outdated` state are designed; scheduler is a later phase |
| API compatibility vs richer provenance | Clients cannot see full resolution detail | Keep current shapes; additive optional fields only with explicit approval |
| Run privacy vs public provenance | Leaking another user's research | Public official/secondary sources only; run-private discoveries filtered; tests required |
| `source_registry` authority ambiguity | Could be misused as trust | Registry remains health/definition; authority is per source link/document |
| Backfill performance | Deploy delay | Batched idempotent backfill; run on disposable DB first; monitor locks |
| Down migration misuse | Data loss | No destructive down migration in production; down script restricted to disposable DBs |

Unresolved product decisions:

1. Near-duplicate threshold calibration (initial proposal: Jaccard ≥ 0.90 / simhash distance ≤ 3) and whether publisher-group config ships as versioned code or a database table.
2. Ownership of the organizer-domain allowlist: who approves additions, and whether cross-link proof can stand alone.
3. Per-fact freshness windows (deadline vs cost vs location vs eligibility) and whether `outdated` hides the scalar or keeps it with an internal stale flag.
4. Whether full document text is ever stored for re-extraction (currently no; excerpt + hash only).
5. Retention window for source documents, claims, conflicts, and resolution events.
6. Whether a human curation UI is needed for `probable_pending`, rejected claims, and manual authority overrides.
7. Whether model-assisted extraction ships in Phase 2.4 at all or only after deterministic extraction is stable.
8. Legal review of public quote reuse per source; `reuse_policy` defaults to the most conservative level until reviewed.

---

## 11. Recommended Implementation Phases

Each phase is additive, testable, and reversible. No phase changes the public API shape.

### Phase 2.4.1 — Provenance spine, privacy, and backfill foundation

- Add the day-one migration (or `0003` spine + `0004` reconciliation if split): `source_documents`, `candidate_discoveries`, `source_events`, `fact_claims`, `opportunity_identity_decisions`, and the new columns/indexes.
- Implement idempotent backfill scripts.
- Add migration/backfill integration tests on the disposable DB.
- Exit criteria: legacy app tests pass unchanged; counts preserved; second backfill is a no-op; rollback script works only on the disposable DB; no API shape change.

### Phase 2.4.2 — Discovery, documents, and privacy enforcement

- Write `candidate_discoveries` before candidate status checks.
- Create/reuse `source_documents` (hash, fingerprint, copy cluster, published date, page kind), write source events, and fix the multi-provider skip.
- Persist `document_id` on sources/candidates/run links.
- Enforce `visibility` in SQL for detail and any sibling projection **before** writing new private sources.
- Exit criteria: scenarios A and B pass; no duplicate source rows; no lost provider provenance; non-owner cannot see private sources/evidence; existing run view unchanged.

### Phase 2.4.3 — Fact extraction and claims

- Implement the section 4.7 extraction contract and validation pipeline for deterministic and structured-data extraction only (model-assisted deferred).
- Implement high-confidence facts (deadline, application URL, cost/funding, location, eligibility, organizer) with quotes, locator, `original_value`, `extracted_at`, method, version, and rejected-claim audit.
- Add compatibility `evidence_records` projection.
- Exit criteria: scenario H passes; every accepted claim has a quote/selector and traceable normalization; unsupported inferences rejected; no scalar changes.

### Phase 2.4.4 — Reconciliation and conflicts

- Implement the pure reconciliation module and policy `fact-policy-1`.
- Write `fact_resolutions`, `fact_conflicts`, `fact_resolution_events`.
- Shadow-compare resolutions against the legacy detail output; do not project scalars yet.
- Exit criteria: scenarios C, D, G pass; conflicts preserved; deterministic permutation test passes; no API difference in shadow mode.

### Phase 2.4.5 — Authority, independence, and safe projection

- Implement per-document/per-fact authority assignment (section 2.4) and `source_events.role_assigned`.
- Implement independence grouping, copy clustering, and `independence_updated` events.
- Project scalars only at official verification levels; set `last_verified_at` only from official confirmations.
- Update detail access filtering for public official/secondary sources and private run discoveries.
- Exit criteria: scenarios C, E, G pass; third-party never sets verified; copied content never counts twice; privacy tests pass; existing Zod response contracts parse.

### Phase 2.4.6 — Identity decisions and frontend provenance

- Verify `opportunity_identity_decisions` are written for every persistence decision (they start in 2.4.1/2.4.2); record `probable_pending` / `possible_pending` server-side without merging.
- Update detail/card labels and conflict display using existing API fields only; any richer provenance badge (authority, last-confirmed date, duplicate notice) is deferred to an approved additive API change.
- Exit criteria: scenarios A, B, F pass end to end; no API shape change; UI still renders legacy and new data; a changed deadline is visible via current/superseded evidence rows.

### Phase 2.4.7 — Operational hardening

- Add per-source content-change detection thresholds and unavailable policies.
- Add re-verification scheduling design/implementation as a separate approved step.
- Add retention/archival jobs and metrics (claim counts, conflict counts, outdated counts, source availability).
- Evaluate model-assisted extraction behind `extractor_version` and the same quote-bound validation; it remains off by default.
- Exit criteria: stale facts are recorded as `outdated`; documents/claims retain history; monitoring and runbooks exist.

**Stop point:** Phase 2.4 is design-only. No implementation begins until this document is approved. Phase 3 remains out of scope.

---

## 12. Operational Complexity and Minimum Viable Schema

### 12.1 Why not everything at once

The full model is eight new tables plus columns. Most of it is cheap, but shipping it all before any provenance exists adds write paths and failure modes without protecting data. The rule is: **persist first what cannot be reconstructed; derive or defer what can.**

| Table / column | Needed day one? | Rationale | When to populate |
| --- | --- | --- | --- |
| `source_documents` | **Yes** | Content versions, fingerprints, and publication dates cannot be recovered after the page changes. Storing them enables later re-extraction | 2.4.2 |
| `candidate_discoveries` | **Yes** | Provider/query history is destroyed today by the status skip; it is not reconstructable later | 2.4.2 |
| `source_events` | **Yes** | Availability, role, and independence transitions are irreversible facts about the past | 2.4.2 |
| `opportunity_identity_decisions` | **Yes (cheap)** | The signals behind a link/no-link decision are only available at decision time | 2.4.2 or 2.4.6 |
| `fact_claims` | **Yes once extraction exists** | Claims depend on the stored document version; if documents are stored first, extraction can be added later without loss | 2.4.3 |
| `evidence_records.document_id` / `fact_claim_id` | **Yes** | Keeps the compatibility projection anchored to provenance | 2.4.2–2.4.3 |
| `opportunity_sources.visibility` + SQL enforcement | **Yes** | New private sources must not leak the moment they are written; enforcement must precede or ship with discovery writes | 2.4.2 |
| `fact_resolutions` | No | Derived projection; can be recomputed from claims at any time | 2.4.4 |
| `fact_conflicts` | No | Derived from claims; persist when reconciliation ships for stable IDs and history | 2.4.4 |
| `fact_resolution_events` | No | Audit of state changes that do not exist before reconciliation | 2.4.4 |
| `source_registry.publisher_group` | No | Publisher grouping can start as versioned config | Later |
| Separate `publisher_groups` table | No | A config file with `policy_version` is sufficient and avoids a new source of truth | Later, only if needed |
| Full-document text storage | No | Excerpt + hash is enough for this phase; full text is a separate retention/licensing decision | Not in 2.4 |
| Re-verification scheduler / retention jobs | No | Timestamps and states already support them; scheduling is operational work | 2.4.7+ |

### 12.2 Minimum viable schema

**Day one (provenance spine):**

- `source_documents` (with `published_at`, `content_fingerprint`, `copy_cluster_id`, `page_kind`)
- `candidate_discoveries`
- `source_events`
- `fact_claims` (created and backfilled; new claims written once extraction exists)
- `opportunity_identity_decisions`
- columns on `opportunity_sources` (`document_id`, `authority`, `authority_reason`, `independence_*`, `reuse_policy`, `visibility`, timestamps, `is_active`) and on `evidence_records`, `research_candidates`, `research_run_opportunities`

**Deferred to reconciliation (2.4.4):** `fact_resolutions`, `fact_conflicts`, `fact_resolution_events`.

The single additive migration may still create all tables in one reviewed file; if a smaller blast radius is preferred, split it into `0003_provenance_spine.sql` and `0004_reconciliation.sql`. Both are additive, and the second must not alter the first's columns.

### 12.3 What is deliberately not built

- No fact-value history table separate from claims (claims already are the history).
- No per-fact ACL table (visibility on the source link is sufficient).
- No full event sourcing for every column (only irreversible histories get events).
- No merge/tombstone framework (manual merge remains a separate reviewed migration).
- No model extraction in the minimum path; deterministic and structured-data extraction only until stable.
- No background re-verification scheduler in 2.4.

### 12.4 Minimum viable implementation sequence

1. **M1 — Provenance spine and privacy.** Migration for day-one tables/columns, backfill, discovery-before-skip, document versioning, visibility enforcement in SQL. No claims extraction yet; legacy evidence is projected into claims.
2. **M2 — Deterministic extraction.** `fact_claims` writes with the section 4.7 contract, quote/locator validation, rejected-claim audit, compatibility `evidence_records` projection. Scenarios H and validation tests.
3. **M3 — Authority and independence.** Per-document/per-fact tier assignment, ownership/cycle checks, copy clustering, publisher grouping, events. Scenarios A, C, G.
4. **M4 — Reconciliation and projection.** Resolutions, conflicts, resolution events, scalar projection only at official levels. Scenarios C, D, E, F.
5. **M5 — Identity and UI.** Identity decisions recorded end to end, existing API labels and conflict display, privacy isolation tests. Scenario B.
6. **M6 — Hardening.** Retention, metrics, re-verification design, model-assisted extraction behind a flag.

This sequence matches section 11 but makes the day-one/deferred split explicit.

---

## Appendix A — Requirement Traceability

| Requirement | Design element |
| --- | --- |
| One opportunity, multiple discovery sources | `candidate_discoveries`, one source row per URL |
| Multiple official/non-official verification sources | `opportunity_sources.role` + `authority`, `source_events` |
| One source supports multiple facts | `fact_claims` one row per fact key per document |
| Per-fact source provenance | `fact_claims.source_id` + `document_id` + quote/locator |
| Conflicts preserved | `fact_conflicts`, immutable claims, resolution events |
| Duplicate discoveries do not destroy provenance | Discovery write before status skip, append-only rows |
| Discovery vs verification vs corroboration vs conflict | Explicit roles, verification levels, resolution statuses |
| Explicit source roles and reliability | Role + authority + independence group |
| Historical evidence retained | Documents, superseded claims, conflict rows, resolution events |
| Unknown is not false or verified | `unknown` resolution, no negative inference, official-only projection |
| Never verified merely because discovered | Authority rules and `last_verified_at` policy |
| URL is not opportunity identity | `opportunity_identity_decisions`, pending duplicate states |
| Deterministic reconciliation | Policy-versioned algorithm, fixed ordering, no model calls |
| Authority vs independence | Separate fields and separate counting rules |
| Observed/last-confirmed times | `observed_at`, `last_confirmed_at`, `last_seen_at`, `last_evaluated_at` |
| Outdated/superseded facts | `outdated` status, `superseded_at`, `superseded_by_claim_id` |
| No invented verified values | Missing/ambiguous claims never win; scalar projection restricted |
| Authority is per document and fact context | Section 2.4.1 preconditions, 2.4.2 decision table, 6.1 tier table |
| No false independence / syndication | `content_fingerprint`, `copy_cluster_id`, `independence_status`, 2.4.5 detection rules |
| Historical facts remain visible | Claim lifecycle 4.3, resolution transitions 4.5, deadline timeline 4.5.1 |
| Published vs observed vs confirmed | Section 4.2 timestamp model |
| Extraction is quote-bound and auditable | Section 4.7 contract, validation pipeline, rejected claims |
| Privacy enforced at query level | Section 7.3.2 SQL predicate and invariants |
| Minimum viable implementation | Section 12, day-one vs deferred tables |


