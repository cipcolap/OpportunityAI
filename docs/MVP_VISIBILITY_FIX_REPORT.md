# MVP P0.2 — Safe Discovery Publication & Visibility

Scope: the limitation left open by `docs/MVP_PERSISTENCE_FIX_REPORT.md` — the
worker never carried a visibility decision, so every automatically discovered
source stayed on the column default `run_private` and the published read model
showed catalog readers nothing. This stage adds **one** central publication
decision, wires the metadata that feeds it through the real ingestion path, and
proves the result with 16 unit-level guards, 16 database integration tests and 6
HTTP endpoint tests over a real socket. No migration, no schema change, no new
fact key, no deployment.

Status: **complete, locally verified**.
`# tests 161 # pass 161 # fail 0 # skipped 0` (unit),
`# tests 56 # pass 56 # fail 0 # skipped 0` (PostgreSQL, disposable DB),
`tsc --noEmit` clean, `pnpm build` clean.
Two things were **not** run and are listed in §11: a real signed Clerk session
token against the endpoints, and GitHub Actions itself (this branch has never
been pushed).

---

## 1. Preflight: the level at which visibility actually blocked display

Read in this order — `job-runner.ts`, the Source Registry and all adapters,
`source_documents`, `candidate_discoveries`, `fact_claims`,
`fact-projection.ts`, the visibility/reuse enforcement in `read-model.ts` and
`domain.ts`, `docs/PHASE_2_4_ARCHITECTURE.md`, `docs/PHASE_2_5_REVIEW.md`,
`docs/PRODUCT_READINESS_AUDIT.md`, `docs/MVP_PERSISTENCE_FIX_REPORT.md`. The
cause was four separate layers, not one:

| Layer | Where | What blocked display |
| --- | --- | --- |
| A. Catalog predicate | `src/lib/domain.ts:202` (`visibleOpportunityCondition`) | The list/detail predicate was `discoveredByUser OR savedByUser`. A source published by *anyone* was still invisible to a user who had never run a search, so no amount of correct data would surface it. |
| B. Ingestion never decided | `src/lib/research-engine/job-runner.ts` → `persistSourcePage` | The worker passed no visibility, so `opportunity_sources.visibility` kept the column default `run_private`; `fact-projection.ts:521` then counted every claim into `suppressed.privacy` and the opportunity row kept `null`/`[]` fact columns. |
| C. Authority was unreachable | `src/lib/sources/*`, `provenance/authority.ts` | `evaluateAuthority` only returns an official tier when the page binds its publisher to its own host and declares a publication date. No adapter extracted that metadata, so even a hand-set `visibility = 'public'` was unbacked: there was nothing auditable to justify it. |
| D. Terms not enforced for publication | `src/lib/sources/registry.ts` | `isIngestionAllowed` (`registry.ts:20`) gated *fetching* on `termsStatus === "allowed"`, but publication ignored terms entirely — a restricted provider's page could still be catalogued. |

JASA is not the fix's workaround case: it is `enabled: false` with
`termsStatus: "restricted"`, so `executeSourceJob` still throws
`terms_restricted` before any publication question arises (test V10).

## 2. Six axes, none inherited from another

`VISIBILITY_AXES` (`src/lib/provenance/publication.ts:17`) is the exported
contract; the columns/queries that implement each axis are unchanged in shape
from the Phase 2.5/2.6 design, they are only now driven by one decision point.

| Axis | Where it lives | Decided by | What it never implies |
| --- | --- | --- | --- |
| Card visibility | `opportunities` row + `visibleOpportunityCondition` | the publication decision on the source | that any claim is verified |
| Discovery record | `candidate_discoveries` | `DISCOVERY_RECORD_VISIBILITY = "owner_run_only"` (`publication.ts:27`), never a public value | that the fetched page is unreadable to its owner |
| Source document | `source_documents.textContent` | the ingestion path that stored it | any reader access at all |
| Fact claims | `fact_claims` | per fact: `evaluateFactAuthority` + its source's visibility | the card's visibility |
| Reuse policy | `opportunity_sources.reuse_policy` | the registry/default (`quote_only`), read by `cardProseTierFor` | that the source may be catalogued |
| Authority / verification | `authority`, `eligibilityStatus`, `availabilityStatus`, `lastVerifiedAt` | `evaluateAuthority`, `evaluateFactAuthority`, the projection | a visibility input (asserted by V6) |

