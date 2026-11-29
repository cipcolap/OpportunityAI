# Phase 2.7 — Provenance runtime enforcement (P0 only)

Status: the nine authorized P0 items are implemented and verified against a
disposable PostgreSQL 16 database. P1, P2 and Phase 3 were not started. No
migration was applied to production or to any permanent database. Nothing was
committed, pushed or deployed.

Authorization: `docs/PHASE_2_7_PLAN.md` was reviewed and implementation was
approved **within P0 only**, items 1–9, with the explicit rule that migration
0003 is not rewritten and that a corrective migration (0006) carries the fixes.

Authoritative inputs:

- `docs/PHASE_2_7_PLAN.md` (problems 1–8, decisions D1–D7, work packages W1–W7)
- `docs/PHASE_2_6_INDEPENDENT_AUDIT.md` (the findings that motivated P0)
- `docs/PHASE_2_4_ARCHITECTURE.md`, `docs/PHASE_2_5_REVIEW.md`

## 1. Preflight: what was verified before any change

| Check | Result |
|---|---|
| Migration chain in the repository | `0001`, `0002`, `0003`, `0003_backfill`, then the new `0004`, `0005`, `0006`; `artifacts/api-server/scripts/migrate-test-db.mjs` and `.github/workflows/ci.yml` apply exactly that order |
| Was `0003` applied everywhere? | Not provable for every environment. Per the authorization, `0003` was therefore **left untouched** (Path B) and the corrections live in `0005` and `0006` |
| Legacy role `CHECK` actually in force | Created by `0001` as `('discovery','official','supporting')`. `0003` wrapped its replacement in `IF NOT EXISTS` on the constraint **name**, so it was skipped and `secondary`/`corroborating` were still rejected. This is why `0005` does an explicit `DROP → ADD … NOT VALID → VALIDATE` |
| Disposable vs permanent databases | Only `opportunityai_test` on container `opportunityai-pg-test` (`127.0.0.1:55432`) was used. Every destructive suite goes through `src/lib/test-db-guard.mjs`, which requires `ALLOW_TEST_DB_RESET=1`, an explicit `TEST_DATABASE_URL`, `TEST_EXPECTED_DB_NAME=opportunityai_test`, rejects production-looking hosts and query-parameter overrides, and turns a guard rejection into a failure when `REQUIRE_DB_TESTS=1` |
| Existing data in the target | 4 opportunities, 4 sources, 16 documents, 4 claims were present before this phase's runs and survived every migration and backfill re-run |
| Other containers | `freellmapi-freellmapi-1` was not touched; no container was created, stopped, restarted or removed |
| `/tmp/oa_pg_test_password` | Still present, mode `600`, value never printed |

Decisions taken in the plan were confirmed against the code before writing, not
after: D1 (strict publication, no `undated` waiver for T0/T1/T2), D2 (no inferred
origin; a multi-publisher cluster with no declaration fails closed to `unknown`),
D3 (no new public API fields), D4 (historical claims are immutable), D5 (one
current claim per source and fact), D6 (a later fetch is not proof of a later
edition), D7 (ambiguous canonical matches are never auto-merged).

## 2. P0 items — delivery and evidence

