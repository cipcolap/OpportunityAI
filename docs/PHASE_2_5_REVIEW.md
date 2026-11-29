# Phase 2.5 — Architecture Clarification Before Implementation

**Status:** Design only. No application source, Drizzle schema, migration, database, container, deployment, or Git state was modified. This document records the decisions that resolve the Phase 2.4 open questions and updates the companion design in [PHASE_2_4_ARCHITECTURE.md](PHASE_2_4_ARCHITECTURE.md).

**Purpose:** Freeze the rules that implementation must follow for authority, independence, fact lifecycle, extraction, privacy, and scope, so that Phase 2.4 can be implemented without re-litigating semantics later.

---

## 1. Decision summary

| ID | Decision | Phase 2.4 section updated |
| --- | --- | --- |
| D1 | Authority is a per-document, per-fact decision with five values and five preconditions; a domain is never sufficient | 2.4, 6.1 |
| D2 | Independence is a publisher-level property with explicit copy/syndication detection and an `unknown` state that never counts | 2.4.5, 6.2 |
| D3 | Facts have an explicit claim lifecycle plus separate published/observed/extracted/last-confirmed timestamps; history is never deleted | 4.2, 4.3, 4.5 |
| D4 | Extraction is a quote-bound contract with deterministic validation; unsupported facts yield no claim; rejected claims are retained | 4.7 |
| D5 | Visibility is enforced in SQL, not frontend filtering; licensing gates public reuse; snippets/queries never leave the owner's run | 7.3 |
| D6 | Minimum viable schema protects only irreversible provenance on day one; derived/audit tables ship with reconciliation | 12 |

---

## 2. D1 — Authority tiers

### 2.1 Values and numeric mapping

| Value | Tier | Numeric |
| --- | --- | --- |
| `official_primary` | T0 | 0 |
| `official_secondary` | T1 | 1 |
| `third_party_structured` | T2 | 2 |
| `third_party_unverified` | T3 | 3 |
| `unknown` | none | no tier |

### 2.2 Preconditions (all required)

1. **Ownership** is proven from page-level evidence: structured-data publisher/organization, footer legal entity, byline affiliation, or a verified cross-link from an existing T0 page. A configured organizer-domain allowlist can confirm ownership. A `.gov`/`.edu`/`.org` host alone proves nothing.
2. **Relevance**: the page is about this opportunity, not a directory, category, or a different program.
3. **Cycle**: the page addresses the current cycle/year, or the program is explicitly undated/always-open.
4. **Publication**: `published_at` is recorded when declared; a stale page never outranks a newer official page for the same fact.
5. **Fact support**: the page explicitly states the fact. Authority never licenses inference.

If any precondition is missing, the result is `unknown` (or `third_party_unverified` when the page is clearly third-party). It never supplies official weight; it can count only as a non-official claim when independence is separately established.

### 2.3 Ordered assignment rules

First match wins; the rule ID is stored in `authority_reason` and in `source_events`.

| Order | Rule ID | Result | Criteria |
| --- | --- | --- | --- |
| 1 | `organizer_primary_page` | T0 | Ownership + primary program page + current cycle + not a listing |
| 2 | `organizer_secondary_property` | T1 | Ownership + official portal/PDF/subdomain/FAQ, not the primary page |
| 3 | `institutional_publisher` | T1 | Government/university/funder owns, funds, or administers the program, proven by ownership evidence plus an administering statement |
| 4 | `affiliated_partner` | T1 | Partner explicitly named on T0/structured data as administrator or co-organizer, confirmed on its own page |
| 5 | `structured_database` | T2 | Independent database/aggregator with structured data and a visible editorial/update process |
| 6 | `established_news` | T2 | Named byline + publication date + editorial organization; reports rather than syndicates |
| 7 | `unverified_secondary` | T3 | Blogs, social posts, forums, directories, snippets, unverified aggregators |
| 8 | `insufficient_signals` | `unknown` | Ownership/relevance/cycle missing or contradictory |

### 2.4 Publisher-kind mapping

| Publisher kind | Default | Condition that changes it |
| --- | --- | --- |
| Official organizer website | T0 for the primary program page | Other pages on the domain are T1 or T3 by role |
| Government or university website | T1 | Only if the institution owns/funds/administers the program; otherwise T3 (listing) or T2 (structured database) |
| Official application portal | T1 | T0 only if it is also the primary program page |
| Recognized partner organization | T1 | Only with an explicit administrator/co-organizer role; otherwise T2/T3 |
| Independent opportunity database | T2 | T3 without structured data or editorial process |
| News article | T2 | T3 for syndicated, uncredited, or opinion content |
| Social media post | T3 | Never higher |
| Search result / aggregator snippet | T3 | Snippet is discovery metadata, never evidence |