A published card therefore legitimately shows *with* its verification level:
`eligibilityStatus`, `availabilityStatus` and `provenanceStatus` stay `unknown`
until official claims support them (V6, H1, H2).

## 3. The single publication evaluator

`evaluateSourcePublication(input)` — `src/lib/provenance/publication.ts:79` — is
the only place a source becomes `public`. One production call site:
`src/lib/research-engine/persist.ts:540`. Adapters never decide visibility; they
supply page metadata only.

Ordered holds. The first match wins, output is exactly
`{visibility, ruleId, reason, granted}` (key set asserted in V6):

| Order | `ruleId` | Condition | Result |
| --- | --- | --- | --- |
| 1 | `restricted_by_caller` | `restrictToRun` (a caller asked for run scope) | keeps current visibility, `granted: false` |
| 2 | `terms_not_allowed` | Source Registry `termsStatus !== "allowed"` (includes `unknown`/`null`) | `run_private` |
| 3 | `reuse_policy_unknown` | reuse policy outside `link_only`/`quote_only`/`excerpt` | `run_private` |
| 4 | `authority_not_official` | computed tier is not official | `run_private` |
| 5 | `cycle_not_established` | `currentCycle === "unknown"` | `run_private` |
| 6 | `publication_not_recorded` | the page declared no publication date | `run_private` |
| 7 | `official_source_published` | all of the above satisfied | `public`, `granted: true` only if it moved |

Properties the tests depend on: it **only grants** (a re-fetch never revokes),
missing metadata is a failure rather than neutral, `granted` is true only for the
call that actually moved the row, and every grant writes exactly one
`visibility_changed` source event carrying `visibilityBefore/After`, `ruleId`,
`reason`, `policy`, `termsStatus`, `reusePolicy`, `authority`, `authorityRule`,
`publishedAt` and a human `explanation` — audited, not inferred.
`PUBLICATION_POLICY_VERSION = "publication-v1"` travels with the decision in the
run event and in `bundle.provenance.publication`.

## 4. Publication rules as implemented, each with its test

| Requirement | Implementation | Test |
| --- | --- | --- |
| `run_private` stays closed to other users | catalog branch requires a `public` + `isActive` source (`domain.ts:187`); `accessibleSourceCondition` (`read-model.ts:31`) has no owner-blind path | V2, V8, H3 |
| No automatic publication of private user query results | `candidate_discoveries` is `owner_run_only`; the query and the provider snippet exist only there and in `research_candidates`, never in a projected column | V2, V8, H6 |
| Never publish content the reuse policy forbids | `contentSourceCondition` (`read-model.ts:36`) excludes `link_only`; `cardProseTierFor` maps `excerpt`→full text, `quote_only`→the stored ≤480-char quote, otherwise attribution only | V4, V5, H4 |
| A URL or a publisher name does not make a source public | hold 4 requires an official tier; `deriveOwnershipSignals` needs a host-bound identity, a bare `publisherName` yields nothing | V3 (4 metadata cases), H3 |
| Ownership is never derived from one publisher name | same; case "publisher name only" stays `insufficient_signals` → `authority_not_official` | V3 |
| Authority is never raised to publish | the evaluator reads the tier, never recomputes it; output keys carry no authority field | V6, publication.test.mjs |
| No automatic official verification | verification comes only from official claims in the projection; visibility never writes `eligibilityStatus`/`availabilityStatus`/`lastVerifiedAt` | V6, V7, H2 |
| JASA stays out of automated ingestion | `enabled: false`, `termsStatus: "restricted"` → `SourceAdapterError("terms_restricted")` before persistence; Terms 8.2 untouched | V10, jasa.test.mjs |
| Publication rests on registry rules + verifiable metadata | `termsStatus: definition.termsStatus` from the registry (`job-runner.ts:491`) plus page metadata extracted by the real extractor (`sources/page-metadata.ts:158`) | V1, V3, V10 |
| Safe default when data is missing | the column default is `run_private` and every hold returns it (or keeps current) | V2, V3, V9, H3 |

## 5. The integration seam, stage by stage