| # | P0 requirement | Status | Evidence |
|---|---|---|---|
| 1 | Stable, origin-aware independence; no unstable `.sort()[0]`; re-fetch never resets `mirror`/`syndicated_copy`; `unknown` never counts as corroboration; missing metadata fails closed | Done | `provenance/independence.ts:141` (`assignIndependence`), `:211` (`countsTowardCorroboration`), `provenance/repository.ts:594` (`recomputeClusterIndependence`, the single writer); unit `independence.test.mjs` (15 tests), integration D and F |
| 2 | Strict `publishedAt` enforcement for T0/T1/T2 | Done | `provenance/authority.ts:139` (`publicationRecorded = Boolean(input.publishedAt)`), `:166` (`officialEligible` requires ownership + cycle + publication + not-a-copy); integration G proves the date must be **stored** and that a re-fetch neither invents nor erases it |
| 3 | Runtime wiring of per-fact authority and corroboration | Done | `provenance/read-model.ts:316` (`evaluateFactAuthority` per projected fact), `:268` (`corroborationCountsByClaim`); `research-engine/persist.ts:483` (document authority computed from the stored publication date); integration J asserts per-fact divergence inside one document |
| 4 | Correct `last_confirmed_at` and same-source supersession | Done | `provenance/repository.ts:704` (`confirmClaimsForDocument`, greatest-of semantics, never backwards, never on a superseded row), `:884` (`persistClaimsForDocument`, observation-order guard, inherited confirmation, same-source retirement); integration I and C |
| 5 | Project `fact_claims` into public `evidence[]`, preserving old evidence ids and API compatibility | Done | `provenance/read-model.ts:170` (`projectOpportunityEvidence`), `:380` (`toEvidenceDto` emits exactly the ten contract fields); `domain.ts:267`–`:340`; integration J and E |
| 6 | Correct backfill: canonical fallback, fact-key guard, visibility event, no history loss | Done | `lib/db/migrations/0006_phase2_7_backfill_correction.sql`; integration K |
| 7 | Replace the legacy role `CHECK`, keeping every existing valid value including `supporting` | Done | `lib/db/migrations/0005_phase2_7_role_constraint.sql`; integration L (role matrix, catalog state, unknown role rejected, re-apply is a no-op) |
| 8 | Full unit, integration, DB and security tests | Done | 134 unit tests and 28 DB tests, all executed, none skipped (section 5) |
| 9 | CI makes the new tests mandatory | Done | `.github/workflows/ci.yml` (section 6) |

## 3. Files changed

New:

- `lib/db/migrations/0004_phase2_7_runtime_hardening.sql` — additive document columns, cycle `CHECK`, three indexes.
- `lib/db/migrations/0005_phase2_7_role_constraint.sql` — constraint replacement, data-preserving.
- `lib/db/migrations/0006_phase2_7_backfill_correction.sql` — corrective backfill.
- `artifacts/api-server/src/lib/provenance/versions.ts` — version ordering (`compareDocumentVersions`, `isStaleDocumentVersion`).
- `artifacts/api-server/src/lib/provenance/independence.test.mjs` — 15 unit tests.
- `artifacts/api-server/src/lib/provenance/authority.test.mjs` — 11 unit tests.

Modified:

- `artifacts/api-server/src/lib/provenance/repository.ts` — hardened/base gated column selection (`:136`, `:156`, `:170`), `provenanceHardeningReady` (`:65`), cluster context (`:227`, `:245`), declared-origin resolution (`:206`), single-writer independence recompute (`:594`), confirmation (`:704`), supersession (`:884`), one-shot `publishedAt` fill in `enrichDocumentMetadata` (`:265`).
- `artifacts/api-server/src/lib/provenance/independence.ts` — origin-aware assignment, corroboration rules.
- `artifacts/api-server/src/lib/provenance/authority.ts` — strict publication precondition, per-fact evaluation, cycle detection.
- `artifacts/api-server/src/lib/provenance/read-model.ts` — claim→evidence projection, per-fact authority, corroboration, SQL-side visibility/reuse filtering, `toEvidenceDto`.
- `artifacts/api-server/src/lib/research-engine/persist.ts` — stores publisher/origin/cycle facts, stale-edition handling (`:466`–`:474`), authority from the stored document (`:483`), confirmation patching (`:519`).
- `artifacts/api-server/src/lib/domain.ts` — detail read path uses the projection, filters requirement/eligibility evidence ids to visible rows (`:254`–`:341`).
- `artifacts/api-server/src/lib/provenance.integration.test.mjs` — cases A–L (12 DB cases).
- `artifacts/api-server/scripts/migrate-test-db.mjs` — chain extended with 0004/0005/0006.
- `artifacts/api-server/package.json` — added `test:unit:tap`.
- `.github/workflows/ci.yml` — migration steps, unit and DB count gates.
- `lib/db/src/schema/opportunity-ai.ts` — Drizzle columns matching 0004.

