# Phase 2.7 — Provenance Runtime Hardening Implementation Plan

> **Status:** planning only. No source code, tests, migrations, configuration, database, container or data were changed to produce this document.
>
> **Baseline:** the implementation delivered in Phase 2.6 and the independent verification in `docs/PHASE_2_6_INDEPENDENT_AUDIT.md` (especially §6.5 and §6.6).
>
> **Mandatory inputs read for this plan:** `docs/PHASE_2_6_INDEPENDENT_AUDIT.md`, `docs/PHASE_2_4_ARCHITECTURE.md`, `docs/PHASE_2_5_REVIEW.md`, `docs/PHASE_2_6_REPORT.md`.
>
> **Execution constraints for this phase:** do not modify code, tests, configuration or migrations; do not apply migrations to any database; do not change existing data; do not deploy, commit or push; do not touch PostgreSQL containers; do not delete `/tmp/oa_pg_test_password`; do not start Phase 3. The only file created in this planning step is this document.

---

## 1. Purpose and scope

Phase 2.6 delivered a working provenance substrate: immutable source documents, claim rows, per-source authority and independence, SQL-level detail visibility, a compatibility evidence projection, and a tested backfill. The independent audit confirmed that the substrate is internally consistent but identified places where the runtime does not yet **use** the model truthfully, or uses it in a way that can flip under a harmless re-fetch.

Phase 2.7 is a hardening phase, not a reconciliation or product phase. Its goal is to make the existing provenance model behave as the architecture describes **before** any corroboration, conflict resolution, per-fact verification or public sharing is presented to users.

### 1.1 In scope

1. Stable, deterministic, origin-aware publisher independence across re-fetches.
2. A real publication precondition for every granted authority tier.
3. Per-fact authority and corroboration counting wired into the runtime.
4. `last_confirmed_at` and same-source supersession that obey the architecture timeline.
5. `evidence[]` projected from current claims, with backward compatibility for existing evidence IDs and requirements.
6. A backfill correction: canonical fallback, fact-key guard, and a visibility event for legacy promotion.
7. A separate data-preserving replacement of the legacy `source_role` CHECK.
8. Publisher/publication metadata threaded from adapters without granting authority from metadata alone.
9. Unit, integration and security tests for all of the above, with the disposable PostgreSQL guard intact.

### 1.2 Explicit non-goals

- No reconciliation engine, `fact_resolutions`, `fact_conflicts`, conflict participants or `last_verified_at` updates. Those remain Phase 3.
- No `quote_only` / `excerpt` full rendering policy. Phase 2.7 performs the minimal `quote_only` trim required by audit §6.6.
- No RLS, append-only triggers, identity-decision unique constraint, `program_page` detection or dead-signal cleanup.
- No public sharing toggle, production migration rehearsal, deployment, or commit.
- No change to opportunity scalar projection. `deadline`, `cost`, `applicationUrl`, `eligibilityStatus`, `availabilityStatus`, `lastVerifiedAt` remain as they are today; they are not upgraded from claims in Phase 2.7.
- No AI extraction.

### 1.3 Priority rules

The audit's classifications are not lowered. P0 is exactly the audit §6.5 must-fix set plus the tests required to prove it. P1 contains the audit §6.6 items that the audit explicitly says the next phase should still address, plus the run-view count defect from audit §6.3. P2 contains the audit §6.6 items that are safe to defer and the residual latent risks that become important only when public sharing or reconciliation starts.

---

## 2. Audit anchoring

### 2.1 The nine must-fix items

| Audit §6.5 | Requirement | Phase 2.7 package | Priority |
| --- | --- | --- | --- |
| 1 | Make independence stable across re-fetches and cluster selection deterministic, origin-aware, not `.sort()[0]` | **W3** | P0 |
| 2 | Enforce or explicitly waive the publication precondition, and document the decision | **W2** | P0 |
| 3 | Wire per-fact authority and corroboration counting, or remove the unused functions | **W5** | P0 |
| 4 | Advance `last_confirmed_at` on re-observation and order supersession by publication/version when available | **W4** | P0 |
| 5 | Decide whether `evidence[]` projects `fact_claims`; if yes, implement it before claims are presented as verified facts | **W5** | P0 |
| 6 | Add the canonical-URL fallback and a fact-key guard to the backfill | **W6** | P0 |
| 7 | Replace the legacy role CHECK while retaining `supporting` | **W1** | P0 |
| 8 | Add a visibility event (or a documented exception) for legacy public promotion | **W6** | P0 |
| 9 | Add tests for re-fetch independence, multi-publisher clusters, `last_confirmed_at`, null `published_at`, and the role CHECK | **W7** | P0 |

The audit must-fix list is treated as a release gate. No P0 item may be waived silently. If implementation discovers that an item is technically impossible as specified, the plan must be amended with a written exception before code is merged.

### 2.2 High-priority audit findings outside §6.5

| Audit §6.3 finding | Where addressed | Priority |
| --- | --- | --- |
| Independence flips on exact re-fetch | W3 | P0 |
| Publication precondition not enforced | W2 | P0 |
| `evidence[]` is built from `evidence_records`, not claims | W5 | P0 |
| `last_confirmed_at` frozen on re-observation | W4 | P0 |
| Supersession ordered by observation time only | W4 | P0 |
| Per-fact authority/corroboration unused | W5 | P0 |
| `.sort()[0]` selects an arbitrary cluster publisher | W3 | P0 |
| Backfill fidelity (canonical fallback, fact keys) | W6 | P0 |
| Legacy role CHECK rejects new roles | W1 | P0 |
| Adapters drop publisher/publication metadata | W8 | P1 |
| Run-view discovery counts are candidate counts, not discoveries | W9 | P1 |
| Latent `officialUrl`/`description` exposure before public sharing | P2 backlog | P2 |
| Identity decision has no unique constraint | P2 backlog | P2 |
| `link_only` filtered in TypeScript; `quote_only` serves 1200-char description | W5 (SQL) and W10 (trim) | P0 / P1 |

### 2.3 Safe-to-defer items from audit §6.6

| Audit §6.6 item | Phase 2.7 treatment |
| --- | --- |
| Distinct `quote_only` / `excerpt` rendering, provided no source is `excerpt` | P1 minimal trim of `quote_only`; full distinction P2 |
| RLS and append-only triggers | P2 |
| Adapter publication metadata and promotion policy | P1 (W8); see priority rationale below |
| `program_page` detection, dead negative signals, empty publisher overrides, test cleanup | P2 |
| HTTP/E2E route tests, browser testing, production migration rehearsal | P2 |
| Identity-decision unique constraint | P2 |

**Why adapter metadata is P1 while publication enforcement is P0:** the audit requires enforcing or explicitly waiving the publication precondition now. Enforcement is a truthfulness fix and does not depend on adapters: a page without a declared publication date simply cannot receive an official tier. Adapter metadata is required to *regain* official capability for fetched pages, not to make the enforcement correct. Today the adapters already supply no ownership proof, so no automated source can reach T0/T1 regardless; strict publication enforcement therefore does not remove a working production capability. The P1 work is still required before any promotion policy is claimed to work.

**Why `link_only` SQL filtering is P0 but `quote_only` trimming is P1:** the architecture requires visibility and reuse enforcement in SQL, not in TypeScript (`PHASE_2_4_ARCHITECTURE.md:1202-1224`). The current TypeScript filter is a privacy defect and moves with the evidence projection. Trimming the 1200-character description is an output-size/content-policy refinement; audit §6.6 explicitly allows it to follow, but says the next phase should do it.

**Why run-view discovery counts are P1 despite being a §6.3 high finding:** it is a display-accuracy defect, not a provenance correctness or privacy invariant. The audit's §6.5 must-fix list does not include it, and the current API shape remains valid. It is scheduled immediately after P0 because the fix is small and independently testable, but it does not block the provenance guarantees.

**Why latent `officialUrl`/`description` exposure and identity uniqueness are P2:** audit §6.6 explicitly defers the identity constraint until reconciliation depends on it, and no public-sharing surface exists yet for the scalar fields. They become release blockers for the phase that enables public sharing, not for Phase 2.7's internal correctness.

---

## 3. Baseline: what the current implementation actually does

| Area | Current behavior | Evidence |
| --- | --- | --- |
| Publication | `publicationRecorded` is computed but excluded from `officialEligible`. `currentCycle === "undated"` is accepted as a publication substitute. T2 structured database and news can be assigned without `publishedAt`. | `artifacts/api-server/src/lib/provenance/authority.ts:132-160`, tests `authority.test.mjs:97-123` |
| Independence | Exact-duplicate early return returns `clusterPublisherKeys: []`; persistence passes no cluster context, so a re-fetch can flip a mirror/unknown source to independent. Cluster selection uses `.sort()[0]`. | `repository.ts:156-168`, `persist.ts:473-486`, `independence.ts:160-169` |
| Publisher identity | Not stored on `source_documents`; every fetch recomputes from the current page metadata/domain. A page that later adds a publisher name changes its group. | `sourceDocumentsTable` has no publisher columns (`lib/db/src/schema/opportunity-ai.ts:135-163`) |
| Claims confirmation | Exact same hash returns early; existing claims' `last_confirmed_at` is never updated. | `repository.ts:466-507` |
| Supersession | Only different value hashes are superseded; comparator is `observed_at <= new.observed_at`; `superseded_at` is wall-clock `new Date()`. A stale older version fetched later can supersede newer content. | `repository.ts:509-533` |
| Source confirmation | `lastConfirmedAt: retrievedAt` is set unconditionally, including a stale or changed version. | `persist.ts:493-510` |
| Per-fact authority | `evaluateFactAuthority` exists but is called only from tests. No runtime path uses it. | `authority.ts:251-277`; no runtime import |
| Corroboration | `distinctIndependenceGroups` exists but is used only from tests. | `independence.ts:187-195`; no runtime caller |
| Evidence projection | `evidence[]` is selected from `evidence_records`; claims are not projected. `link_only` is filtered in TypeScript after selecting rows. | `domain.ts:312-346` |
| Backfill | Synthetic source is created on exact URL only before any canonical fallback; raw `evidence.field` becomes `fact_key`; legacy promotion writes no `source_events` row. | `0003_phase2_6_provenance_backfill.sql:18-47, 97-137, 214-224` |
| Role CHECK | 0003 skips adding the expanded constraint because the legacy constraint name already exists. Live catalog has `CHECK (source_role IN ('discovery','official','supporting')) NOT VALID`. | `0003_phase2_6_provenance.sql:251-257` |
| Adapters | `fetchReadablePage` produces no publisher/publication metadata; `OfficialPageAdapter.fetch` drops the optional fields declared on `SourcePageView`. | `research-source.ts:21-30, 452-505`; `official-page.ts:100-113`; `sources/types.ts:49-61` |
| Run counts | `candidateCount` groups `research_candidates` by first `source_key`; additional provider discoveries are not counted. | `run-view.ts:99-129` |