| Stage | File | Publication/visibility metadata now carried |
| --- | --- | --- |
| Source adapter → view | `src/lib/sources/official-page.ts:75`, `src/lib/sources/types.ts` | `SourcePageView.publication` (`PagePublicationSignals`), `publishedAt`, `publisherName` read from the page itself |
| Page metadata extraction | `src/lib/sources/page-metadata.ts:158` | `article:published_time` / JSON-LD `datePublished`, `og:site_name`, self-referential organization URL, `<link rel="canonical">`, legal-entity footer |
| Worker → persistence | `src/lib/research-engine/job-runner.ts:491` | whole page forwarded; `termsStatus` taken from the registry definition; `deps.pageAdapter` seam so the test path is the production path |
| Document / discovery | `persist.ts` + `provenance/repository.ts` | `source_documents.published_at` is the declared date, never `retrievedAt`; discovery rows stay owner-run-only |
| Claims | `persist.ts` → `evaluateFactAuthority` | per-fact admissibility independent of the card decision |
| Projection | `provenance/fact-projection.ts:519-521` | `suppressed.lifecycle` / `.reuse` / `.privacy` counters; only admissible, readable, in-cycle claims write columns |
| Opportunity + events | `persist.ts:540`, `job-runner.ts:532` | `visibility` written in the source patch; one `visibility_changed` event; `candidate_persisted` run event carries `visibility`, `reusePolicy`, `termsStatus`, `publicationRule`, `publicationReason`, `publicationPolicy`, `publicationGranted`, `authority` |
| Read model | `domain.ts:187-215`, `read-model.ts:111` | catalog branch, `excerpt`-only prose in `q` search, tiered card text |

No call site adds `visibility: "public"` by hand: the only writers of that column
are the evaluator's patch and, for revocation, an operator (not implemented).

## 6. Files changed in P0.2

| File | Change |
| --- | --- |
| `artifacts/api-server/src/lib/provenance/publication.ts` | New: `evaluateSourcePublication`, `VISIBILITY_AXES`, `DISCOVERY_RECORD_VISIBILITY`, `PUBLICATION_POLICY_VERSION`, `PagePublicationSignals`, `deriveOwnershipSignals`, `deriveOfficialRoleClaims`, `cardProseTierFor`, `REUSE_POLICIES`. |
| `artifacts/api-server/src/lib/sources/page-metadata.ts` | New: `extractPagePublicationSignals` — the only reader of page-declared publication metadata. |
| `artifacts/api-server/src/lib/sources/official-page.ts` | Adapter maps those signals into `SourcePageView` (`publication`, `publishedAt`, `publisherName`). |
| `artifacts/api-server/src/lib/sources/types.ts` | `SourcePageView.publication?: PagePublicationSignals \| null`. |
| `artifacts/api-server/src/lib/research-engine/persist.ts` | Derives ownership/role from page signals unless a caller supplies them, calls the central evaluator, writes `visibility`, records the audited `visibility_changed` event, returns `bundle.provenance.publication`. |
| `artifacts/api-server/src/lib/research-engine/job-runner.ts` | `deps = { adapter?, pageAdapter? }` seam wired into `fetchPageWithRetry`, registry `termsStatus` passed to persistence, publication fields in the `candidate_persisted` run event. |
| `artifacts/api-server/src/lib/domain.ts` | `sharedCatalogSql` catalog branch in `visibleOpportunityCondition`, `readableProseCondition` (`excerpt` prose only for catalog readers), catalog-eligibility gate, content access fed into `buildOpportunityViews`. |
| `artifacts/api-server/src/lib/provenance/read-model.ts` | `contentSourceCondition` excludes `link_only`; `loadCardContentAccess` resolves full/quote/attribution per reader. |
| `artifacts/api-server/src/lib/test/publication-fixture.mjs` | New: `declaringPageHtml`, `pagePublicationSignals`, `silentPageHtml` — real markup through the real extractor. |
| `artifacts/api-server/src/lib/test/discovery-fixtures.mjs` | New: shared ingestion/cleanup fixtures used by both P0.2 DB suites, so the two suites exercise one identical path. |
| `artifacts/api-server/src/lib/test/ts-extension-hooks.mjs` | New: resolver hook so a test can import the shipped router/`app.ts` (extensionless imports) without depending on a build artefact. |
| `artifacts/api-server/src/lib/provenance/publication.test.mjs` | New: 10 unit guards for the evaluator and the signal derivations. |
| `artifacts/api-server/src/lib/sources/page-metadata.test.mjs` | New: 9 unit guards for publication metadata extraction. |
| `artifacts/api-server/src/lib/sources/official-page.test.mjs` | Extended to 5 guards, including the page → view publication mapping. |
| `artifacts/api-server/src/lib/visibility.integration.test.mjs` | New: V1–V10, the ten mandatory §5 checks, on the disposable DB. |
| `artifacts/api-server/src/routes/visibility-http.integration.test.mjs` | New: H1–H6, real HTTP calls against the production router and against the shipped `app.ts`. |
| `.github/workflows/ci.yml` | `MIN_UNIT_TESTS` 141 → 161, `MIN_DB_TESTS` 40 → 56 (zero headroom, unchanged rule: `fail = 0`, `skipped = 0`, `pass = tests`). |