## 4. Migrations

`0004` (additive): five nullable `source_documents` columns
(`publisher_key`, `publisher_name`, `declared_origin_url`,
`declared_origin_publisher_key`, `cycle_state`), a `DO`-guarded
`source_documents_cycle_state_check` (`NULL` or `current|undated|unknown`, added
`NOT VALID` because every existing row is `NULL`), and indexes
`source_documents_cluster_publisher_idx`, `source_documents_publisher_idx`,
`fact_claims_opportunity_fact_value_idx` (partial, current non-rejected claims).
No `DROP`, `DELETE`, `TRUNCATE` or `UPDATE`. Re-running is a no-op.

`0005`: replaces `opportunity_sources_role_check` with
`('discovery','official','supporting','secondary','corroborating')` — added
`NOT VALID`, then `VALIDATE`, inside one transaction, guarded so a second run
does nothing. No row is rewritten; an unexpected existing value aborts the
migration instead of being silently fixed.

`0006` (corrective backfill), applied after `0003_backfill`:

1. Legacy evidence is linked to an existing source by exact URL, then by a
   **unique** canonical URL (`count(*) OVER (PARTITION BY e.id) = 1`); a synthetic
   source is created only when neither matched. Ambiguous matches are left
   `source_id IS NULL` — never auto-merged (D7).
2. One legacy document per source, content-hashed from URL + retrieval time.
3. Claims are inserted only for fact keys the extractor actually supports
   (`legacy_fact_key_supported`); `description` becomes `stated` with a
   whitespace-collapsed normalized value, everything else `ambiguous` with
   `normalized_value NULL`.
4. Rows that an earlier run already mis-labelled are repaired in place to
   `rejected` / `unsupported_fact_key` / `rejected_by = 'migration_0006'` with the
   original value preserved — the history row is kept, not deleted.
5. The `visibility_changed` event that the `0003` backfill performed silently is
   inserted once for the sources it promoted (`official` + `public` while
   `authority` and `independence_status` are still `unknown`), with
   `details = {backfill: true, visibilityBefore: "run_private", visibilityAfter:
   "public", reason: "legacy_official_promotion"}`. 0006 records the transition
   instead of inventing one: it does not change visibility itself.
6. Timestamps only (`first_seen_at`, `last_seen_at`, `retrieved_at`) — never a
   claim or evidence payload.

Applied to: the disposable `opportunityai_test` database only (via
`scripts/migrate-test-db.mjs` and the integration suites), and to CI's fresh
service container. Verified on the disposable database after the run:

```
opportunity_sources_role_check      convalidated = t   definition allows discovery/official/supporting/secondary/corroborating
source_documents_cycle_state_check  convalidated = f   added NOT VALID by design (all pre-existing rows are NULL)
0004 columns present                5/5, all nullable
0004 indexes present                3/3
```

## 5. Tests and results

Unit (no database), `pnpm --filter @workspace/api-server run test:unit`:

```
tests 134  pass 134  fail 0  skipped 0
  src/lib/provenance/authority.test.mjs     11 pass
  src/lib/provenance/independence.test.mjs  15 pass
```

Database integration, run only under the hardened guard:

```
ALLOW_TEST_DB_RESET=1 TEST_EXPECTED_DB_NAME=opportunityai_test REQUIRE_DB_TESTS=1 \
TEST_DATABASE_URL="postgres://oa_test:$(cat /tmp/oa_pg_test_password)@localhost:55432/opportunityai_test" \
node --test --test-concurrency=1 $(find src -name '*.integration.test.mjs' -print)

tests 28  pass 28  fail 0  skipped 0
```