---

## 4. Problem-by-problem analysis

### 4.1 Problem 1 — per-fact authority and corroboration are not in the runtime

**Audit reference:** §6.5 item 3; §6.3 "per-fact authority/corroboration unused".

**Root cause.** Phase 2.6 implemented `evaluateFactAuthority` and `distinctIndependenceGroups` as pure functions with unit tests but never imported them into persistence or the detail projection. The runtime therefore grants authority at the source level and never checks whether the specific claim is explicitly supported or in-cycle. Corroboration is likewise a dead concept: two independent sources claiming the same deadline are indistinguishable from one.

**Affected modules.** `authority.ts`, `independence.ts`, `domain.ts`, `persist.ts`, `lib/api-spec/openapi.yaml`, generated Zod/client types, future reconciliation.

**Why it must be P0.** Once `evidence[]` projects claims (Problem 2), the UI will show multiple competing claims. Without per-fact authority, an official source would visually attach official weight to every claim on the page, including facts it does not state. Without corroboration counting, later reconciliation will either recount incorrectly or duplicate the function. The audit explicitly says: wire it or remove the “delivered” claim.

**Dependencies.** Requires `source_documents.cycle_state` (new column in 0004) so a claim's cycle is known after extraction. Requires stable independence groups (W3) for correct counting. Requires accessible-claim SQL (W5) to avoid leaking hidden corroboration.

**Regression risks.** Corroboration counts can silently drop if independence is fail-closed; that is intended. Per-fact authority must not change `evidenceStatus`; claim status and authority are different axes. Optional API fields are a compatible additive change and need approval; if approval is refused, computation can still be wired internally, but the user-visible audit requirement remains partly unmet.

**Required tests.** Unit: explicit support false → unknown; out-of-cycle time-sensitive fact → unknown; description out-of-cycle remains allowed; third-party explicit fact keeps its tier. Integration: two independent sources same value count one corroborating group; two sources same group count zero extra; mirror/syndicated/unknown never count; hidden source does not increment a public count. Contract: optional fields present/absent, old response still valid.

### 4.2 Problem 2 — `fact_claims` are absent from public `evidence[]`

**Audit reference:** §6.5 item 5; §6.3 "evidence[] from records"; architecture §7.2 (`PHASE_2_4_ARCHITECTURE.md:1170-1183`).

**Root cause.** `getOpportunityDetail` reads `evidence_records`, not `fact_claims`. Phase 2.6 linked the description evidence row to one description claim, but all other claims remain invisible, and supersession/ambiguity are represented only if the old evidence row says so. The architecture says `evidence[]` should be one entry per current claim, with compatibility IDs preserved.

**Affected modules.** `domain.ts`, `persist.ts` (evidence/claim linking), `provenance.integration.test.mjs`, `isolation.integration.test.mjs`, `openapi.yaml`, frontend detail display.

**Why it must be P0.** Presenting claims as verified facts is exactly what the audit forbids before this projection exists. It is also the bridge that makes per-fact authority and corroboration observable.

**Dependencies.** W4 (claim lifecycle/status), W3 (independence groups), W5.1 SQL access, migration 0004 (cycle state). Requirements compatibility depends on selecting stable evidence IDs.

**Regression risks.**
- Row counts change; existing tests that expect exactly one evidence row must be updated.
- Clients may assume one evidence row per field. The schema already permits multiple; the UI must tolerate it.
- Requirements/eligibility `evidenceIds` may dangle if a duplicate legacy evidence row is collapsed into one claim. The plan preserves referenced IDs via deterministic primary selection and aliases.
- A synthetic ID format (`claim:<id>`) is new. IDs are opaque in the spec; no client may parse them. This must be stated in the contract test.

**Required tests.** Existing evidence IDs remain usable; requirements resolve to projected evidence; rejected claims never appear; ambiguous and superseded statuses map correctly; link_only yields no value/quote; hidden sources do not appear or affect counts; two-user isolation; serialized JSON contains none of `document_id`, `visibility`, `reuse_policy`, `independence_group`, `publisher_key`, `query`, `snippet`.

### 4.3 Problem 3 — publisher independence is not preserved across re-fetch/document updates

**Audit reference:** §6.5 item 1; §6.3 "independence re-fetch flip" and "`.sort()[0]`".

**Root cause.** Two independent defects compound:
1. `recordDocument` returns an empty cluster context on an exact duplicate (`repository.ts:156-168`). `persist.ts` passes a copy cluster only when one of the duplicate IDs is present (`persist.ts:476-482`). With no cluster context, `assignIndependence` falls through to `independent` with the page's own key. A source that was correctly a mirror/syndicated copy becomes independent on a harmless re-fetch.
2. When no declared origin exists, `assignIndependence` chooses `clusterPublisherKeys.sort()[0]` as the group. That is lexicographic, not evidence of origin. Two publishers in a copy cluster are collapsed into an arbitrary group, and one of them can count as independent.

Additionally, publisher identity is recomputed from the page on every fetch. A page that adds a publisher name or changes a canonical link changes its group with no stable document-level record.

**Affected modules.** `repository.ts` (`recordDocument`), `persist.ts` (independence block), `independence.ts`, `sourceDocumentsTable`, `opportunity_sources`, `source_events`, integration tests.

**Why it must be P0.** Every downstream corroboration count depends on this. A status that flips on re-fetch is not evidence; it is nondeterminism. The audit says make it stable and deterministic before corroboration is used.

**Dependencies.** Migration 0004 adds document-level publisher/declared-origin columns. W3 must precede W5.

**Policy decision.** Copy clusters with more than one publisher and no declared origin must be **fail-closed `unknown` for every member**. There is no evidence of who originated the copy. Choosing the lexicographically smallest publisher is not origin-aware. The alternative “deterministic mirror” policy is rejected unless a human-configured publisher group explicitly declares the origin. `mirror` remains a vocabulary value but is no longer produced automatically.

**Regression risks.** Corroboration becomes more conservative; some clusters previously counted as independent become unknown. No public API currently exposes corroboration, so there is no visible regression, but later reconciliation will see fewer supports. Cluster-wide recomputation can update source links belonging to another opportunity if the same document cluster spans opportunities; this is factual metadata, not visibility, but it must be tested and logged as `independence_updated` per source.

**Required tests.** Exact re-fetch retains status/group/basis and writes no new independence event; multi-publisher cluster without origin → all members unknown; with declared origin → origin independent and others syndicated_copy in the origin group; self-declared origin → independent; same registrable domain/subdomains → one group; overrides honored; conflicting declared origins → unknown; lexicographic order never selects an origin.

### 4.4 Problem 4 — `last_confirmed_at` and claim lifecycle are wrong

**Audit reference:** §6.5 item 4; §6.3 "last_confirmed frozen" and "observation-time supersession"; architecture §4.2-§4.3 (`PHASE_2_4_ARCHITECTURE.md:772-823`) and Phase 2.5 §4.5 (`PHASE_2_5_REVIEW.md:203-211`).

**Root cause.**
- `persistClaimsForDocument` never updates `last_confirmed_at` for an existing claim when the same content hash is re-observed. It only inserts or returns existing rows.
- On a new document version, supersession filters `value_hash <> new hash`, so a repeated identical value creates a new current claim while the old claim remains current. There are then two current claims for one fact.
- Supersession compares `observed_at <= new.observed_at`. A stale older version fetched later wins over a newer published version.
- `superseded_at` uses `new Date()` (wall clock), not the observation/publication event that caused it.
- `opportunity_sources.last_confirmed_at` is set to `retrievedAt` unconditionally, including on a content change or a stale fetch.

**Affected modules.** `repository.ts`, `persist.ts`, `fact_claims`, `opportunity_sources`, claim tests.

**Why it must be P0.** The architecture's whole notion of “current claim” depends on this. Without it, `evidence[]` will show duplicates or stale values as current, and every future resolution will read the wrong row.

**Dependencies.** W5 projection depends on correct current/superseded state. W8 adapter publication dates improve the comparator but are not required for correctness when both versions have dates.

**Comparator policy.**
- If both documents have a declared `published_at` and they differ, publication order wins.
- Otherwise, `retrieved_at` (observation) order wins. A missing publication date is never replaced by retrieval time.
- Equal timestamps: deterministic tie-break by document ID, documented and tested.
- A document older than the source's current document is **stale**. Its content is stored for audit, but it is not allowed to move the source pointer backward, create current claims, or advance confirmations.

**Regression risks.** Existing test C expects v2 without `publishedAt` to remain official; under publication enforcement it must supply a date or be downgraded. Stale handling changes source pointer behavior. Same-value supersession creates a new claim row and may change evidence IDs; compatibility aliases are needed. Existing clients see only current claims, which is the intended fix.

**Required tests.** Same hash re-fetch advances claim and source `last_confirmed_at`, creates no claim, and writes no supersession event; same value in a new version creates one new current claim, supersedes the old, and sets the new `last_confirmed_at` to the later observation; different value supersedes; stale version re-fetch does not supersede, does not advance confirmation, and does not move `document_id`; `superseded_at` equals the superseding observation time; source `last_seen_at` always advances.

### 4.5 Problem 5 — `quote_only` and `excerpt` are conflated

**Audit reference:** §6.6 “distinct quote_only/excerpt rendering … the next phase should still trim quote_only to the quote”; architecture §7.3.3 (`PHASE_2_4_ARCHITECTURE.md:1227-1233`); §6.3 “quote_only 1200 chars”.

**Root cause.** Persistence stores a 1200-character description as the evidence value and a separate quote. The detail projection returns both. `reuse_policy` is not applied to the value/quote shape, so `quote_only` sources return a long page excerpt rather than a bounded quote. `link_only` is filtered after selection in TypeScript.

**Affected modules.** `persist.ts`, `domain.ts`, reuse policy tests, frontend detail.

**Why P1.** Audit §6.6 explicitly places full rendering in the defer list but says the next phase should trim `quote_only`. The SQL `link_only` privacy fix is P0 and moves with W5.

**Dependencies.** W5 evidence projection. Terms-aware public visibility is P2 because `opportunity_sources` has no `terms_status` column.

**Regression risks.** Shorter values in the UI; tests that assert the 1200-character description must change. Quote truncation must not break verbatim semantics: do not add ellipses to `quote`; use the claim's extracted quote as-is and cap the public `value` only for `quote_only`.

**Required tests.** `quote_only` description returns the bounded quote, not the full description; `link_only` returns no value/quote even for the owner; `excerpt` remains current behavior until P2; full document text is never returned.