### 2.5 Negative rules

None of the following may produce official authority: the official-page adapter, provider rank, the word "official", a TLD/scheme, an application form, a directory link, or a copied press release.

### 2.6 Demotion and human override

- Authority is evaluated per document version; the link stores the current result and `source_events.role_assigned` records every change (before/after + rule ID).
- Losing ownership evidence demotes immediately and triggers reconciliation.
- A human override is a `manual` event with actor and reason, never an in-place silent edit.

---

## 3. D2 — Source independence

### 3.1 Definition

`independence_group` identifies the **publisher**, not the domain or adapter. Assignment order:

1. Structured-data publisher/organization, byline affiliation, or footer legal entity, normalized to a stable publisher key.
2. Registrable domain (eTLD+1).
3. Versioned publisher-group config when one company operates several domains.
4. Otherwise `null` + `independence_status = 'unknown'`; never counts.

### 3.2 Copied and syndicated content detection

| Signal | Effect |
| --- | --- |
| Identical `content_hash` | Same copy cluster |
| `content_fingerprint` similarity at or above policy threshold (initial: Jaccard ≥ 0.90 or simhash Hamming ≤ 3) | Same copy cluster |
| `rel=canonical`, "originally published by", named wire service, press-release template | `syndicated_copy` of the origin |
| Identical text under different domains without independent byline | `mirror` |

A copy cluster is **one independence unit**. A syndicated copy inherits the origin's publisher group and never adds a confirmation.

### 3.3 Counting rules

- Corroboration counts only `independence_status = 'independent'` sources with distinct non-null groups.
- Provider keys, URLs, and `candidate_discoveries` rows never count.
- T0 and T1 from the same organizer are one authority family.
- `unknown` is never displayed as corroboration.

### 3.4 Change over time

New evidence (canonical link, byline, matching fingerprint) can merge or split groups. The change writes `source_events.independence_updated` (before/after + basis) and re-runs reconciliation; a resolution that loses corroboration is downgraded with a `fact_resolution_events` row. Nothing is silently recounted.

---

## 4. D3 — Historical fact lifecycle

### 4.1 Timestamp separation

| Timestamp | Meaning |
| --- | --- |
| `source_documents.published_at` | Date the source declares (may be null) |
| `source_documents.retrieved_at` | First system observation of the version |
| `fact_claims.observed_at` | Document version observation time |
| `fact_claims.extracted_at` | Extraction run time |
| `fact_claims.last_confirmed_at` | Last re-observation of the same value |
| `fact_resolutions.first_observed_at` / `last_evaluated_at` / `last_confirmed_at` | First eligible support / last reconciliation / latest confirmation |

Publication is never substituted by observation; `last_confirmed_at` never advances because reconciliation ran.

### 4.2 Claim state machine

```mermaid
stateDiagram-v2
  [*] --> extracted
  extracted --> validated: quote + locator + normalization pass
  extracted --> rejected: validation fail
  extracted --> ambiguous: explicit but unresolvable
  validated --> eligible: policy thresholds met
  eligible --> active: used by a resolution
  validated --> rejected: human review
  active --> rejected: human review
  active --> superseded: newer version from same source
  eligible --> superseded: newer version before selection
  superseded --> historical
  rejected --> historical
  ambiguous --> historical
  historical --> [*]
```

Notes:

- `extracted`, `validated`, `eligible`, `active`, and `historical` are storage-derived states, not mutable flags.
- `superseded` is same-source only; another publisher can never supersede a claim.
- No transition deletes a claim. Rejection is reversed only by a recorded human decision.

### 4.3 Resolution state machine

```mermaid
stateDiagram-v2
  [*] --> unknown
  unknown --> single_source: first eligible claim
  unknown --> verified_official: official claim
  single_source --> corroborated: second independent group agrees
  single_source --> verified_official: official claim agrees
  corroborated --> verified_official: official claim agrees
  single_source --> conflicted: current values disagree
  corroborated --> conflicted: current values disagree
  verified_official --> conflicted: same official tier disagrees
  conflicted --> verified_official: official claim resolves
  conflicted --> single_source: competitors superseded or rejected
  conflicted --> corroborated: remaining independents agree
  conflicted --> unknown: no support remains
  verified_official --> outdated: stale or unavailable
  corroborated --> outdated: stale or unavailable
  outdated --> verified_official: reconfirmed
  outdated --> corroborated: reconfirmed by independents
  outdated --> unknown: support gone
```