| Case | What it proves | Result |
|---|---|---|
| provenance A | 0003 + backfill are idempotent; bookmarks, plans, tasks, evidence content and opportunity fields survive | pass |
| provenance B | several providers on one canonical URL each keep their own discovery row | pass |
| provenance C | document versions and claims are immutable; a changed value supersedes rather than rewrites; `last_confirmed_at` advances only on real confirmation | pass |
| provenance D | title/adapter signals cannot grant `official`; unknown authority cannot be public; one independence transition per change; a re-fetch writes no event | pass |
| provenance E | `run_private` and `link_only` are enforced in SQL, not in TypeScript | pass |
| provenance F | cluster with no declaration → `unknown` (corroboration 0); a declared origin reclassifies every member at once; a re-fetch never flaps the status | pass |
| provenance G | officiality needs a **stored** publication date; the date is filled once and never overwritten or erased by a later undated fetch | pass |
| provenance H | replaying an older edition keeps the current pointer, writes no claims, does not advance `last_confirmed_at`, and records `staleVersion` in the event | pass |
| provenance I | confirmation inherits, never moves backwards, never touches a superseded row; exactly one current claim per source and fact; another source never supersedes this source's claim | pass |
| provenance J | claims project into `evidence[]` with old ids preserved, `claim:<id>` for claim-only rows, superseded rows only when referenced, rejected and `link_only` rows never projected, per-fact authority and corroboration computed, `toEvidenceDto` key whitelist, no `authority`/`corroborationCount`/`text_excerpt`/secret leakage, `getOpportunityDetail` filters requirement evidence ids | pass |
| provenance K | 0006 exact/unique/synthetic link levels, ambiguous pair untouched, fact-key guard, rejected repair, visibility event, byte-identical snapshot across re-runs, claims +1 only, 5 opportunities and 5 evidence rows survive | pass |
| provenance L | role matrix inserts, catalog `convalidated = t`, unknown role rejected by the constraint itself, re-applying 0005 duplicates nothing and rewrites no row | pass |
| isolation A–F | cross-user visibility, direct-id denial, run results not mixed, missing user row, multi-provider retention, identity resolution | pass |
| queue G–P | enqueue idempotency, retry timing, lease recovery, owner-scoped cancellation, heartbeat renewal, stale-worker denial, page persistence idempotency | pass |

Three defects found while writing these cases are fixed in this phase's test
code: an event query that read joined columns off the wrong object shape, a
supersession assertion that expected the *current* claim to be retired, and a
fixture row that violated `fact_claims_superseded_check` by setting
`superseded_at` without `superseded_by_claim_id`.

## 6. CI

`.github/workflows/ci.yml`:

- The migration step now applies `0004`, `0005`, `0006` after `0003` and
  `0003_backfill`, so a fresh CI database exercises the same chain as the local
  disposable database.
- `MIN_DB_TESTS` 21 → 28. The assertions were not weakened: the job still fails
  on a missing TAP summary, any failure, any skip, `pass != tests`, or a count
  below the minimum.
- The unit job was upgraded from a bare `test:unit` to `test:unit:tap` with the
  same shape of gate and `MIN_UNIT_TESTS=134`. This is one step beyond the plan
  (W7 only required the DB count) and exists because the Phase 2.7 unit suites
  (`authority`, `independence`) would otherwise pass CI silently if they stopped
  being discovered.
- Both gate snippets were executed locally and printed `GATE OK` with
  `tests=134 pass=134 fail=0 skipped=0` and `tests=28 pass=28 fail=0 skipped=0`.
- **The GitHub workflow itself did not run** — no push was made. Nothing here
  should be read as a green GitHub Actions badge.

## 7. Static checks and build

```
pnpm run typecheck:libs   (tsc --build)                 clean
pnpm run typecheck        (libs + 4 artifact projects)  clean
api-server build          (esbuild)                     clean
opportunity-ai build      (vite, PORT + BASE_PATH)      clean
```