### 4.6 Problem 6 — the legacy role CHECK cannot accept the Phase 2.6 role vocabulary

**Audit reference:** §6.5 item 7; report limitation 1; migration 0003 lines 251-257.

**Root cause.** Migration 0003 wraps the role constraint in `IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_role_check')`. The legacy constraint from 0001 already has that name, so the block is skipped. The live constraint still allows only `discovery`, `official`, `supporting`. Writing `secondary` or `corroborating` fails.

**Why it must be P0.** The expanded role vocabulary is part of the delivered model. A role that cannot be written is not delivered. The audit calls this out explicitly.

**Additivity flag — important.** The requested “separate additive migration” for the role CHECK **cannot be implemented by adding a constraint with the same name**, and adding a new-name constraint would leave the old one in force and still reject new roles. The only data-preserving fix is:
1. `DROP CONSTRAINT opportunity_sources_role_check` (schema-level destructive, row-preserving),
2. `ADD CONSTRAINT opportunity_sources_role_check CHECK (source_role IN ('discovery','official','supporting','secondary','corroborating')) NOT VALID`,
3. `VALIDATE CONSTRAINT opportunity_sources_role_check`.

This is additive to data and to the API, but not additive at the constraint level. It must be approved explicitly. It preserves `supporting` as required by the audit. Do not implement a parallel `source_role_v2` column; that would require dual writes and a later data migration.

**Affected modules.** `0005_phase2_7_role_constraint.sql`, `lib/db/src/schema/opportunity-ai.ts`, role tests, CI migration list.

**Dependencies.** None. It can ship first. It must be applied to every environment before any code writes `secondary` or `corroborating`.

**Regression risks.** Dropping and re-adding takes an ACCESS EXCLUSIVE lock briefly; validation scans the table. At current scale this is acceptable, but it must run outside a peak window in any shared environment. If a legacy row contains an unexpected role, validation fails; preflight must list all distinct roles first. Rollback requires restoring the old constraint, which is only safe if no new-role rows were written.

**Required tests.** Insert a row for every allowed role; insert an invalid role and assert the constraint rejects it; verify `supporting` still works; verify the constraint name and validated state in the catalog; fresh CI database passes; migration applied twice does not leave an invalid state.

### 4.7 Problem 7 — adapters drop publisher/publication metadata and ownership is inferred too loosely

**Audit reference:** §6.6 “adapter publication metadata and promotion policy”; §6.3 “adapters no metadata”; architecture §2.4.1 ownership precondition (`PHASE_2_4_ARCHITECTURE.md:421-431`).

**Root cause.** The fetcher extracts title, text, links and final URL only. `SourcePageView` already declares optional `publishedAt`, `publisherName`, `declaredOriginUrl`, `httpStatus`, `contentType`, but `research-source.ts` never populates them and `official-page.ts` drops them. Separately, `persist.ts` sets `ownership.publisherMetadata` to true whenever any publisher name is present (`persist.ts:450-452`). That is not page-level ownership: a third-party page declaring a publisher name would satisfy the ownership precondition if the caller also supplies a primary/secondary flag.

**Why P1.** Audit §6.6 defers adapter metadata until publication is actually enabled. Phase 2.7 enforces publication, but no adapter metadata exists yet, so no automated page can become official. The metadata work is required before official promotion can be claimed, but it does not block correctness of the enforcement. The ownership overgrant must be fixed in the same package before metadata starts flowing.

**Affected modules.** `research-source.ts`, `sources/types.ts`, `official-page.ts`, `job-runner.ts`, `persist.ts`, authority tests.

**Dependencies.** W2 (publication enforcement) should precede it so parsed dates are exercised against the strict rule. W3 can use publisher names for grouping independently.

**Regression risks.** Parser false positives; a `rel=canonical` to another domain misclassified as syndication; date formats; pages with a future date; pages with a self-canonical. Ownership must not be granted merely because a publisher name exists. The engine must never copy `retrievedAt` into `publishedAt`.

**Required tests.** Parse `<meta property="article:published_time">`, JSON-LD `datePublished`, visible `<time datetime>`, OpenGraph publisher, and cross-domain canonical; malformed/absent values stay null; self-canonical is not syndication; `httpStatus`/`contentType` survive the adapter; publisherName alone does not grant ownership; explicit ownership + publishedAt still reaches the expected tier.

### 4.8 Problem 8 — backfill canonical fallback and fact-key guard are missing

**Audit reference:** §6.5 item 6; §6.3 “backfill fidelity”; architecture §8.2 (`PHASE_2_4_ARCHITECTURE.md:1307-1337`).

**Root cause.** Step 1 of the backfill creates a synthetic source for orphan evidence by exact URL only, then later steps link evidence only by exact URL (`0003_phase2_6_provenance_backfill.sql:18-55`). If a source exists with a canonical-equivalent URL (tracking parameters, trailing slash, parameter order, fragment), the backfill creates a duplicate synthetic source instead of linking. Step 5 uses raw `e.field` as `fact_key` and normalizes every field with whitespace collapse, so unsupported fields create invalid claims and non-description values claim a normalization that was never performed. The legacy official promotion updates visibility without a `source_events` row.

**Why it must be P0.** The audit lists canonical fallback and fact-key guard as must-fix. A duplicate source inflates the source count and can create a false independent publisher; an unsupported fact key violates the closed claim vocabulary. The missing visibility event breaks the audit trail the architecture requires.

**Affected modules.** `0003_phase2_6_provenance_backfill.sql` (or a corrective 0006), `provenance.integration.test.mjs` test A, source-event tests.

**Dependencies.** W4 lifecycle (claim status semantics) and W5 projection (unsupported legacy evidence must remain visible as compatibility evidence). The canonical SQL function must be tested against `canonicalizeSourceUrl`.

**Regression risks.** Amending a migration that may already be applied is dangerous. Phase 2.6 constraints say migrations were applied only to the disposable test database, but this must be verified by preflight. If any shared database has 0003, use a corrective migration and accept that already-created synthetic sources cannot be merged safely. Canonical SQL parity is a risk; the fallback must be conservative (only when exactly one candidate matches) and must never guess.

**Required tests.** Exact URL match links to existing source; canonical-equivalent match links and creates no synthetic source; no match creates one synthetic source with a canonical URL; ambiguous canonical match is reported and not guessed; unsupported field creates no claim and leaves evidence intact; non-description legacy claim is ambiguous with null normalized value; description is stated with collapsed normalization; second run inserts zero rows/events; promoted official source has exactly one visibility event; no scalar or `last_verified_at` update.

---

## 5. Decisions required before implementation

These decisions are architectural. Implementation must not silently choose a different branch.

### D1. Publication precondition: strict enforcement

**Recommendation: strict.** For T0/T1/T2, `publishedAt` must be non-null. `currentCycle === "undated"` no longer substitutes for a publication date. A page that otherwise qualifies for an official tier but has no publication date becomes `unknown` with a new rule ID `publication_not_recorded`. A clearly third-party page with no publication date remains T3, not unknown. Public APIs and tests must reflect that no official tier is granted without a declared date.

**Why:** architecture §2.4.1 lists all five preconditions, including publication freshness, and says any missing precondition yields unknown/T3. The current `undated` substitution is an undocumented waiver. The audit explicitly asks to enforce or explicitly waive. Strict enforcement is the only option that makes the stored `preconditions.publication` truthful.

**Consequence:** until W8 lands, fetched pages cannot become official even if a future adapter supplies ownership; there is no current capability to lose because ownership is not supplied today.

### D2. Multi-publisher copy cluster without a declared origin: fail-closed unknown

**Recommendation:** every member of the cluster becomes `independence_status = 'unknown'`, `independence_group = null`, until an explicit declared origin or configured publisher group resolves the origin. Do not choose a lexicographic origin. `mirror` is not produced automatically.

**Why:** the architecture says a copy cluster is one editorial unit and unknown never counts (`PHASE_2_4_ARCHITECTURE.md:478-505`). Any deterministic selection without origin evidence is arbitrary and would let one copy count as an independent source.

### D3. `evidence[]` projection and optional API fields

**Recommendation:** implement the projection. Add optional `authority`, `corroborationCount`, and `lastConfirmedAt` to the `Evidence` schema. They are additive, not required, and old clients ignore them. This is a compatible API change and requires an approved API-spec change per architecture §7.2 (`PHASE_2_4_ARCHITECTURE.md:1183`).

**If approval is refused:** implement claim projection and internal per-fact authority/corroboration for future reconciliation, but do not expose the optional fields. Record the audit item as partially closed and do not claim user-visible per-fact verification.

### D4. Migration path for 0003 backfill

**Recommendation:** **Path A (amend in place)** only if preflight proves 0003 and its backfill were applied exclusively to the disposable test database, with no shared/staging/production application. In that case, amend `0003_phase2_6_provenance_backfill.sql` in place, reset the disposable database, and reapply the full chain.

**Fallback Path B (corrective migration):** if 0003 exists in any shared database, do not edit it. Add `0006_phase2_7_backfill_correction.sql` that applies the corrected logic to new rows and inserts missing visibility events. Document that previously created synthetic sources and their claims cannot be merged without a separate, reviewed cleanup; the correction cannot undo them. The audit trail must state this limitation.

**Why:** migrations that may have been applied should not be rewritten. The Phase 2.6 constraints prohibit production application, but that is an assumption to verify, not a fact to rely on silently.

### D5. Role constraint replacement

**Recommendation:** approve the data-preserving `DROP` + `ADD ... NOT VALID` + `VALIDATE` in separate migration 0005. This is not additive at the constraint level. Preserve `supporting`.

**If approval is refused:** do not write `secondary` or `corroborating`; keep the runtime on `discovery`/`official`/`supporting` and record the role-vocabulary limitation. The audit item remains open.

### D6. Stale document versions

**Recommendation:** store the stale content version for audit, but do not move the source's current `document_id` backward, do not extract current claims from it, do not advance `last_confirmed_at`, and record a `content_changed` event with `staleVersion: true`. `last_seen_at` still advances. This avoids changing the `fact_claims` supersession CHECK and avoids inventing a “superseded without successor” state.

**Why:** the architecture forbids deleting history and requires ordering by publication/version when available. Skipping current-claim extraction for a stale version is the smallest honest behavior. Re-extracting it later is possible from the stored document.

### D7. Requirements `evidenceIds` compatibility

**Recommendation:** choose the evidence ID referenced by requirements/eligibility as the primary ID for a claim. If several referenced IDs map to the same claim, project deterministic aliases for the remaining referenced IDs. Filter requirement `evidenceIds` to IDs actually present in the response. Rejected claims are never projected, so a requirement referencing rejected evidence loses that ID; this must be reported, not hidden.