Every transition writes `fact_resolution_events` with the authority tier, independence count, reason, and policy version.

### 4.4 Document/source state machine

```mermaid
stateDiagram-v2
  [*] --> discovered
  discovered --> retrieved: page fetched and hashed
  retrieved --> current: claims extracted or indexed
  current --> changed: new content hash
  changed --> current: new version claims
  current --> unavailable: 404/410/closed or repeated failure
  unavailable --> current: recovery observed
  current --> demoted: authority evidence lost
  demoted --> current: authority restored
```

Unavailability never deletes a claim; it only affects eligibility/freshness.

### 4.5 Worked example: deadline change

| Step | Data | Resolution | User-visible evidence |
| --- | --- | --- | --- |
| Initial | v1 published 2026-09-01, observed 2026-09-03; claim A `2027-03-15` | `verified_official` = 2027-03-15 | A: `source_supported` |
| Update | v2 published 2026-10-20; claim B `2027-03-30`; A `superseded_at`, `superseded_by_claim_id = B` | `verified_official` = 2027-03-30; event `official_supersedes` | A: `superseded`, B: `source_supported` |
| Later | Re-observation of v2 advances B's `last_confirmed_at` only | No value change | No duplicate claim |

Users see that the deadline changed through the existing `evidence[]` array (same `field`, two rows, `evidenceStatus`), with no API change.

---

## 5. D4 — Extraction contract

### 5.1 Required record

| Field | Rule |
| --- | --- |
| `fact_key` | Controlled vocabulary only |
| `original_value` | Verbatim substring of the quote/source value |
| `normalized_value` | Reproducible from `original_value` by a named rule |
| `quote` | Exact substring of the stored excerpt; null only with a resolvable structured-data selector |
| `document_id` + `content_hash` | Exact version |
| `locator` | `{heading, paragraph, charStart, charEnd, selector}` |
| `extracted_at` | Extraction time |
| `extraction_method` + `extractor_version` (+ model when assisted) | Reproducibility |
| `confidence` | Internal only; never a user-facing score |
| `claim_status` | `stated`, `derived`, `ambiguous`, `rejected` |

### 5.2 Rules

1. No quotation → no evidence-backed claim.
2. No inference of deadlines, costs, eligibility, funding, countries, or ages.
3. Explicit (`stated`) vs. computed-by-rule (`derived`) vs. judgment (`ambiguous`) are distinct.
4. Conflicting values are all retained.
5. Normalization must be traceable to the original text.
6. Missing facts remain `unknown`.
7. Model-assisted claims must pass the same quote-substring validation; failures are rejected, not repaired.
8. Rule/model changes bump `extractor_version`; claims are never rewritten in place.
9. No cross-document completion.
10. Confidence is internal.

### 5.3 Validation pipeline

```text
schema check
  -> quote exact substring          (fail -> rejected: quote_not_verbatim)
  -> original_value inside quote    (fail -> rejected: value_not_in_quote)
  -> locator resolves               (fail -> rejected: locator_invalid)
  -> normalization reproduces value (fail -> rejected: normalization_untraceable)
  -> fact explicit in text          (fail -> rejected: unsupported_inference)
  -> cycle/relevance for current facts (fail -> ambiguous | rejected: out_of_cycle)
  -> persist
```

### 5.4 Contract examples

**Deadline (valid)**

```json
{
  "fact_key": "deadline",
  "original_value": "15 March 2027",
  "normalized_value": "2027-03-15",
  "quote": "The application deadline is 15 March 2027 at 23:59 CET.",
  "document_id": "doc_01H...",
  "locator": { "heading": "How to apply", "paragraph": 4, "charStart": 812, "charEnd": 876 },
  "extracted_at": "2026-10-30T09:12:00Z",
  "extraction_method": "deterministic_rule",
  "extractor_version": "extract-1",
  "confidence": 0.96,
  "claim_status": "stated"
}
```

**Cost (structured data, no quote)**

```json
{
  "fact_key": "cost.amount_total",
  "original_value": "500",
  "normalized_value": "500.00",
  "unit": "total",
  "currency": "EUR",
  "quote": null,
  "locator": { "selector": "jsonld:offers[0].price" },
  "extraction_method": "structured_data",
  "extractor_version": "extract-1",
  "claim_status": "stated"
}
```