Unchanged on purpose: `sources/registry.ts` (its terms statuses already said what
they mean; the bug was that publication ignored them), `provenance/authority.ts`
rules, `provenance/claims.ts`, `lib/db/**` (no migration, no schema edit).

## 7. Tests actually run

| Suite | File | Tests | Result |
| --- | --- | --- | --- |
| Unit | `provenance/publication.test.mjs` | 10 | pass |
| Unit | `sources/page-metadata.test.mjs` | 9 | pass |
| Unit | `sources/official-page.test.mjs` | 5 | pass |
| Unit (whole suite) | `find src -name '*.test.mjs' ! -name '*.integration.test.mjs'` | 161 | 161 pass, 0 fail, 0 skipped |
| PostgreSQL | `lib/visibility.integration.test.mjs` | 10 | pass |
| PostgreSQL | `routes/visibility-http.integration.test.mjs` | 6 | pass |
| PostgreSQL (whole suite) | `find src -name '*.integration.test.mjs'` | 56 | 56 pass, 0 fail, 0 skipped |

The ten mandatory checks map one-to-one onto V1–V10:

| §5 | Test | What it proves |
| --- | --- | --- |
| 1 | V1 | A policy-published card is readable by a user with no run and no saves, with exactly one `visibility_changed` event behind it. |
| 2 | V2 | A restricted-terms discovery stays `run_private` (`terms_not_allowed`), is keyed to its own run, and never appears in another user's list or detail. |
| 3 | V3 | Four metadata cases (silent page / dated publisher / undated publisher / publisher name only) resolve to `insufficient_signals`, `organizer_primary_page`, `publication_not_recorded`, `insufficient_signals`; only the dated, host-bound page publishes. |
| 4 | V4 | Under `quote_only` a catalog reader's card is the stored ≤480-char quote, the owner keeps the ingestion view, and neither the snippet nor the query nor the hidden marker appears in any stranger payload. |
| 5 | V5 | `link_only` yields attribution only (zero evidence for owner and stranger), `excerpt` is what allows prose, and hidden prose is not even matchable through `q`. |
| 6 | V6 | Publication moves only `visibility`: `eligibilityStatus` stays `unknown`, the card's only verification-shaped keys are `lastVerifiedAt` and `officialUrl`, the visibility event carries no status change, and the evaluator's output has four keys. |
| 7 | V7 | A free-vs-fee contradiction abandons `isFree`/`costAmount`/`costCurrency`; a private source, a derived claim and an out-of-cycle deadline are counted as `suppressed.privacy`/`notStated`/`outOfCycle` and the projected columns stay empty. |
| 8 | V8 | A stranger's reads are empty at every identifier: SQL predicate, accessible sources, evidence projection, `q` search and serialized payloads. |
| 9 | V9 | Re-fetching a published source with an undeclaring page stores the new edition, keeps `public`, records `granted: false` and writes no second event; a held source publishes only once its preconditions hold. |
| 10 | V10 | The worker path (`claimNextJob` → `executeSourceJob` with stubbed network edges only) persists `public`/`official_primary`, the declared `published_at`, the visibility event and the run-event publication metadata; the same worker with a silent page publishes nothing; JASA throws `terms_restricted` and creates no candidate. |

## 8. Real HTTP endpoint results

`GET`/`POST` calls go over a TCP socket to the production router
(`src/routes/index.ts`), through `express.json`, the zod response contracts and
the SQL predicates. A direct function call is never counted as an endpoint check.