**Why:** architecture §7.2 requires `evidenceIds` to keep pointing at compatibility evidence IDs, and architecture §7.3.2 forbids revealing hidden evidence. Aliases preserve old links without exposing hidden content.

---

## 6. Target data model and migrations

### 6.1 Migration 0004 — runtime hardening columns

Additive, nullable, no data rewrite. Run after 0003 and its backfill, before 0005 (or independent of 0005).

```sql
alter table source_documents
  add column if not exists publisher_key text,
  add column if not exists publisher_name text,
  add column if not exists declared_origin_url text,
  add column if not exists declared_origin_publisher_key text,
  add column if not exists cycle_state text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'source_documents_cycle_state_check'
      and conrelid = 'source_documents'::regclass
  ) then
    alter table source_documents
      add constraint source_documents_cycle_state_check
      check (cycle_state in ('current', 'undated', 'unknown')) not valid;
  end if;
end $$;

create index if not exists source_documents_cluster_publisher_idx
  on source_documents (copy_cluster_id, publisher_key);
create index if not exists source_documents_publisher_idx
  on source_documents (publisher_key);

create index if not exists fact_claims_opportunity_fact_value_idx
  on fact_claims (opportunity_id, fact_key, value_hash)
  where superseded_at is null and claim_status in ('stated', 'derived');
```

Notes:
- No backfill of `publisher_key` for existing documents. Existing documents keep null and are enriched only when a later fetch or recomputation has a stable hostname. The system must not invent an origin or publisher group for legacy rows.
- `cycle_state` null means unknown. It is never inferred from `retrieved_at`.
- The partial claim index supports corroboration counting without scanning superseded history.
- Drizzle schema must add the same nullable columns; `push-force` in CI may create them before the SQL migration, so the migration is idempotent.

### 6.2 Migration 0005 — role constraint replacement

Separate migration, data-preserving, explicit approval required.

```sql
do $$
declare
  def text;
begin
  select pg_get_constraintdef(c.oid) into def
  from pg_constraint c
  where c.conname = 'opportunity_sources_role_check'
    and c.conrelid = 'opportunity_sources'::regclass;

  if def is null
     or def not like '%supporting%'
     or def not like '%secondary%'
     or def not like '%corroborating%' then
    if def is not null then
      alter table opportunity_sources drop constraint opportunity_sources_role_check;
    end if;
    alter table opportunity_sources
      add constraint opportunity_sources_role_check
      check (source_role in ('discovery', 'official', 'supporting', 'secondary', 'corroborating'))
      not valid;
    alter table opportunity_sources validate constraint opportunity_sources_role_check;
  end if;
end $$;
```

Preflight must run `select distinct source_role from opportunity_sources;` and fail the migration plan if any value is outside the new set. The migration itself should not “fix” rows; a human decides.

### 6.3 Migration 0006 — corrective backfill (only Path B)

If 0003 cannot be amended, add `0006_phase2_7_backfill_correction.sql` containing:
- the `legacy_canonical_url(text)` helper (schema-qualified or prefixed `legacy_`),
- corrected orphan-evidence linking,
- corrected claim creation with the fact-key guard,
- the missing visibility events.

It must be idempotent and must run after 0003/0003_backfill. It cannot merge synthetic sources created by the old backfill; that requires a separate, approved cleanup and is explicitly out of scope.

### 6.4 Migration order and readiness

Canonical fresh-database order:

1. `0001_phase1_isolation.sql`
2. `0002_phase2_research_engine.sql`
3. `0003_phase2_6_provenance.sql`
4. `0003_phase2_6_provenance_backfill.sql` (amended under Path A, otherwise original)
5. `0004_phase2_7_runtime_hardening.sql`
6. `0005_phase2_7_role_constraint.sql`
7. `0006_phase2_7_backfill_correction.sql` (Path B only)

Readiness:
- Keep `provenanceSchemaReady` as the 0003 capability check.
- Add `provenanceHardeningReady` checking the new `source_documents` columns. New code paths that select those columns must be gated by it. Do not make `provenanceSchemaReady` depend on 0004; that would disable the already-working Phase 2.6 path during a partial deployment.
- Deploy order in any environment: migrations first, then code. The readiness guard is defense-in-depth, not a substitute for ordering.
- `artifacts/api-server/scripts/migrate-test-db.mjs` must add 0004 and 0005 (and 0006 when used).
- `.github/workflows/ci.yml` must apply the same files in the same order.

### 6.5 Rollback

- 0004 is additive and nullable; application rollback is safe and the columns can remain.
- 0005 cannot be rolled back safely after new roles are written. Restore the old constraint only if no `secondary`/`corroborating` rows exist; otherwise keep the new constraint.
- 0003 amendment has no version history. The disposable database is reset and rebuilt; there is no down migration.
- 0006 is additive to data; no down migration. It never deletes or rewrites opportunity scalars.

---

## 7. P0 work packages

Each work package is independently verifiable. A package is complete only when its acceptance criteria and tests pass against the disposable PostgreSQL database with the hardened guard, and no test is skipped.

**Sub-step contract.** Every sub-step below has a goal, files/modules, implementation, schema/migration risk, acceptance criteria, tests and exit criteria. Where a sub-step does not repeat a schema or migration line, that sub-step has **no schema change and no migration risk**; the only Phase 2.7 migrations are 0004, 0005 and the optional corrective 0006, all defined in section 6. No sub-step may add an undeclared column, constraint or data rewrite.

### W0 — Preflight and baseline

**Goal.** Establish that the assumptions in this plan are true before changing anything.

**Files/modules.** Read-only queries; no code changes.

**Checks.**
- 0003 applied only to the disposable test database (list databases/environments and counts; no production access).
- `select distinct source_role from opportunity_sources;`
- counts: opportunities, sources by role/visibility/authority/independence, source_documents, fact_claims by status, evidence_records by field, orphan evidence (`source_id is null` or `fact_claim_id is null`), candidate_discoveries, identity decisions.
- canonical collisions: evidence URLs and source URLs grouped by `(opportunity_id, lower(host/path/query) after stripping fragment/tracking/trailing slash)` with more than one distinct raw URL.
- publication coverage: documents with `published_at`, claims per document, clusters with more than one distinct domain/publisher.
- test baseline: current unit and 21 DB integration tests pass on the disposable database with `REQUIRE_DB_TESTS=1`; record exact counts before changing them.

**Exit criteria.** A written preflight note records the migration path (A or B), the role values found, the canonical collision count, and the test baseline. If any fact contradicts a plan assumption, stop and amend the plan.

### W1 — Schema, role constraint, readiness, CI baseline

#### W1.1 Add 0004 and Drizzle alignment

**Goal.** Make document-level publisher/cycle metadata and corroboration indexes available without changing any existing row.

**Files/modules.** `lib/db/migrations/0004_phase2_7_runtime_hardening.sql`, `lib/db/src/schema/opportunity-ai.ts`, `artifacts/api-server/src/lib/provenance/repository.ts` (readiness helper only), scripts.

**Schema.** Section 6.1.

**Migration risks.** Additive only; `NOT VALID` check avoids scan failure; index creation locks writes briefly. At current scale acceptable. Existing documents receive nulls and are never guessed.

**Acceptance criteria.**
- Fresh disposable database applies 0004 after 0003/backfill with no error.
- Applying 0004 twice is a no-op.
- Existing row counts are unchanged.
- New columns are nullable and absent from all API responses.
- Drizzle typecheck passes.

**Tests.** Migration smoke test in CI; a SQL assertion that existing `source_documents` rows have null new columns after migration.

**Exit criteria.** 0004 is applied to the disposable database and all Phase 2.6 tests still pass unchanged.

#### W1.2 Replace the role constraint (0005)

**Goal.** Make `secondary` and `corroborating` writable while retaining `supporting` and all legacy roles.

**Files/modules.** `lib/db/migrations/0005_phase2_7_role_constraint.sql`, role tests, CI list.

**Schema.** Section 6.2.

**Migration risks.** ACCESS EXCLUSIVE lock on drop/add; validation scan; fails if preflight found an unexpected role. Explicit approval required (D5). No row changes.

**Acceptance criteria.**
- Catalog shows exactly one `opportunity_sources_role_check`, validated, with all five roles.
- Inserts for `discovery`, `official`, `supporting`, `secondary`, `corroborating` succeed.
- An invalid role fails with a constraint violation.
- A pre-existing `supporting` row remains valid.
- The migration does not modify any row.

**Tests.** Unit/integration role matrix; migration idempotency; catalog assertion. Add these to the DB suite and update the exact CI count in W7.

**Exit criteria.** Role matrix passes; 0005 is applied before any code writes new roles.

#### W1.3 Readiness, scripts, CI migration chain

**Goal.** Prevent code/migration ordering accidents and make fresh CI databases exercise the full chain.

**Files/modules.** `provenanceSchemaReady` callers, a new `provenanceHardeningReady`, `scripts/migrate-test-db.mjs`, `.github/workflows/ci.yml`.

**Acceptance criteria.**
- Code selecting new columns is gated by hardening readiness; with 0004 absent it follows the Phase 2.6 path and does not throw.
- Test migration script applies 0004/0005 (and 0006 if used) with the guard.
- CI applies the same order.
- No secret or password is printed.

**Tests.** Guard tests remain green; a unit test simulates readiness false; CI migration step succeeds.

**Exit criteria.** W1 complete before W2–W6 code depends on the new columns.

### W2 — Publication precondition enforcement

#### W2.1 Enforce in the authority evaluator

**Goal.** No T0/T1/T2 tier is granted without a declared publication date.

**Files/modules.** `artifacts/api-server/src/lib/provenance/authority.ts`, `authority.test.mjs`, integration fixtures.

**Implementation.**
- `publicationRecorded = Boolean(input.publishedAt)`; remove the `currentCycle === "undated"` substitute.
- Include `publicationRecorded` in `officialEligible`.
- Add an explicit fallback branch: if ownership, relevance, cycle and non-syndication pass but publication is missing, return `unknown` with rule ID `publication_not_recorded`.
- Keep T3 for clearly third-party pages without publication; do not turn them into unknown.
- T2 structured/news requires publication. If a structured database page lacks it, return T3 `unverified_secondary`, not T2.
- Add `publication_not_recorded` to the rule union and type tests.
- Update `preconditions.publication` truthfulness; it must match the grant.

**Migration risks.** None; pure logic. Test fixtures must add dates where official tiers are expected.

**Acceptance criteria.**
- T0/T1/T2 with `publishedAt` behave as before.
- T0/T1 without `publishedAt` → `unknown`, rule `publication_not_recorded`.
- T2 without `publishedAt` → T3.
- T3 without publication remains T3.
- `currentCycle: "undated"` without publication never grants an official tier.
- No code path copies `retrievedAt` into `publishedAt`.