`pnpm run build` at the repository root stops on `artifacts/mockup-sandbox`,
whose `vite.config.ts` requires `PORT` and `BASE_PATH` to be exported. With those
two variables set the whole workspace builds. This is a pre-existing property of
that package and unrelated to Phase 2.7; no Phase 2.7 file is involved.

## 8. Deliberate deviations from the plan

1. **Corroboration formula.** `corroborationCountsByClaim` returns
   `distinct_groups - 1` for the (fact, value) pair and `0` for any claim whose
   source is `mirror`, `syndicated_copy` or `unknown`. W5.4's literal formula
   counted every current claim; the acceptance criterion — a copy or an unknown
   contributes nothing — was kept, because the literal formula would let a
   syndicated network inflate its own support.
2. **`ownership.publisherMetadata` bridge.** `persist.ts:477` still treats the
   presence of a publisher name as an ownership signal when the caller supplies
   no explicit ownership. Removing it is W8 (P1) because it needs adapter
   metadata first; it is documented here rather than half-changed. Note that
   ownership alone no longer grants officiality: publication, cycle and
   page-level evidence are also required.
3. **Unit-count gate in CI** (section 6) — additive, not in W7.
4. **Cleanup leaves content-addressed documents.** `source_documents` rows are
   keyed by canonical URL and hash, so ingestion cases do not delete them; the
   disposable database currently holds 20 documents against 4 sources. Carried
   over from Phase 2.6 limitation 11; no privacy or assertion impact.

## 9. Limitations and remaining risks

1. Authority can still only reach `official_*` when the caller (or a future
   adapter) supplies publication/ownership metadata; today no adapter does, so
   real discovery traffic stays `unknown`/`run_private`. That is the correct
   fail-closed behaviour, but it means "official" is not yet reachable in
   production paths.
2. `mirror` remains unreachable automatically by design — it needs a
   near-duplicate detection signal that P0 does not include. Copy clusters are
   classified through the declared origin instead.
3. Legacy rows created by the `0003` backfill before 0006 keep their synthetic
   sources. 0006 repairs their semantics (claims, visibility, timestamps) but
   does not merge a synthetic source into a real one, because a mis-merge would
   destroy provenance history.
4. Sources that the `0003` backfill promoted to `public` stay public until they
   are fetched again: `persist.ts:501` demotes a `public` request to
   `run_private` whenever the recomputed authority is not official, so the fix
   lands on the next write, and 0006 only makes the historical transition
   auditable. A batch demotion was deliberately not added to the backfill.
4. Per-fact authority and corroboration are computed in the read model but are
   **not** serialized. `toEvidenceDto` emits exactly the ten OpenAPI fields, so
   clients cannot yet display "corroborated by 2 independent publishers". Adding
   fields needs approval (D3).
5. `quote_only` and `excerpt` still share one excerpt and `quote_only` is not
   trimmed (W10, P1). `link_only` content is now withheld in SQL, which closes
   the P0 part of that finding.
6. Run-view counts and the visibility audit workflow (W9, P1) are absent.
7. No terms-of-service state exists per source, so a public source can be shown
   without a licence check (P2).
8. `0004`'s cycle `CHECK` is `NOT VALID`; harmless today (only `NULL` rows
   existed) but it means the catalog reports `convalidated = f` for that
   constraint, unlike the role constraint, which is validated.
9. The migrations have only ever been applied to the disposable database and to
   a fresh CI container. Applying them to a real database needs a reviewed
   window because `ALTER TABLE` and the 0006 rewrite take locks and touch every
   legacy evidence row.
10. Nothing in this phase verifies the API over HTTP; the projection and privacy
    assertions are made against the read-model and `getOpportunityDetail`
    functions directly.
11. Document-level cycle state, publisher key and declared origin are only
    written when a page is fetched after this phase; `0004` deliberately leaves
    every pre-existing document `NULL`, and the read model then reports those
    facts as unknown rather than guessing.