| Test | Endpoint(s) | Observed |
| --- | --- | --- |
| H1 | `GET /api/opportunities?limit=50&q=…` as a stranger | `200`; published card present; `description` equals the stored quote; `eligibilityStatus = "unknown"`; body free of query/snippet/hidden prose. Same request without a session: `401`. |
| H2 | `GET /api/opportunities/:id` as a stranger | `200`; `sources` = the one published source; `evidence` non-empty; every eligibility criterion `status = "unknown"`; no `verified`/`approved`/`certified` key anywhere in the payload. |
| H3 | `GET` + `POST /save` on a `run_private` opportunity | stranger `404 {"error":"Opportunity not found"}` on read **and** on write, with zero `saved_opportunities` rows created; owner `200` with their own source and ingestion text. |
| H4 | `GET /api/opportunities/:id` for a published `link_only` source | `200`; `evidence = []`; card text is the source title; searching the hidden marker returns nothing for a stranger. |
| H5 | shipped `app.ts` (no test middleware) | `/api/healthz` answers without a session (`503 degraded` here, because `CLERK_SECRET_KEY` is absent — it is never `401`); `/api/opportunities` and both detail ids return `401 {"error":"Authentication required"}` even with the test header set, so the guard is the middleware's, not the shim's. |
| H6 | `GET /api/opportunities` with `q` | excerpt prose is searchable by a stranger, quote-only prose beyond the stored quote is not; `q=PRIVATE_QUERY_…` and `q=PROVIDER_SNIPPET_…` return `0` items even for the owner who ran them. |

Authentication substitution, stated plainly: `app.ts` mounts `clerkMiddleware`
only when both Clerk keys exist, so the router is reached through a `req.auth`
handler carrying the brand symbol `@clerk/express` itself checks, keyed by the
`x-test-user-id` header that only this test process sends. No shipped code trusts
that header (H5 proves it). What this does **not** cover is listed in §11.

## 9. The seven `NON_PROJECTED_FACT_KEYS`

Source of truth: `provenance/fact-projection.ts:326` (`UNPROJECTED_REASONS`) and
`:341` (`NON_PROJECTED_FACT_KEYS`), asserted by a unit guard. No key was added,
removed or repurposed in P0.2.

| Fact key | Why there is no projection | MVP important? | Can it be shown safely another way? | Separate work needed? |
| --- | --- | --- | --- | --- |
| `description` | `opportunities.description` holds the full retrieved text written by ingestion; a claim is an excerpt of that same text, so projecting it would overwrite the source with a fragment of itself. | Yes, already covered | Already shown: the card description is served under the reuse policy tier (full / quote / attribution) by `loadCardContentAccess`. | No |
| `official.url` | `official_url` is the URL actually fetched and the URL the source row cites; a claim value could point somewhere never retrieved. | Yes, already covered | Yes — it is already displayed, plus `applicationUrl` and `organizerWebsite` are projected from their own keys. | No |
| `organizer.name` | It is part of the duplicate-identity key (`normalized_organizer`); rewriting it would move an opportunity between identities and un-merge rows. | Yes, already covered | Displaying a claim-stated organizer instead would need a second, non-identity column and an explicit reconciliation rule. | Yes — identity work, not P0.2 |
| `cost.amount_per_year` | `cost_amount` is a total; a per-year figure would be the wrong number in that column. | Medium | Could be surfaced as a labelled child fact (like requirements/eligibility rows) rather than a scalar column. | Yes — schema/UI work with its own brief |
| `cost.amount_per_month` | Same reason as `cost.amount_per_year`. | Low | Same as above. | Yes, with the same work |
| `location.city` | `opportunities` has no city column. | Low | Only by adding a column (migration) or by rendering it inside the eligibility list. | Yes — and P0.2 forbids new migrations |
| `location.mode` | `opportunities` has no mode column; `countries` already carries the location facts that do map. | Medium | Renderable as an eligibility/requirement row without any schema change. | Optional, P1-shaped |

Conclusion: five of the seven are refusals that protect an already-correct value;
two (`location.city`, `location.mode`) are genuine schema gaps. None justifies a
new fact key, and none was worked around here.

## 10. Constraints

- No migration created or applied; `lib/db/migrations/**` untouched; the only
  database touched is the disposable `opportunityai_test` on `127.0.0.1:55432`,
  verified by the hardened guard (`REQUIRE_DB_TESTS=1`,
  `TEST_EXPECTED_DB_NAME=opportunityai_test`) on every run.
- No visibility or reuse-policy bypass, no privacy guard disabled: every new
  assertion either requires the guard to hold or proves a payload is empty.
  Nothing in `domain.ts`/`read-model.ts` was relaxed to make a test pass.
- No commit, no push, no deployment, no container created/removed/modified.
- `FreeLLMAPI` untouched (the plan/prompt model is not used in this stage at
  all); Phase 3 not started; no P1/P2 item implemented.
- Existing untracked work preserved; no `git clean`, no reset, no deletion of
  test infrastructure.
- One data-hygiene action inside the **disposable test database only**: four rows
  (opportunities/sources/documents/run/user `vis_%_3b538376`) left behind by an
  earlier V9 failure that threw inside its own `finally` before cleanup were
  deleted, because they were making the isolation suite's exact-equality
  assertion fail. The `opportunityai` (non-test) database was not connected to
  at any point in this stage.