**Tests.** Table-driven unit tests for every tier × publication present/absent × undated/current/unknown cycle; integration C updated with a declared v2 date; a new integration case with missing publication and an otherwise eligible page asserting `unknown` and `run_private`.

**Exit criteria.** Authority tests and integration pass; the audit item is closed with an explicit rule ID.

#### W2.2 Verify persistence never fabricates a date

**Goal.** Ensure `published_at` remains a source declaration.

**Files/modules.** `persist.ts`, source parser (P1), tests.

**Acceptance criteria.** `publishedAt` comes only from `provenance.publishedAt` or `page.publishedAt`; a page with no declared date stores null; a retrieval timestamp never appears in `published_at`.

**Tests.** Direct persist test with no date; assertion on `source_documents.published_at`.

**Exit criteria.** W2 complete.

### W3 — Stable, deterministic, origin-aware independence

#### W3.1 Persist publisher identity and declared origin on documents

**Goal.** Make publisher identity a document-level stored fact, not a value recomputed from the current page.

**Files/modules.** `repository.ts` (`recordDocument`), `sourceDocumentsTable`, migration 0004, `persist.ts`.

**Implementation.**
- Compute publisher key once for a new document from explicit config override, then publisher metadata, then registrable domain. Store `publisher_key` and `publisher_name`.
- Canonicalize `declaredOriginUrl`; compute `declared_origin_url` and `declared_origin_publisher_key` even when the origin document has not been fetched, using the origin URL hostname. Self-origin is detected by comparing publisher keys, not raw strings.
- Store `cycle_state` from the caller's cycle detection (`current`/`undated`/`unknown`).
- On an exact duplicate, return the full cluster context and enrich new nullable metadata only. Never overwrite a non-null publisher key from a later page; if a later page disagrees, record the disagreement in the event details and keep the first established key. A publisher change is a separate reviewed migration, not a silent re-fetch side effect.
- Make cluster target selection deterministic: declared-origin cluster if exactly one; otherwise the lexicographically smallest existing cluster ID; otherwise the hash-derived cluster. Do not merge clusters silently. All exact matches contribute their publisher keys to the cluster context regardless of which target cluster is chosen.
- Never mutate document content or hash.

**Migration risks.** Nulls for existing documents; no guess. Enrichment is metadata-only and must not change a content hash or create a new version.

**Acceptance criteria.**
- New documents have a non-null publisher key when a hostname exists.
- Exact duplicate returns non-empty cluster keys when a cluster exists.
- Re-fetch does not change an established publisher key.
- A declared cross-domain origin yields an origin publisher key without requiring the origin document to exist.
- A self-canonical does not.
- `cycle_state` is exactly the detector's output.

**Tests.** Unit tests for key derivation and self/cross origin; integration test for document metadata and re-fetch stability (part of F).

**Exit criteria.** Document metadata is stable and queryable.

#### W3.2 Replace `.sort()[0]` with deterministic origin-aware assignment

**Goal.** One pure function decides independence from stored evidence only.

**Files/modules.** `independence.ts`, `independence.test.mjs`.

**Implementation.** New signature accepts an explicit `ownPublisherKey` and optional `ownPublisherBasis`; do not recompute from page metadata. Logic:
1. No own key → `unknown`, null group.
2. Declared origin exists and is not self → `syndicated_copy`, group = origin group, basis `canonical_origin`.
3. Declared origin is self → `independent`, group = own, basis = own basis or `canonical_origin`.
4. No declared origin, cluster has exactly one distinct publisher → `independent`, group = that key, basis `copy_cluster`.
5. No declared origin, cluster has more than one publisher → `unknown`, null group, basis `copy_cluster`, reason “multiple publishers, origin not declared”.
6. No cluster → `independent` with own key.
7. Conflicting declared origins for the same cluster → `unknown` for all; do not choose one.
No `sort()[0]` for selection. Sorting is allowed only for deterministic set comparison/logging.

**Acceptance criteria.** All branch cases have explicit unit tests; the lexicographically smallest key is never selected as origin without a declaration.

**Tests.** Rewrite the existing copy-cluster test that expects `mirror` to expect `unknown` unless a declared origin is added; add origin/self/conflict cases.

**Exit criteria.** Pure unit suite passes with no arbitrary origin.

#### W3.3 Recompute the whole cluster on change

**Goal.** When a new document joins or a declared origin is discovered, every source in that cluster gets a consistent status, not just the page that triggered the fetch.

**Files/modules.** `repository.ts` (new `recomputeClusterIndependence`), `persist.ts`, `source_events`.

**Implementation.**
- After recording a document and before returning the persisted bundle, load all `opportunity_sources` whose `document_id` is in the cluster and whose current document still belongs to it.
- For each source, compute independence from its own stored publisher key, the cluster's distinct publisher keys, and the cluster's declared origins.
- If a cluster has exactly one declared origin key, origin members are independent and others syndicated_copy; if multiple conflicting origins, all unknown.
- Update only changed rows; emit one `independence_updated` event per changed source with before/after group, status, basis, and reason.
- Do not change authority, visibility, reuse policy or claims.
- If a source's current document has no publisher key (legacy), derive a conservative key from the hostname only for this computation and enrich the document; never invent an origin.
- Deterministic order for processing sources (by ID) to keep event order stable in tests.

**Risks.** Cross-opportunity cluster members may be updated; this is factual provenance metadata and must be logged. No visibility change. A concurrent fetch can race; use the same transaction and re-read after updates. The event write is append-only.

**Acceptance criteria.**
- Adding publisher B to a single-publisher cluster with no origin makes both A and B unknown.
- Adding a declared origin makes the origin independent and the others syndicated_copy.
- Re-fetching any member does not change status or emit a second independence event.
- Same registrable domain across subdomains remains one group.
- A conflicting second origin makes the cluster unknown.

**Tests.** Integration F: A → A+B → A+B+origin C → re-fetch A → re-fetch B; assert statuses, groups, basis, event counts, and no flapping. Unit test cluster recomputation with three publishers and no origin.

**Exit criteria.** W3 complete; the audit's re-fetch and multi-publisher cases pass.

### W4 — Claim lifecycle, confirmation, and supersession

#### W4.1 Version comparator and stale detection

**Goal.** Order versions by declared publication when available, otherwise observation, and prevent a stale fetch from moving the source backward.

**Files/modules.** `repository.ts` (or a new pure `versions.ts`), `persist.ts`, tests.

**Implementation.**
- Pure `compareDocumentVersions(incoming, current)`:
  - both `publishedAt` non-null and different → compare them;
  - otherwise compare `retrievedAt`;
  - tie → document ID descending (deterministic).
- In persistence, load the source's current document and compare. If incoming is older than current, mark `documentIsStale = true`.
- Stale handling: store the document (already inserted), update `last_seen_at`, do not change `document_id`, do not set `last_confirmed_at`, do not extract claims, record `content_changed` with `staleVersion: true` and `currentDocumentId`.
- Non-stale new version: update source `document_id`, set `last_confirmed_at = retrievedAt` because new claims will be current.
- Exact duplicate of the current document: not stale; advance confirmations.
- Exact duplicate of an older document: stale; do not advance.
- Never copy publication into observation or vice versa.

**Acceptance criteria.** Comparator table tests; source pointer never regresses; `last_seen_at` always advances; stale events are emitted exactly once per stale fetch; no claims are created from a stale document.

**Tests.** Unit comparator matrix; integration stale re-fetch.

**Exit criteria.** Stale versions cannot alter current truth.

#### W4.2 Advance `last_confirmed_at` on same-value re-observation

**Goal.** A re-fetch of the same current content confirms existing claims without creating rows.

**Files/modules.** `repository.ts` (`persistClaimsForDocument` or a new `confirmClaimsForDocument`), `persist.ts`, tests.

**Implementation.**
- On exact duplicate of the current document, after the description evidence link is resolved, update all non-superseded `stated`/`derived` claims for that `(opportunity, source, document)` with `last_confirmed_at = greatest(last_confirmed_at, retrievedAt)` and `updated_at = now()`.
- Do not update ambiguous, rejected, or superseded claims.
- Do not create claims, evidence rows, or supersession events.
- Update `opportunity_sources.last_confirmed_at` in the same transaction.
- Idempotent: re-running with an older/equal retrievedAt does not move the timestamp backward.

**Acceptance criteria.** One claim; `last_confirmed_at` equals the later observation; no new rows; source timestamp matches; no supersession event.

**Tests.** Integration exact re-fetch; unit repository test with an in-memory/SQL fixture.

**Exit criteria.** Audit “last_confirmed frozen” closed.

#### W4.3 Supersede every prior current claim from the same source on a new version

**Goal.** A new version becomes the sole current claim set for its source and fact, including when the value repeats.

**Files/modules.** `repository.ts`, `persist.ts`, tests.

**Implementation.**
- Before inserting a new accepted claim, query current claims for the same `(opportunity, source, fact_key)` from a different document, `claim_status in ('stated','derived')`, `superseded_at is null`.
- Determine `sameValuePrior` by normalized value hash.
- `new.lastConfirmedAt`:
  - if `sameValuePrior` exists, `greatest(sameValuePrior.last_confirmed_at, new.observedAt)`;
  - otherwise `new.observedAt`.
- Insert the new claim with that value.
- Supersede **all** prior current claims for the fact (not only different values), setting `superseded_at = new.observedAt` and `superseded_by_claim_id = new.id`.
- Update only rows still non-superseded; record IDs in the returned list and one `claim_superseded` event.
- If the same new document contains two accepted claims for the same fact, neither supersedes the other (same document); both are current and represent a page-level ambiguity to be handled by Phase 3.
- Ambiguous claims never supersede accepted claims.
- Stale documents never reach this function (W4.1).

**Acceptance criteria.** Same-value new version → one current claim (the new one), old superseded, new `last_confirmed_at` later; different value → same shape with new confirmation at observation; `superseded_at` equals `new.observedAt`; no wall-clock timestamp; no prior claim from another source is touched.

**Tests.** Integration G: v1 → v2 same value → v3 different value → v1 stale re-fetch → v3 exact re-fetch. Assertions on counts, statuses, timestamps, events, source document pointer.

**Exit criteria.** Audit “observation-time supersession” and duplicate-current-claim defects closed.

#### W4.4 Source timestamp semantics

**Goal.** `opportunity_sources.last_confirmed_at` means “last retrieval whose content matched current claims,” not “last retrieval.”

**Files/modules.** `persist.ts`, tests.

