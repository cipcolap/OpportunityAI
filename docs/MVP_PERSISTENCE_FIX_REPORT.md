# MVP P0.1 — Restore Opportunity Data Persistence

Scope: the defect found by `docs/PRODUCT_READINESS_AUDIT.md` — the pipeline stored
retrieved pages, documents, evidence and `fact_claims`, but wrote `opportunities`
rows whose fact columns were always `null`/`[]`, and nothing ever updated them.
This stage connects the existing provenance layer to the product row. No new
extraction system, no schema change, no migration.

Status: **complete**. 141/141 unit tests and 40/40 PostgreSQL integration tests
pass on the disposable database under the hardened guard; typecheck and both
builds pass.

---

## 1. What was wrong

`persistSourcePage` inserted an opportunity with `opportunityValues(...)`, which
sets `deadline = null`, `countries = []`, `fields = []`, `languages = []`,
`ageMin/ageMax = null`, `costAmount/costCurrency = null`, `isFree = null`,
`applicationUrl = null` — and no code path ever wrote those columns again.
`fact_claims` therefore held real, validated values that nothing read, so every
detail page, filter, match score and dashboard widget saw `unknown` even for a
page that stated the fact explicitly.

## 2. What was changed

| File | Change |
| --- | --- |
| `artifacts/api-server/src/lib/provenance/fact-projection.ts` | New: the only writer that promotes a stored claim onto `opportunities` and its child tables. |
| `artifacts/api-server/src/lib/provenance/claims.ts` | Owns the single `CURRENT_FACT_KEYS` definition and exports `isCurrentFactKey`; `validateClaimCandidate` now calls it instead of a private copy of the regex. |
| `artifacts/api-server/src/lib/provenance/authority.ts` | Local duplicate of the time-sensitive list deleted; `evaluateFactAuthority` imports `isCurrentFactKey`. Its rules are otherwise unchanged and it is still the only admissibility gate. |
| `artifacts/api-server/src/lib/research-engine/persist.ts:694` | `projectOpportunityFactsLocked(tx, opportunity.id)` runs inside the persistence transaction, after independence and the claim lifecycle; the reloaded row is returned and the projection is recorded in the identity-decision signals. |
| `artifacts/api-server/src/lib/provenance/fact-projection.test.mjs` | New: 7 DB-free guards. |
| `artifacts/api-server/src/lib/fact-projection.integration.test.mjs` | New: the 12 mandatory tests, run through the real pipeline. |
| `artifacts/api-server/src/lib/provenance.integration.test.mjs` | Assertions in tests C and H that required a projected column to stay `null` now assert the projected value instead. |
| `.github/workflows/ci.yml` | `MIN_UNIT_TESTS` 134 → 141, `MIN_DB_TESTS` 28 → 40 (both had zero headroom, so a passing new suite would otherwise fail the gate). |

### Fact key → column mapping (existing schema, no new keys)

| Column on `opportunities` | Fact keys, in preference order |
| --- | --- |
| `deadline` | `deadline` |
| `application_url` | `application.url` |
| `organizer_website` | `organizer.website` |
| `cost_amount` | `cost.amount_total` |
| `cost_currency` | `cost.currency`, then the currency the `cost.amount_total` claim carries |
| `is_free` | `cost.is_free` |
| `countries` | `eligibility.countries`, `location.countries` |
| `fields` | `eligibility.fields` |
| `languages` | `eligibility.languages` |
| `age_min` / `age_max` | `eligibility.age_min` / `eligibility.age_max` |
| `opportunity_requirements` | `requirements.<slug>` (label from the slug, description from the stated value) |
| `opportunity_eligibility` | `eligibility.education` (`criterion = education`, `status = unknown`) |

13 of the 20 `FACT_KEYS` map to a column, plus the dynamic `requirements.<slug>`
family. The remaining 7 are **refused with a stated reason**, exported as
`NON_PROJECTED_FACT_KEYS` and asserted by a unit guard rather than quietly
dropped: `description`, `official.url`, `organizer.name` (all three are written
by ingestion from the retrieved page itself — a longer text, the URL actually
fetched, and the duplicate-resolution identity key), `cost.amount_per_year`,
`cost.amount_per_month` (`cost_amount` is a total), `location.city`,
`location.mode` (no column exists).

Fields the brief named that have **no fact key at all** — `title`, `category`,
start/end dates, funding, `organizer.name` — are reported as unmappable. Creating
keys for them would be the new extraction system the brief forbids.

## 3. Invariants implemented

- **Admissibility is not re-decided here.** `evaluateFactAuthority` is called per
  claim with the same inputs the read model uses (`authority`, `factKey`,
  `factExplicitlySupported`, `currentCycle`); only `fact_supported_by_source`
  writes. `fact_not_supported` and `out_of_cycle` are counted and reported.
- **Nothing is inferred.** A claim with a `null` normalized value, an `ambiguous`
  or `rejected` status, a `supersededAt`, or an inactive source writes nothing.