## 11. NOT RUN — explicitly

- **Signed Clerk session token E2E.** `app.ts` mounts `clerkMiddleware` only with
  `CLERK_SECRET_KEY` + `CLERK_PUBLISHABLE_KEY`; without them no JWT can be
  verified, and a locally minted signature does not validate (attempted and
  confirmed). Needs a Clerk test instance. Deliberately not encoded as a skipped
  test, because the CI rule is `skipped = 0`; recorded here instead.
- **GitHub Actions.** The repository has not been pushed from this session, so
  the two count gates were replayed locally against the same TAP logs and shell
  conditions the workflow uses: `MIN_UNIT_TESTS=161` → `GATE OK
  (tests=161 pass=161 fail=0 skipped=0)`, `MIN_DB_TESTS=56` → `GATE OK
  (tests=56 pass=56 fail=0 skipped=0)`. CI itself has not been observed to pass.
- **Browser/frontend.** No UI code changed in P0.2, so no interactive
  verification of a published card was performed.
- **Live provider calls.** Tavily was exercised only through the stubbed network
  seam inside the real `executeSourceJob`; no outbound search or fetch was made.

## 12. Residual risks

1. **Grants only.** `evaluateSourcePublication` never demotes: a source that once
   satisfied the holds stays `public` even if a later fetch declares nothing, and
   the re-fetch records `granted: false` rather than a revocation (V9). Revocation
   must become an audited operator action with its own rule id and event; until
   then, "published" is a one-way door per source row.
2. **Publisher identity is self-asserted.** Host binding, canonical link and a
   copyright footer prove the page speaks about itself, not that it is the real
   organizer. `organizerDomainAllowlist` is hard-coded `false` — there is no
   allowlist data to consult. Independence clustering limits the damage (one
   domain stays one cluster) but cannot disprove a squatting page.
3. **Reuse policy is never per-site.** Nothing sets `excerpt` or `link_only` from
   a real terms-of-service reading, so a published card is in practice a stored
   ≤480-character quote (`quote_only` default). Publishing more prose is a data
   decision (per-publisher policy or ToS parsing), not a code change.
4. **The full page text stays in `opportunities.description`.** Readers see it
   only under `excerpt`, and `q` matching excludes hidden prose in SQL
   (`readableProseCondition`), but anyone with database read access sees it. Any
   export/backup of that table is a content-disclosure surface.
5. **The detail path trusts its caller.** `getOpportunityDetail` projects the row
   description for whoever calls it; the routes gate first with
   `isOpportunityVisible` (asserted for the write path in H3). A future endpoint
   must not skip that gate — a per-request guard inside the domain function would
   be the durable fix and is not implemented here.
6. **Cycle detection is year-string based.** A page that states a deadline without
   naming the current or next UTC year is `undated`/`unknown` and therefore not
   published — the safe direction, but it under-publishes real content.
7. **`termsStatus: "allowed"` is a project decision, not legal advice.** The
   registry asserts it for Tavily and the official-web fetcher; if a provider's
   terms change, publication of already-ingested material is not re-evaluated
   (see risk 1).
8. **`org:*` claims remain self-asserted** (carried forward from
   `docs/PRODUCT_READINESS_AUDIT.md`); this stage neither introduces nor fixes
   organization-scoped reads.
9. **Shared local test DB.** Local runs accumulate rows; a fixture that fails
   before its cleanup can break another suite's exact-equality assertion (it
   happened once here, §10). CI is unaffected because each job migrates a fresh
   database.

## 13. Interpretation recorded for review

«Не публикуй результаты частных пользовательских запросов автоматически» is
implemented as: the artifacts that are specific to a user's query — the query
string, the provider snippet, `candidate_discoveries`, and the
`research_run_opportunities` links — never leave the owner's runs under any
condition, while a document that is independently an official publication record,
fetched under registry-allowed terms, may enter the shared catalog as a source.
If the intended reading is stricter — for example "nothing discovered during a
user's run may be catalogued without an operator's approval" — then the change is
one line in the evaluator (an additional hold that requires an operator decision
before `visibility = 'public'`), plus the operator flow that sets it. That is a
policy call, so no such approval workflow was invented here.

**Stopping at the end of P0.2.** Phase 3, P1 and P2 items, deployment and any
migration remain untouched pending your go-ahead.