**Implementation.** Compute `lastConfirmedAt` as described in W4.1; pass it conditionally; do not use `retrievedAt` unconditionally.

**Acceptance criteria.** Same hash current → advances; new current version with claims → advances; stale → does not advance; `last_seen_at` always advances; `first_seen_at` unchanged.

**Tests.** Integration G and stale test.

**Exit criteria.** W4 complete.

### W5 — Evidence projection, SQL privacy, per-fact authority, corroboration

#### W5.1 Move visibility and reuse enforcement into SQL

**Goal.** Never select hidden or `link_only` content and then filter in TypeScript.

**Files/modules.** `domain.ts`, possibly a new `provenance/read-model.ts`, migration 0004 indexes, isolation tests.

**Implementation.**
- Reuse one SQL predicate for accessible sources: `visibility = 'public' OR id IN (owner run links)`.
- Claims query joins `opportunity_sources` and filters accessibility and `reuse_policy <> 'link_only'` in SQL.
- Legacy evidence query filters the same way; for the legacy URL branch, add `NOT EXISTS` for any accessible source with the same URL and `reuse_policy = 'link_only'`.
- Never select `source_documents.text_excerpt` or any document text.
- Requirements/eligibility fetch stays per opportunity; `evidenceIds` are filtered to projected IDs.

**Risks.** SQL predicate duplication; keep it in one helper and test both query branches. `link_only` semantics remain “source visible, content withheld.” Do not hide the source itself.

**Acceptance criteria.**
- A hidden source's claims and evidence are not returned.
- A `link_only` source appears in `sources[]` with attribution/link, but none of its claims/evidence values or quotes appear.
- The SQL query plan does not select all evidence then filter in JS.
- Two users with different runs see disjoint private claims.

**Tests.** Isolation test with two users, public source, private source, link_only source, and claims for each; serialized JSON absence assertions.

**Exit criteria.** Privacy invariant passes in SQL.

#### W5.2 Project claims into `evidence[]` with compatibility IDs

**Goal.** `evidence[]` represents current claims plus labeled historical/ambiguous records, while preserving existing evidence IDs and requirement references.

**Files/modules.** `domain.ts`/read-model, `openapi.yaml`, generated Zod/client, frontend type tolerance, integration tests.

**Implementation.**
1. Load accessible, non-`link_only` claims (`claim_status <> 'rejected'`), with source and document metadata.
2. Load accessible compatibility evidence rows, including `fact_claim_id` and any legacy rows without one.
3. Load requirements/eligibility and collect referenced evidence IDs.
4. For each claim:
   - linked evidence rows from step 2;
   - primary ID = smallest referenced linked ID, else smallest linked ID, else `claim:<claim.id>`;
   - project `field = fact_key`, `value = value_text ?? original_value ?? ""`, `quote`, source URL/title/type, `retrievedAt = document.retrieved_at`, `confidence = Number(claim.confidence)`, mapped status.
   - `evidenceStatus`: `stated`/`derived` current → `source_supported`; `ambiguous` → `ambiguous`; `superseded` → `superseded`; rejected never.
   - Include superseded claims only when a linked evidence row is referenced by requirements/eligibility; otherwise omit historical noise. Document this rule.
   - For every referenced linked evidence ID not chosen as primary, add an alias entry with the same content and that ID.
5. Legacy evidence rows whose `fact_claim_id` is null: project as today, preserving their real IDs.
6. Deduplicate by output ID. If an evidence ID maps to a rejected claim, do not project it and remove it from requirement `evidenceIds`; report the count.
7. Deterministic ordering: `retrievedAt` descending, then `field`, then `id` ascending (or the existing field order if tests require; choose one and freeze it).

**Acceptance criteria.**
- Existing evidence IDs for description rows remain stable and usable.
- Requirements/eligibility `evidenceIds` all resolve to an ID in the response, or the ID belongs to a rejected/hidden source and is intentionally removed; no dangling visible IDs.
- Multiple claims for one field are allowed and labeled.
- Synthetic IDs never collide with real IDs; use a prefix that real UUIDs cannot produce.
- Rejected claims never appear.
- No internal columns appear.
- The OpenAPI required fields remain required; the response still validates.

**Risks.** Row counts and UI; duplicate legacy rows; requirement aliases; ordering. All are covered by explicit tests.

**Tests.** Integration cases for description/deadline/ambiguous/superseded/rejected; requirement alias preservation; dedup; contract validation; frontend rendering with multiple evidence rows (manual or component test).

**Exit criteria.** `evidence[]` is claim-based and backward compatible.

#### W5.3 Wire per-fact authority

**Goal.** A source's tier never transfers to a claim it does not explicitly state or a time-sensitive claim out of cycle.

**Files/modules.** `authority.ts` (runtime import), read-model, optional API fields, tests.

**Implementation.**
- For each projected claim, call `evaluateFactAuthority` with:
  - `authority = source.authority`
  - `factKey = claim.fact_key`
  - `factExplicitlySupported = claim.claim_status === 'stated'` (`derived` is not explicit support for official authority; keep it conservative)
  - `currentCycle = document.cycle_state ?? 'unknown'`
- Use the result for the optional `authority` field and for internal eligibility decisions. Do not change `evidenceStatus`; claim state and authority remain separate.
- Improve the success rule ID if needed (current helper returns `insufficient_signals` even on success; add a descriptive rule ID such as `fact_supported_by_source` without changing tier semantics).
- A third-party claim with explicit support keeps its tier; an official claim without support/out-of-cycle becomes `unknown` for that fact.

**Acceptance criteria.** Unit table for every tier × fact support × cycle; integration shows one official source with a supported fact and an unsupported/out-of-cycle fact labeled differently; source-level authority remains unchanged.

**Tests.** Unit + integration + optional contract.

**Exit criteria.** No dead per-fact authority function.

#### W5.4 Wire corroboration counting

**Goal.** Count distinct independent publisher groups supporting the same normalized fact value, without leaking hidden sources.

**Files/modules.** `independence.ts`, read-model, optional API fields, tests.

**Implementation.**
- Batch query all accessible, non-`link_only`, non-superseded `stated`/`derived` claims with non-null normalized values for the opportunity, joined to sources and independence columns.
- Group by `(fact_key, value_hash)`; collect distinct `independence_group` where `independence_status = 'independent'`.
- For each claim, `corroborationCount = max(0, groups.size - (own group is independent ? 1 : 0))`. A source never corroborates itself. Mirror, syndicated, and unknown sources never count.
- If the own group is unknown, do not subtract; count only other independent groups.
- Hidden and `link_only` claims are excluded, so a public count cannot reveal hidden support. Document this conservative scope.
- Ambiguous claims have null normalized values and get count 0.
- Expose `corroborationCount` only if D3 is approved.

**Acceptance criteria.** Two independent groups same value → each sees 1 additional; same group twice → 0; mirror/syndicated/unknown → 0; hidden third source does not increment; different values do not count; deterministic.

**Tests.** Unit function with source fixtures; integration with public + private + link_only sources; security assertion that the count is unchanged when a hidden source is added.

**Exit criteria.** Audit item closed; counts are truthful and non-leaking.

#### W5.5 Optional API fields and contracts

**Goal.** Expose the new facts without breaking old clients.

**Files/modules.** `lib/api-spec/openapi.yaml`, generated `api-zod`/`api-client-react`, read-model, contract tests.

**Schema addition (only if D3 approved):**

```yaml
Evidence:
  properties:
    authority: { type: string }                 # optional, fact-level tier
    corroborationCount: { type: integer, minimum: 0 }  # optional
    lastConfirmedAt: { type: string, format: date-time } # optional, nullable
```

Keep the existing `required` list unchanged. Do not add a required field. Regenerate clients and run typecheck. A snapshot test must prove a response without these fields still validates and that extra optional fields do not break old consumers.

**Acceptance criteria.** OpenAPI validation passes; generated types compile; old response shape remains valid; no internal publisher group or visibility leaks.

**Tests.** Contract tests for present/absent optional fields; API response validation; serialized JSON absence of internal names.

**Exit criteria.** W5 complete.

### W6 — Backfill correction and visibility event

#### W6.1 Choose Path A or B from preflight

**Goal.** Correct the backfill without rewriting an applied migration on a shared database.

**Files/modules.** Preflight note; `0003_phase2_6_provenance_backfill.sql` (Path A) or `0006_phase2_7_backfill_correction.sql` (Path B).

**Acceptance criteria.** The chosen path is recorded with the evidence that 0003 was or was not applied outside the disposable database. Path B includes a written limitation about existing synthetic sources.

**Exit criteria.** No ambiguity remains at implementation time.

#### W6.2 Correct orphan-evidence linking

**Goal.** Prefer an existing source over a synthetic one, including canonical equivalents.

**Files/modules.** Backfill SQL, test A/L.

**Implementation order for each orphan evidence row (`evidence.source_id is null`):**
1. Exact `(opportunity_id, source.url = evidence.source_url)`.
2. Canonical match: `legacy_canonical_url(source.url) = legacy_canonical_url(evidence.source_url)`. Link only when exactly one source matches. If zero, continue; if more than one, record an ambiguity and do not guess.
3. Only if no match exists, create one synthetic source with the canonicalized evidence URL, `sourceRole = 'discovery'`, `authority = 'unknown'`, `visibility = 'run_private'`, deterministic ID, and `NOT EXISTS` on both exact and canonical equivalents.
4. Link the evidence row to the chosen source.
5. Reuse the existing/created document; never modify an existing source row.

**Canonical helper.** Add `legacy_canonical_url(text)` implementing the documented subset of `canonicalizeSourceUrl`: lowercase scheme/host, strip fragment, remove known tracking parameters, sort query parameters, strip trailing slash(es). It must be `IMMUTABLE`, prefixed to avoid application use, and parity-tested against the TypeScript function on a fixture set. If parity cannot be guaranteed for an input, the fallback must be skipped, not guessed. A canonical ambiguity is reported and does not block the rest of the backfill.

**Acceptance criteria.**
- Exact match creates no synthetic row.
- Canonical match creates no synthetic row.
- No match creates exactly one synthetic row.
- Ambiguous canonical match creates no row and is reported.
- Re-running creates zero rows.
- Existing source rows and evidence values are unchanged.

**Tests.** Integration L with three orphan cases and a second-run assertion; parity test for the SQL helper.

**Exit criteria.** Audit canonical fallback closed.

#### W6.3 Fact-key guard and legacy claim semantics

**Goal.** Legacy claims obey the closed vocabulary and do not claim an unperformed normalization.

**Files/modules.** Backfill SQL, test A.