- **Private content never lands.** `link_only` sources and any source whose
  visibility is not `public` are excluded before selection, and the counts are
  reported (`suppressed.reuse`, `suppressed.privacy`).
- **Verification is not upgraded by corroboration.** Values may come from a
  third-party-supported claim, but `eligibility_status = verified`,
  `availability_status = open|closed`, `deadline_type = exact`,
  `provenance_status = official_supported` and `last_verified_at` move only when
  the supporting fact's own authority is official. Test 5 asserts both halves.
- **Absence of a new value never overwrites.** A column is reset only when the
  row still displays a value that *these same claims* supplied and have now
  withdrawn (`resetIfWithdrawn`); a value from any other origin is left alone.
- **A contested value is not shown as confirmed.** Two claims for one fact that
  tie on authority rank and independent-publisher count with different values are
  a conflict: neither is chosen, and the column is cleared through the same
  withdrawal path, with the key reported in `conflicts`. Two further contradictions
  are handled in-row: `age_min > age_max` drops both ends, and a page that says
  both "free" and a fee drops `is_free`, `cost_amount`, `cost_currency`.
- **Identity and history are untouched.** The projection writes only fact columns
  and matching child rows; it never changes `id`, `slug`, `title`, `organizer_name`
  or `official_url`, deletes no claim, requirement or evidence row, and never
  touches bookmarks, plans or tasks.
- **Idempotent.** The whole claim set is recomputed per opportunity, so the result
  depends only on stored facts, and a run over an unchanged set produces an empty
  patch (`applied = false`) and no `updated_at` movement.
- **Concurrency.** `projectOpportunityFactsLocked` takes `FOR UPDATE` on the row
  first, so two workers on one opportunity cannot each write from their own view.

### Deliberate deviation, stated

`official_verified`-only materialization was rejected: today's adapters emit no
`publishedAt` and no ownership proof, so every fact would classify as `unknown`
authority and P0.1 would persist nothing at all. Values therefore land from any
*admissible* claim, while the verification state fields stay unupgraded without
official support. This keeps requirement 7 intact and still fixes the empty-row
defect.

## 4. Tests

Unit — `src/lib/provenance/fact-projection.test.mjs` (7):

1. every projected key is a key the claim contract can store, and the list has no duplicates
2. `FACT_KEYS` is fully accounted for: 13 mapped + 7 refused, each with a reason
3. `description`, `official.url`, `organizer.name` are never projected
4. time-sensitivity has one definition: `isCurrentFactKey` agrees with `evaluateFactAuthority` for every key
5. an unsupported fact has no authority at any tier
6. the eligibility keys that set `eligibility_status` are a subset of the keys written
7. `validateClaimCandidate` and the projection refuse an out-of-cycle fact the same way

PostgreSQL integration — `src/lib/fact-projection.integration.test.mjs` (12),
mapped to the mandatory list, all through `persistSourcePage` (the real pipeline
entry), `validateClaimCandidate`, `persistClaimsForDocument`,
`confirmClaimsForDocument` and `evaluateAuthority`. No authority result is ever
substituted as a literal; second sources are inserted as rows whose tier is the
classifier's own output.

| # | Test | Asserts |
| --- | --- | --- |
| 1 | valid claims from an official page are stored | deadline, URLs, cost, countries/fields/languages, ages, requirement and education rows; `provenance_status = official_supported`, `last_verified_at` set |
| 2 | insufficient evidence leaves every value unknown | source demoted to `run_private`, all fact columns still empty, statuses `unknown`/`unverified`/`discovery_only`, suppression counted not silent |
| 3 | rejected and superseded claims are never written | rejected by the real validator (`quote_not_verbatim`), retired value stays in history, `age_min` not written, `suppressed.lifecycle ≥ 1` |
| 4 | sources that disagree equally leave the fact unknown | `conflicts = ["deadline"]`, column cleared, `availability_status = unverified`, `deadline_type = unknown` |
| 5 | third-party support fills values without upgrading | tier from the real classifier, values present, `eligibility_status = unverified`, `provenance_status = third_party_supported`, `last_verified_at` null |
| 6 | a private source never puts a value on the shared row | `run_private` and `public` sources isolated |
| 7 | a link-only source is attributable but contributes no content | evidence row exists, no value, `suppressed.reuse ≥ 1` |
| 8 | a re-fetched page updates the same row | same `opportunity.id`, same `source.id`, one source per URL, one row per slug, changed content is a new document version |
| 9 | reprocessing confirms without duplicating | identical bytes reuse the document, claim count unchanged, every projected value identical, a second projection reports `applied = false` and does not touch `updated_at` |
| 10 | bookmarks, plans, tasks and evidence survive | same IDs before and after, no claim deleted, `row.id` unchanged |
| 11 | the API responses carry the projected values | parsed with the generated `ListOpportunitiesResponse` / `GetOpportunityResponse` contracts; deadline, countries, fields, ages, `application_url`, requirements, eligibility, evidence |
| 12 | matching, filters and the dashboard work on pipeline data | `calculateMatch` is not `insufficient_data`, `status=verified`/`open` filters find the row, `unverified` excludes it, `listUpcomingOpportunities`/`countUpcomingOpportunities` (the dashboard deadline widget) find it |