**Eligibility (set-valued)**

```json
{
  "fact_key": "eligibility.countries",
  "original_value": "Germany, Austria, and Switzerland",
  "normalized_value": "DE|AT|CH",
  "value_json": ["DE", "AT", "CH"],
  "quote": "Open to students from Germany, Austria, and Switzerland.",
  "locator": { "heading": "Eligibility", "paragraph": 1, "charStart": 204, "charEnd": 262 },
  "extraction_method": "deterministic_rule",
  "extractor_version": "extract-1",
  "claim_status": "stated"
}
```

**Ambiguous (retained, never wins)**

```json
{
  "fact_key": "deadline",
  "original_value": "spring 2027",
  "normalized_value": null,
  "quote": "Applications open in spring 2027.",
  "locator": { "heading": "Dates", "paragraph": 2, "charStart": 90, "charEnd": 123 },
  "claim_status": "ambiguous"
}
```

**Rejected (audit trail)**

```json
{
  "fact_key": "deadline",
  "original_value": "31 March 2027",
  "normalized_value": "2027-03-31",
  "quote": "The application deadline is 15 March 2027 at 23:59 CET.",
  "claim_status": "rejected",
  "rejection_reason": "value_not_in_quote",
  "rejected_by": "rule",
  "rejected_at": "2026-10-30T09:12:01Z"
}
```

**Absent fact:** no row. A page with no cost statement produces no `cost.*` claim and the resolution stays `unknown`.

---

## 6. D5 — Privacy and access control

### 6.1 Visibility

- `public`: T0/T1 sources and officially linked secondary sources whose `reuse_policy` and terms allow display.
- `run_private`: every discovery source, third-party source, and other users' research sources; includes queries, snippets, raw metadata, and documents.
- New source links start `run_private`; promotion is an authority transition recorded in `source_events`.

### 6.2 SQL enforcement invariant

Every detail/export projection filters at the database:

```sql
opportunity_sources.opportunity_id = :opportunityId
AND (
  opportunity_sources.visibility = 'public'
  OR opportunity_sources.id IN (
    SELECT rro.source_id
    FROM research_run_opportunities rro
    JOIN agent_runs ar ON ar.id = rro.run_id
    WHERE rro.opportunity_id = :opportunityId AND ar.user_id = :userId
  )
)
```

Evidence and claims are selected only through accessible source IDs (plus the legacy URL branch). No application-level "fetch all then filter" is permitted. Documents, claims, discoveries, and identity decisions are never returned directly.

### 6.3 Security and privacy invariants

1. A non-owner never receives another user's `run_private` source, claim, document, query, or snippet.
2. A run owner always sees their own private sources, as today.
3. Public official provenance is visible to any user who can see the opportunity.
4. Hidden sources never appear in counts, ordering metadata, error text, or logs sent to the client.
5. A hidden claim may affect resolution status, but its URL/query/snippet is never emitted.
6. `reuse_policy` and terms status gate public display; `restricted`/unknown terms stay private.
7. Only bounded quotes with attribution are served; full text is never returned.
8. Provider snippets are owner-only discovery metadata.
9. Deleting a run removes that user's private view without removing public provenance.
10. Every visibility/licensing change writes a `source_events` row.
11. Any user-authored notes or annotations, if introduced later, are run-private by default and follow the same SQL predicate.

### 6.4 Licensing

- `reuse_policy` values: `link_only`, `quote_only` (default), `excerpt`.
- Public reuse requires authority **and** permitted reuse; the API never exceeds the policy.
- A terms/licensing change demotes visibility with an event rather than silently continuing to serve content.

---

## 7. D6 — Operational complexity and minimum viable schema

### 7.1 Day one (cannot be reconstructed)

| Object | Why |
| --- | --- |
| `source_documents` (`published_at`, `content_fingerprint`, `copy_cluster_id`, `page_kind`) | Page versions and fingerprints disappear when content changes |
| `candidate_discoveries` | Provider/query history is destroyed by today's status skip |
| `source_events` | Availability/role/independence transitions are historical facts |
| `fact_claims` | Claims are bound to a stored version; documents must be stored first |
| `opportunity_identity_decisions` | Link/no-link signals exist only at decision time |
| `opportunity_sources.visibility` + SQL enforcement | Private sources must not leak as soon as they are written |
| `evidence_records`/`research_candidates`/run-link document columns | Anchor projections and run history to provenance |