## 10. Not implemented (out of the authorized scope)

- P1: W8 adapter-published metadata, W9 run-view corroboration counts, W10
  `quote_only` trim, per-fact fields in the public contract.
- P2: terms-of-service state, reconciliation/conflict modelling, AI-assisted
  extraction, append-only database protection, RLS.
- Phase 3: not started.

## 11. Constraint compliance

- Migrations applied only to the strictly verified disposable test database
  `opportunityai_test` behind `test-db-guard.mjs`; no production or permanent
  database was connected to or modified.
- No production data changed. No deployment, no commit, no push.
- PostgreSQL containers were not changed or deleted; `opportunityai-pg-test`
  stayed up and `freellmapi-freellmapi-1` was never contacted.
- `/tmp/oa_pg_test_password` was not deleted; its value was only ever passed
  through the shell environment, never printed.
- No automatic cleanup of test infrastructure was run; fixtures created by the
  suites were removed by the suites themselves (verified: 0 leftover role
  fixtures).
- P1, P2 and Phase 3 were not started; where P0 work required more, it was
  documented here instead of expanding scope.

## 12. Краткое резюме

Phase 2.7 выполнена строго в рамках разрешённого P0 (пункты 1–9). Независимость
источников теперь выводится из сохранённых фактов (издатель, заявленный
оригинал, copy-кластер) единым писателем `recomputeClusterIndependence`, поэтому
повторная загрузка страницы больше не сбрасывает `mirror`/`syndicated_copy` и не
выбирает «оригинал» произвольно: кластер с несколькими издателями и без заявления
падает в `unknown`, а `unknown` никогда не засчитывается как подтверждение.
Полномочия (authority) стали строже и факт-зависимыми: T0/T1/T2 требуют
сохранённой даты публикации (она заполняется один раз и не перезаписывается), а
`evaluateFactAuthority` применяется к каждому факту в read-model; неподтверждённые
и устаревшие по циклу факты получают `unknown`. Жизненный цикл claims исправлен:
`last_confirmed_at` продвигается только при реальном подтверждении и никогда не
движется назад, замена (supersession) учитывает порядок наблюдений и `published_at`,
исторические строки неизменны, повторная загрузка старого издания не становится
текущей. Факты из `fact_claims` теперь проецируются в публичный `evidence[]` со
старыми идентификаторами и `claim:<id>` для новых строк; приватность обеспечивается
в SQL, а `toEvidenceDto` отдаёт ровно десять полей контракта, поэтому ни
внутренние поля, ни приватные факты, ни текст документа не утекают. Роль-ограничение
заменено миграцией `0005` с сохранением всех допустимых значений, включая
`supporting`, а `0006` чинит backfill: однозначный canonical-fallback, защита по
fact-key, событие видимости и идемпотентность без потери истории. Миграцию `0003`
мы не переписывали — все исправления вынесены в `0005`/`0006`.

Проверки: `typecheck:libs`, полный `typecheck` и сборки api-server/фронтенда — без
ошибок; 134 unit-теста и 28 DB-теста пройдены, пропусков нет; оба CI-гейта
(`MIN_UNIT_TESTS=134`, `MIN_DB_TESTS=28`, «0 skipped», `pass == tests`) выполнены
локально и дали `GATE OK`. Сам GitHub Actions workflow не запускался — коммита и
пуша не было, поэтому утверждать «CI зелёный» нельзя.

Ограничения: официальные тиры пока недостижимы в реальном трафике, так как
адаптеры не передают метаданные издателя/публикации (это W8 — P1); `quote_only`
не укорачивается (W10 — P1); счётчики подтверждения не сериализуются в API без
вашего решения по контракту (D3); legacy синтетические источники не объединяются
с реальными, чтобы не потерять историю. Работу останавливаю здесь: P1, P2 и
Phase 3 не начинались и ждут отдельного разрешения.