## 5. Results

PASS

- Unit suite (all `*.test.mjs`, no DB): `# tests 141 # pass 141 # fail 0 # skipped 0`.
- Disposable-DB integration suite (hardened guard, `REQUIRE_DB_TESTS=1`,
  `ALLOW_TEST_DB_RESET=1`, `TEST_EXPECTED_DB_NAME=opportunityai_test`, container
  `opportunityai-pg-test` on 127.0.0.1:55432, current_database verified before any
  write): `# tests 40 # pass 40 # fail 0 # skipped 0` across
  `provenance` (12), `fact-projection` (12), `queue` (10), `isolation` (6).
- `tsc -p artifacts/api-server/tsconfig.json --noEmit`: clean.
- Root `pnpm typecheck` (`tsc --build` + per-package typecheck): clean.
- `pnpm --filter @workspace/api-server run build`: clean.
- `pnpm --filter @workspace/opportunity-ai run build`: clean (`PORT` and
  `BASE_PATH` are required by the repo's own `vite.config.ts` — pre-existing,
  unrelated to this stage).
- Read surfaces verified against the same functions the routes call:
  `routes/opportunity-ai.ts` lines 145-147 (dashboard), 202 (list/filters),
  228 (detail), 383 (matching). The frontend detail page already renders
  `data.deadline` / `data.deadlineType` (`pages.tsx:67-69`), so no frontend
  change was needed.
- Constraint compliance: no migration added (`lib/db/migrations/` unchanged), no
  production or persistent DB touched, no container created/changed/deleted, no
  deployment, no commit, no push, no untracked file removed (`git status` still
  lists the same 56 entries, including `docs/`, `.github/`, `src/lib/provenance/`).

PARTIAL

- **End-to-end effect on production data.** The projection is proven against the
  real pipeline in a transaction, but the production call path
  (`research-engine/job-runner.ts:467`) passes no `visibility`, so
  `persist.ts:506` falls back to the column default `run_private`, and the privacy
  gate then correctly suppresses every fact. Rows will stay empty until the worker
  either requests `public` or the adapters supply the ownership/publication
  signals that make a source official. That is a policy decision about what the
  product is allowed to publish, deliberately left out of P0.1 rather than
  bypassed.
- **Fact coverage.** 13 of 20 keys plus `requirements.*` are mapped; `title`,
  `category`, start/end dates and funding have no fact key and were reported, not
  invented.

NOT RUN

- GitHub Actions CI. The workflow edits are local; the repository is not pushed
  and no run has ever been triggered, so the new gates are unexecuted.
- A browser session against the hosted app (requires a persistent database and
  real authentication; both are out of bounds for this stage).
- Live external fetch (Tavily / organizer websites) end to end.
- Backfill of existing production rows — writes to a persistent database are
  forbidden here; the projection recomputes from stored claims, so re-running it
  per opportunity is sufficient once the visibility question above is settled.

FAIL

- None.

## 6. Data-preservation proof

- Opportunity identity: test 8 (`opportunity.id`, `source.id`, one row per slug)
  and test 9 (reprocessing returns the same `opportunity.id`).
- Claim history: tests 3 and 10 — a superseded claim keeps its row and its old
  value; reprocessing deletes none; nothing is rewritten in place.
- User data: test 10 re-reads the bookmark, plan, plan tasks and evidence rows by
  ID after a full re-fetch plus two projections and compares them by ID.
- Values the claims did not supply: `resetIfWithdrawn` refuses to clear them, so
  no existing column is nulled by an absent fact (requirement 5).
- The only databases written were `opportunityai_test` on the disposable
  container, verified by `assertConnectedDatabaseMatches` before any statement.

## 7. Remaining limitations

1. Production sources stay `run_private` (see PARTIAL above); until the worker or
   adapters change that, real rows show unknowns even when claims exist. This is
   the single largest reason the fix is not yet visible to users.
2. `description`, `official.url`, `organizer.name` remain ingestion-owned, so a
   claim that disagrees with the stored title or URL is reported, not applied —
   rewriting them would move opportunities between duplicate identities.
3. No fact key exists for `category`, start/end dates or funding; matching still
   cannot see opportunity type beyond what ingestion classifies.
4. Only `requirements.<slug>` labels derived from stated claims reach the
   requirements table, and `is_mandatory` stays `false` because stating a
   requirement is not stating that it is mandatory.
5. The projection covers an opportunity's own claim set; a value that was written
   by an earlier, since-deleted source is not retrospectively audited.
6. CI gates were raised to the current counts; the workflow itself has still
   never executed.