**Implementation.**
- Accept only `field` values in the closed `FACT_KEYS` set or matching `^requirements\.[a-z0-9][a-z0-9-]{0,63}$`.
- Unsupported fields create no claim; leave the evidence row unlinked and report the count. The W5 legacy-evidence projection still shows it.
- `description`: `claim_status = 'stated'` when a non-empty quote exists, otherwise `'ambiguous'`; `normalized_value = btrim(regexp_replace(value, '\s+', ' ', 'g'))`.
- All other supported fields: treat the legacy value as unresolvable; `claim_status = 'ambiguous'`, `normalized_value = null`, even when a quote exists. Do not fake a specialized normalization. This is a deliberate departure from the Phase 2.4 backfill sketch, justified by the audit fidelity finding.
- Keep `value_text = value`, `original_value = value`, `quote`, `locator = {selector:'legacy_evidence', ...}`.
- Keep `extraction_method = extractor_version = 'legacy_backfill'`.
- Keep deterministic claim IDs. Duplicate legacy evidence rows may share a claim; anchor all duplicate rows to it.
- `observed_at = extracted_at = last_confirmed_at = retrieved_at`.
- No claim supersession during backfill; history is unknown and no source-level version ordering can be proven.

**Acceptance criteria.**
- Description claim is stated and normalized.
- Non-description legacy claim is ambiguous with null normalized.
- Unsupported field has no claim.
- Every claim's fact key is valid.
- Second run adds no claims.
- Evidence rows remain unchanged except `fact_claim_id`.

**Tests.** Extend integration A with description, deadline, unsupported field, duplicate evidence; assert counts and values.

**Exit criteria.** Audit fact-key guard closed.

#### W6.4 Visibility event for legacy public promotion

**Goal.** Every legacy promotion from `run_private` to `public` has an append-only event.

**Files/modules.** Backfill SQL, source-event tests.

**Implementation.**
- Promote only rows with `visibility = 'run_private' AND source_role = 'official'` to `public`, as today.
- In the same statement/CTE, insert one `source_events` row per promoted source:
  - deterministic ID `md5('legacy-visibility:' || source.id)`,
  - `event_type = 'visibility_changed'`,
  - `details = {visibilityBefore:'run_private', visibilityAfter:'public', reason:'legacy_official_role', backfill:true}`,
  - `occurred_at = source.retrieved_at`,
  - `ON CONFLICT DO NOTHING`.
- For Path B, also insert missing events for already-public official sources that have no such event, so the audit trail is complete; never create duplicates.
- Do not grant authority, change role, or alter claims.

**Acceptance criteria.**
- One event per promoted source; second run zero new events.
- No event for non-official sources.
- Event details contain no private content.
- The event type passes the existing `source_events_type_check`.

**Tests.** Integration A visibility event assertion; second-run idempotency.

**Exit criteria.** Audit item 8 closed.

#### W6.5 Backfill verification

**Goal.** Prove the backfill did not damage existing data.

**Checks.**
- Opportunity count unchanged.
- Existing `opportunity_sources` rows unchanged; new synthetic count equals the reported unresolved orphan count (Path A) or is explained (Path B).
- `evidence_records` count and values unchanged; only `source_id`/`fact_claim_id`/`document_id` may be populated.
- Every evidence row has a claim unless its field is unsupported; report skipped counts.
- Every claim's source and document belong to the same opportunity.
- One discovery per candidate; one `created_new` decision per previously undecided opportunity.
- One visibility event per promoted official source.
- Second run: zero new rows/events, zero modified timestamps except no-op `updated_at` changes (avoid `UPDATE ... SET updated_at = now()` on no-op rows; use `WHERE` predicates that match only changes).
- No opportunity scalar and no `last_verified_at` was updated.

**Exit criteria.** W6 complete; test A/L and second-run assertions pass.

### W7 — Test closure, CI, and audit sign-off

**Goal.** Make the P0 work provable and prevent silent skips.

**Files/modules.** `artifacts/api-server/src/lib/provenance/*.test.mjs`, `provenance.integration.test.mjs`, `isolation.integration.test.mjs`, `queue.integration.test.mjs`, `.github/workflows/ci.yml`, `package.json` scripts.

**Work.**
- Add unit tests for W2, W3.2, W3.3, W4.1, W5.3, W5.4, W6.2, W6.3, W6.4, W8, W9, W10.
- Add integration tests F (independence), G (lifecycle), H (claim evidence projection), I (per-fact authority/corroboration), L (backfill correction). Reuse A/B/C/D/E where possible; update their expectations rather than duplicating.
- Add security tests: two users, public/private/link_only claims, hidden counts, serialized JSON absence, role constraint, backfill no private content.
- Update `test:db` and the CI list with the new file names if new integration files are added.
- Update the exact CI assertions (`# tests N`, `# pass N`) from 21 to the new total. Never weaken the “0 skipped” assertion.
- Ensure `REQUIRE_DB_TESTS=1` remains; all DB tests must run against the disposable container; no mock DB for integration.
- Run `pnpm --filter @workspace/api-server typecheck`, unit suite, DB suite, and the guard tests.
- Record the audit §6.5 item-by-item status in the implementation report (not this plan). Any open item needs an explicit exception.

**Acceptance criteria.**
- Unit tests pass with no DB.
- DB tests pass with all tests executed, none skipped, exact count matching CI.
- Two consecutive backfill runs are idempotent.
- Fresh migration chain applies cleanly.
- No test depends on execution order beyond the serial DB runner.
- No secret/password appears in output.

**Exit criteria.** P0 is releasable; audit §6.5 items 1–9 are either closed or have a written exception.

---

## 8. P1 work packages

### W8 — Adapter publisher/publication metadata and ownership hardening

**Goal.** Fetch declared publisher, publication date, origin, HTTP status and content type without inventing authority.

**Files/modules.** `artifacts/api-server/src/lib/research-source.ts`, `sources/types.ts`, `sources/official-page.ts`, `research-engine/job-runner.ts`, `research-engine/persist.ts`, parser tests, authority tests.

**Implementation.**
- Extend `ReadableSourcePage` and the HTML parser with optional fields already declared on `SourcePageView`.
- Parse declared values only:
  - `publishedAt`: `<meta property="article:published_time">`, JSON-LD `datePublished`, a visible `<time datetime>` near the title; validate a real date; no `retrievedAt` fallback.
  - `publisherName`: JSON-LD publisher/organization, `<meta property="og:site_name">`, visible footer legal entity only if labeled; preserve raw for audit but never treat it as ownership.
  - `declaredOriginUrl`: `rel=canonical` only when it is cross-domain relative to the page; a self-canonical is marked self and is not syndication.
  - `httpStatus`, `contentType` from the fetch response; do not infer.
- `OfficialPageAdapter.fetch` must return the optional fields instead of dropping them.
- `job-runner` passes them to persistence; no other behavior change.
- Remove the implicit `ownership.publisherMetadata = Boolean(publisherName)` bridge. Ownership must come from explicit provenance or a verified cross-link/allowlist. A page publisher name alone keeps the source unknown.
- Publisher name may still establish publisher identity for independence grouping; it does not establish authority.

**Risks.** False positives; future dates; conflicting metadata; canonical loops; different date formats. Every parser rule needs a negative test. A publisher name change must not alter a stored publisher key (W3).

**Acceptance criteria.**
- Parsed metadata survives the adapter and is persisted on the document.
- Missing/malformed metadata stays null.
- Cross-domain canonical triggers syndication; self-canonical does not.
- Publisher name alone does not satisfy ownership.
- Explicit ownership + declared publication + primary/secondary flags still reach the expected tier.
- No `retrievedAt` is copied into `publishedAt`.

**Tests.** Unit parser fixtures; adapter pass-through; integration authority with and without metadata.

**Exit criteria.** Official promotion is possible without loosening the truth rules.

### W9 — Run-view discovery counts

**Goal.** Count every provider discovery, not just the first candidate row.

**Files/modules.** `research-engine/run-view.ts`, queue integration tests.

**Implementation.** When hardening readiness is true, aggregate `candidate_discoveries` by `source_key` for `discovered`; join `research_candidates` for `persisted` counts. Keep the response shape. Fall back to the current query when the provenance schema is absent. No queries/snippets are exposed in the run view beyond the existing owner-scoped behavior.

**Risks.** Existing runs show different (larger) counts; that is the correction. A provider may discover the same URL twice; the unique `(run,source,url,query)` collapses identical rows, which is intended.

**Acceptance criteria.** Two providers returning the same URL show one discovery for each provider, and persisted counts reflect the candidate status for both. Existing single-provider runs are unchanged. API shape unchanged.

**Tests.** Extend queue integration test B/G; assert counts per source.

**Exit criteria.** Audit §6.3 run-view count finding closed.

### W10 — Minimal `quote_only` trim

**Goal.** A `quote_only` source never returns the 1200-character description as public evidence value.

**Files/modules.** Read-model (W5), `persist.ts` (description extraction may remain internal), tests, frontend tolerance.

**Implementation.**
- For `quote_only`, `value` for a description claim is the claim's quote (or a bounded original value for non-description), not `value_text` with the full page excerpt.
- `quote` remains the verbatim claim quote; do not add ellipses.
- `link_only` remains no content.
- `excerpt` remains current behavior until P2; no source is marked `excerpt` in this phase.
- Keep the internal document excerpt; it is never returned.

**Acceptance criteria.** `quote_only` response value length is bounded and equals/derives from the claim quote; the full 1200-character description is never serialized; `link_only` still hides content; tests for all three policies.

**Tests.** Detail integration with three sources and policies; API snapshot.

**Exit criteria.** Audit §6.6 “next phase should trim quote_only” closed.

---

## 9. P2 backlog

These are explicitly outside Phase 2.7 and must not be implemented now.

1. **Full reuse policy and terms.** Add per-source `terms_status`, forbid public visibility for restricted/unknown terms, implement distinct `excerpt` rendering with size limits and attribution, and demote on terms changes with an event. Architecture §7.3.3.
2. **RLS and append-only triggers.** Add database-level enforcement for `visibility`, claim immutability, and event append-only, after a second consumer or public sharing exists.
3. **Identity-decision unique constraint.** Add a unique key (run/candidate/decision) and handle races with `ON CONFLICT`, once reconciliation relies on the table.
4. **`program_page` detection and dead code.** Implement or remove `program_page`, remove dead negative-signal constants and empty publisher overrides, and clean test residue.
5. **HTTP/E2E and production rehearsal.** Route-level tests, browser tests for multiple evidence rows, and a reviewed production migration rehearsal with a backup/rollback plan.
6. **Public projection guard for `officialUrl`/`description`.** Before public sharing, ensure opportunity scalars do not expose run-private page text or a hidden URL. Today they are not upgraded from claims, but they are still populated from the first fetched page.
7. **Requirement evidence hygiene.** If rejected/hidden evidence references remain after W5, add a data review and a migration that removes them; do not expose them.
8. **Cluster merge cleanup.** If Path B leaves synthetic or split clusters, design a separately reviewed merge procedure with events.