### 7.2 Deferred

| Object | Defer to | Why |
| --- | --- | --- |
| `fact_resolutions` | 2.4.4 | Derived from claims |
| `fact_conflicts` | 2.4.4 | Derived; needed for stable IDs once conflicts exist |
| `fact_resolution_events` | 2.4.4 | No resolution transitions before reconciliation |
| `source_registry.publisher_group` / `publisher_groups` table | Later | Versioned config is enough initially |
| Full document text | Not in 2.4 | Retention/licensing decision |
| Re-verification scheduler, retention jobs | 2.4.7+ | Operational work |

### 7.3 Deliberately not built

No separate fact-value history table, no per-fact ACL, no full event sourcing, no merge/tombstone framework, no model extraction in the minimum path, no background scheduler in 2.4.

### 7.4 Minimum viable sequence

| Step | Scope | Exit criteria |
| --- | --- | --- |
| M1 Provenance spine + privacy | Day-one migration, backfill, discovery-before-skip, document versioning, visibility SQL | Scenarios A/B data preserved; no leak; no API shape change; backfill idempotent |
| M2 Deterministic extraction | Section 5 contract, quote/locator validation, rejected audit, compatibility evidence | Scenario H; every accepted claim traceable; unsupported inference rejected |
| M3 Authority + independence | Per-document/per-fact tiers, ownership/cycle checks, copy clustering, publisher grouping, events | Scenarios A/C/G; no false official; copies never double-count |
| M4 Reconciliation + projection | Resolutions, conflicts, events, official-only scalar projection | Scenarios C/D/E/F; conflicts retained; deterministic permutation test |
| M5 Identity + UI | Identity decisions end to end, existing API labels, conflict display, isolation tests | Scenario B; changed deadline visible via evidence rows; no API change |
| M6 Hardening | Retention, metrics, re-verification design, optional model extraction behind a flag | Outdated recorded; history retained; runbooks exist |

---

## 8. Revised entity relationships

No new relationship types are introduced beyond Phase 2.4; the following fields are added to existing entities:

- `source_documents`: `published_at`, `content_fingerprint`, `copy_cluster_id`, `page_kind`.
- `opportunity_sources`: `authority_reason`, `independence_status`, `independence_basis`, `reuse_policy` (in addition to the Phase 2.4 fields).
- `fact_claims`: `original_value`, `locator` (jsonb), `extracted_at`, `extraction_model`, `rejected_at`, `rejected_by`, `rejection_reason`; `claim_status` gains `rejected`.

Relationships remain:

```mermaid
erDiagram
  opportunities ||--o{ opportunity_sources : attaches
  opportunities ||--o{ fact_claims : has
  opportunity_sources ||--o{ fact_claims : supports
  source_documents ||--o{ fact_claims : versions
  opportunity_sources }o--o| source_documents : current_version
  opportunity_sources ||--o{ source_events : history
  fact_claims ||--o{ fact_conflicts : participates
  opportunities ||--o{ fact_resolutions : projects
  opportunities ||--o{ opportunity_identity_decisions : decided
  agent_runs ||--o{ candidate_discoveries : discovers
```

`copy_cluster_id` groups documents for independence only; it is not a foreign key and does not merge documents or opportunities.

---

## 9. Remaining unresolved questions

1. Calibrate the near-duplicate threshold (initial Jaccard ≥ 0.90 / simhash ≤ 3) against real provider data before enabling corroboration counts.
2. Decide whether publisher-group config ships as versioned code or a database table; either way it must be versioned.
3. Define who curates the organizer-domain allowlist and whether cross-link proof alone can grant T0.
4. Set per-fact freshness windows and decide whether `outdated` suppresses a scalar or keeps it with an internal stale flag.
5. Confirm retention windows for documents, claims, conflicts, and resolution events.
6. Decide whether a human curation UI is required for `probable_pending`, rejected claims, and authority overrides.
7. Decide whether model-assisted extraction is in scope for Phase 2.4 or a later hardening step.
8. Complete legal review of public quote reuse per source; keep `reuse_policy` at the most conservative level until then.

---

## 10. Verification of design-only status

- Only `docs/PHASE_2_4_ARCHITECTURE.md` was edited and `docs/PHASE_2_5_REVIEW.md` was created.
- No application source file, Drizzle schema, migration file, database, container, or temporary test resource was touched.
- No migration was applied, no database was connected to, nothing was deployed, and no Git commit or push was made.
- Phase 3 has not been started.