---

## 10. API compatibility

### 10.1 No public API shape change

These changes are internal or semantic within the existing schema:

- Publication enforcement (authority values, not response shape).
- Independence stability and fail-closed status.
- Claim lifecycle and source timestamps.
- Role constraint replacement; new role strings may appear in `Source.sourceRole` (the field is already a string; clients branch on `official`/`discovery` and keep working).
- Backfill corrections.
- Adapter metadata; it is not exposed directly.
- Run-view count values; the shape is unchanged.
- SQL `link_only` filtering; the shape is unchanged, content is withheld.
- `quote_only` trimming; the fields are unchanged, values are shorter.
- A new synthetic evidence ID prefix (`claim:`); IDs are opaque per the spec. Existing real IDs are preserved where linked.

### 10.2 Compatible additive API changes (require approval)

Only if D3 is approved:

- `Evidence.authority?` (fact-level tier string)
- `Evidence.corroborationCount?` (integer, minimum 0)
- `Evidence.lastConfirmedAt?` (date-time, nullable)

All are optional; the existing `required` list is unchanged. `openapi.yaml`, `api-zod`, `api-client-react` and any generated schemas must be regenerated and typechecked. Old consumers that ignore unknown fields remain compatible. No new required field, endpoint, parameter, or response envelope.

### 10.3 Breaking changes explicitly forbidden

- Removing or renaming existing `evidence[]` required fields.
- Removing existing evidence IDs that requirements reference.
- Changing `Source`/`OpportunityDetail` required fields.
- Changing visibility semantics in a way that exposes hidden content.
- Returning internal columns (`document_id`, `visibility`, `reuse_policy`, `independence_group`, `publisher_key`, `cycle_state`).
- Adding a required `Evidence.authority`/`corroborationCount` field.
- Changing the run-view response shape.

### 10.4 Frontend behavior

The frontend currently renders evidence value/quote/source links. It must tolerate multiple rows per field and unknown optional fields. No UI requirement is added in Phase 2.7; displaying authority/corroboration is a product decision after D3.

---

## 11. Test matrix

| Area | Unit | Integration (real PostgreSQL) | Security / contract |
| --- | --- | --- | --- |
| Publication | tier × date × cycle table | eligible page without date → unknown/run_private | no retrieval time copied to published_at |
| Independence | own key, origin, self, multi-publisher, conflict, overrides | F: A → A+B → origin C → re-fetch | no arbitrary origin; event stability |
| Lifecycle | comparator, stale detection, confirmation math | G: v1→v2 same→v3 different→stale v1→exact v3 | timestamps deterministic; no wall clock |
| Evidence projection | status mapping, ID selection, alias rules | H: description/deadline/ambiguous/superseded/rejected; requirements refs | no internal fields; rejected absent; two-user isolation |
| Per-fact authority | every tier × support × cycle | official source supported vs unsupported fact | no source-level authority transfer |
| Corroboration | group counting, self exclusion, unknown/mirror | I: public+private+link_only groups | hidden source does not change public count |
| SQL visibility | — | owner vs stranger claims/evidence; link_only | no select-all-then-filter; no hidden URL/query/snippet |
| Backfill | SQL canonical parity fixtures | A/L: exact, canonical, no match, ambiguous, fact-key guard, event, second run | no private content in events; no scalar updates |
| Role CHECK | — | all five roles + invalid | catalog shows one validated constraint |
| Adapters (P1) | parser fixtures, negative dates, self/cross canonical | metadata reaches document; publisherName alone unknown | no fabricated date; no ownership grant |
| Run counts (P1) | — | multi-provider discoveries/persisted | shape unchanged |
| API contract | — | response validation, optional fields | required fields unchanged; old shape valid |

**Execution rules.**
- DB tests run only against the disposable container through the hardened guard, serially (`--test-concurrency=1`).
- `REQUIRE_DB_TESTS=1`; any skip fails CI.
- CI asserts exact tests/pass counts and zero skipped. Update the numbers only when tests are intentionally added.
- No test may depend on `/tmp/oa_pg_test_password` being deleted or printed.
- Backfill tests must run the migration twice on the same database and assert zero new rows/events.

---

## 12. Execution order and gates

### Recommended order

1. **W0 preflight** and approval of D1–D7.
2. **W1** schema 0004 + role 0005 + readiness/CI chain. This is low-risk and unblocks all code.
3. **W2** publication enforcement. Small, pure, and establishes the truth rule before anything else uses authority.
4. **W3** independence stability and cluster recomputation. Required for corroboration.
5. **W4** lifecycle and timestamps. Required for claim projection.
6. **W5** evidence projection, SQL privacy, per-fact authority, corroboration, optional fields. This is the largest change and depends on W2–W4.
7. **W6** backfill correction and visibility event. Do this after claim semantics and projection are fixed so the corrected legacy rows are interpreted correctly.
8. **W7** test closure, CI counts, audit sign-off.
9. **P1**: W8 adapter metadata, W9 run-view counts, W10 quote trim. W8 can start after W2/W3; W9 is independent; W10 requires W5.
10. **P2** only after Phase 2.7 is accepted.

### Gates

- **Gate A (after W1):** fresh database migration chain applies; role matrix passes; no test skipped.
- **Gate B (after W2–W4):** authority, independence and lifecycle unit/integration tests pass; no regressions in Phase 2.6 tests.
- **Gate C (after W5):** claim-based evidence, SQL privacy, per-fact authority and corroboration tests pass; contract unchanged or additively changed with approval.
- **Gate D (after W6):** backfill idempotent; canonical/fact-key/event tests pass; counts preserved.
- **Gate E (after W7):** typecheck, unit suite, full DB suite with exact count and zero skips, CI green.

No gate may be passed by disabling a test, deleting a failing assertion, using a mock for DB integration, or applying a migration to a non-disposable database.

---

## 13. Remaining architectural risks after Phase 2.7

1. **Strict publication reduces official coverage.** Until W8, no fetched page can be official. Even with W8, pages without declared dates stay T3/unknown. This is a truthfulness tradeoff, not a bug.
2. **Fail-closed independence reduces corroboration.** Multi-publisher copy clusters without a declared origin become unknown. Future reconciliation will see fewer independent supports; this is safer than an arbitrary origin.
3. **No terms-aware visibility.** `opportunity_sources` still lacks a per-source `terms_status`; public visibility can be granted without a licensing check. W5 closes link_only SQL leakage and W10 trims quote_only, but full terms policy is P2.
4. **No RLS/triggers.** Privacy remains enforced by application SQL. A future consumer or direct DB access would bypass it until P2.
5. **No reconciliation.** Per-fact authority and corroboration are computed and exposed (if approved) but do not select a resolution or update scalars. `deadline`, `cost`, `applicationUrl`, `eligibilityStatus`, `availabilityStatus` remain unresolved/unknown. This is deliberate.
6. **Comparator limitation.** When publication dates are missing, supersession falls back to observation time. A missing date can never prove publication freshness. W8 improves coverage but cannot eliminate undated pages.
7. **Stale-version policy.** Stale versions are stored but not extracted into current claims. If a stale version contains a fact absent from the current version, that fact is not current. This is the correct conservative behavior, but it means re-extraction from stored content would be needed for historical analysis.
8. **Legacy backfill limitations.** Path B cannot merge synthetic sources created by the old backfill; Path A rewrites an unapplied migration and requires a disposable reset. Legacy non-description claims are ambiguous with null normalization; they are evidence, not verified facts.
9. **Evidence aliases and requirement IDs.** The compatibility design preserves referenced IDs, but rejected/hidden evidence IDs are removed from requirements. A data review may be needed if legacy requirements reference rejected evidence.
10. **Cluster-wide recomputation can touch multiple opportunities.** It changes only independence metadata and events, never visibility or content, but it should be monitored. A concurrent fetch can still race; the transaction re-read and deterministic update reduce, but do not eliminate, that risk.
11. **Role constraint replacement is schema-destructive at the constraint level.** It preserves rows, but rollback after new roles are written is not safe. It requires a maintenance window at scale.
12. **No identity uniqueness.** Two workers can still append duplicate identity decisions. This is deferred until reconciliation relies on the table.
13. **Latent scalar exposure.** `officialUrl` and `description` are populated from the first fetched page. They are not claim-projected and could expose run-private content if public sharing is enabled before P2's guard.
14. **API optional fields require approval.** Without D3, per-fact authority/corroboration are internal only; the audit's “presented as verified facts” risk is reduced but not fully observable to clients.

---

## 14. Краткое резюме

**P0 (обязательно до Phase 3):** стабильная и детерминированная независимость издателей (без `.sort()[0]`, fail-closed при неизвестном origin); строгая проверка даты публикации для T0/T1/T2; реальное подключение per-fact authority и подсчёта corroboration; корректные `last_confirmed_at` и supersession по дате публикации/версии; проекция `fact_claims` в публичный `evidence[]` с сохранением старых evidence ID; исправленный backfill (canonical fallback, fact-key guard, visibility event); замена legacy role CHECK с сохранением `supporting`; полный набор unit/integration/security тестов.

**P1:** метаданные публикации/издателя из адаптеров с запретом выводить ownership из одного publisher name; корректные counts обнаружений в run-view; минимальное урезание `quote_only` до цитаты.

**P2:** полноценные `quote_only`/`excerpt` и terms policy, RLS/триггеры, unique constraint для identity decisions, `program_page` и чистка мёртвого кода, HTTP/E2E и production rehearsal, защита `officialUrl`/`description` перед публичным шарингом.

**Рекомендуемый порядок:** preflight и решения D1–D7 → миграции 0004/0005 и readiness/CI → publication → independence → lifecycle → evidence projection + per-fact authority + corroboration + SQL privacy → backfill correction + visibility event → тесты/CI/аудит-закрытие → P1.

**Оставшиеся архитектурные риски:** строгая публикация и fail-closed независимость уменьшают число официальных/подтверждающих источников; полной terms/RLS-защиты пока нет; reconciliation и scalar projection остаются на Phase 3; без даты публикации supersession опирается на время наблюдения; Path B не может слить уже созданные синтетические источники; замена role CHECK требует окна обслуживания.

---

**Остановка.** Реализация Phase 2.7 не начата. Документ создан; код, тесты, конфигурация, миграции и данные не изменялись; миграции не применялись; deployment/commit/push не выполнялись; контейнеры и `/tmp/oa_pg_test_password` не затрагивались; Phase 3 не начата. Ожидается разрешение на реализацию Phase 2.7.
