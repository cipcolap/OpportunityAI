# P0.6 — First Real User Journey

**Date:** 2026-11-18
**Scope:** Option B, as explicitly authorized. Existing production pipeline, disposable test environment only.
**Status:** API journey verified. Three authorized frontend fixes made. Browser UI journey **BLOCKED** (no Clerk configuration). Stopped here; no further phase started.

---

## 1. Verification legend

Every claim in this report is tagged with one of four categories. Nothing is presented as verified unless it was actually executed in this run.

| Tag | Meaning |
| --- | --- |
| **[P0.6-RUN]** | Executed and observed during this P0.6 run. |
| **[P0.5.3]** | Previously verified in `docs/P0_5_3_SURP_PUBLICATION_REPORT.md`; not re-proved here unless also tagged P0.6-RUN. |
| **[INSPECTION]** | Established by reading shipped code. No execution. |
| **[BLOCKED]** | Could not be executed. Cause stated. Never reported as passed. |

---

## 2. Infrastructure actions taken

All actions were confined to the disposable environment. No production database, credential, container or deployment was touched.

| Action | Result | Tag |
| --- | --- | --- |
| Docker daemon started (`open -a Docker`) | Server 29.9.2 reachable | [P0.6-RUN] |
| Disposable container `opportunityai-pg-test` started | `postgres:16-alpine`, Up, `127.0.0.1:55432->5432/tcp` | [P0.6-RUN] |
| Database identity confirmed | `current_database() = opportunityai_test`, PostgreSQL 16.15 | [P0.6-RUN] |
| Schema completeness confirmed | 22 public tables; all provenance columns present on `opportunity_sources` (`visibility`, `reuse_policy`, `authority`, `independence_*`, `last_confirmed_at`, …) | [P0.6-RUN] |
| Migration 0007 confirmed applied | `source_events_type_check` includes `publication_revoked` and `publication_reapproved` | [P0.6-RUN] |
| Pre-suite row counts | `opportunities=0`, `opportunity_sources=0`, `fact_claims=0` — P0.5.3 cleanup was complete | [P0.6-RUN] |
| Hardened test-DB guard | `GUARD_OK {ok:true, databaseName:"opportunityai_test", hostname:"127.0.0.1", port:55432, isLocal:true}`; `assertConnectedDatabaseMatches` passed before any destructive SQL | [P0.6-RUN] |

**No new migration was created. No migration was applied.** The schema was already complete from prior authorized phases, so the CI bootstrap sequence (`push-force` + 0001→0007) was not needed.

### 2.1 Credential repair — separately authorized

The approved path failed and was reported rather than bypassed:

1. `/tmp/oa_pg_test_password` **no longer exists** (`cat: No such file or directory`). No matching file survives in `/tmp` or `/private/tmp`.
2. The container's declared `POSTGRES_PASSWORD` was then tried and **rejected**: `28P01 password authentication failed for user "oa_test"`. The persisted volume was initialized with a different password than the current container env — which is why the deleted file existed.
3. With separate explicit approval, the disposable role's password was aligned to the container's own declared value via `docker exec … psql` (local trust). `pg_hba.conf` was **not** modified, no auth method was widened, no secret was printed, and no credential file was written.

`FreeLLMAPI` was left running and untouched. `/tmp/oa_pg_test_password` was never modified (it does not exist).

### 2.2 Interrupted first attempt — disclosed

The integration suite was first launched in the background and was **killed by an interrupt after 84 passing tests**, with no TAP summary. A residue check confirmed it left **no fixture residue**. The suite was then re-run in the foreground to completion. **All counts in §7 are from that complete run**, not from the interrupted one.

---

## 3. The journey, through the shipped API router

Executed by the existing suite `artifacts/api-server/src/routes/surp-ownership-http.integration.test.mjs` (S1–S8). No new harness was written and no repository function was substituted for a request.

**How it is real:** the rows are produced by `executeSourceJob` — the shipped source job — with only the network edge replaced by the captured live Case Western bytes (`src/lib/test/fixtures/case-edu-surp.html`, `case-edu-cansur.html`). Requests go over a loopback TCP socket with real `fetch` against the shipped Express router (`src/routes/index.ts`), so request parsing, the zod response contracts, the SQL visibility predicates and the route handlers are all production code. Both pages are ingested in the same run, so every read surface is swept against a **private neighbour**, not an empty database.

### 3.1 Authentication — TEST AUTHENTICATION, not a Clerk session

> **This is test authentication at the Clerk boundary only. It is NOT a real Clerk session, NOT a signed Clerk JWT, and NOT an authenticated browser test.**

`app.ts` mounts `clerkMiddleware` only when Clerk keys exist, and no keys are configured here. The existing harness (`src/lib/test/http-api.mjs:43-81`) therefore reaches the router through a `req.auth` handler carrying the brand symbol `Symbol.for("@clerk/express.auth")`, populated from an `x-test-user-id` header set **only by the test process**. Nothing in the shipped application trusts that header — **S8 proves it** by starting the shipped `app.ts` singleton with no test middleware and observing 401 for both anonymous and test-header requests. [P0.6-RUN]

No Clerk credential was provided, fabricated or inferred. No authentication bypass was added to the shipped application.

### 3.2 Journey steps

| # | Step | Evidence | Result | Tag |
| --- | --- | --- | --- | --- |
| 1 | Public Discovery listing | **S1** — `GET /opportunities?limit=50` → 200; SURP id present, CanSUR id absent | pass | [P0.6-RUN] |
| 2 | Card names the university | **S1** — `card.organizerName = "Case Western Reserve University"` while the stored identity key stays `case.edu` (response-level override only) | pass | [P0.6-RUN] |
| 3 | Opportunity detail | **S2** — `GET /opportunities/{id}` → 200 | pass | [P0.6-RUN] |
| 4 | Claims and evidence | **S2** — ≥6 evidence rows, every one `sourceUrl = LIVE_SURP_URL`, non-empty `quote` and `sourceTitle`, `evidenceStatus = "source_supported"` | pass | [P0.6-RUN] |
| 5 | Official source link | **S2** — `sources[].url = [LIVE_SURP_URL]`, `domain = case.edu`; **S1** — `card.officialUrl = LIVE_SURP_URL` | pass | [P0.6-RUN] |
| 6 | Save opportunity | **S5** — `POST /opportunities/{id}/save` → `{saved:true}` | pass | [P0.6-RUN] |
| 7 | Retrieve saved | **S5** — `GET /saved` → `[surpId]`, `organizerName = CWRU`, `isSaved = true`; `savedOnly=true` filter returns it; dashboard `savedCount = 1` | pass | [P0.6-RUN] |
| 8 | Unsave | **S5** — `DELETE /opportunities/{id}/save` → `{saved:false}`; `GET /saved` → `[]` | pass | [P0.6-RUN] |
| 9 | Unknowns stay unknown | **S2/S4** — see §3.3 | pass | [P0.6-RUN] |

Canonical source: `https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program`

### 3.3 Facts the page supports, and facts it does not

All asserted against the real HTTP response body in **S1/S2/S3/S4**. [P0.6-RUN]

| Field | Value | Basis |
| --- | --- | --- |
| `deadline` | `2027-01-15T23:59:59.999Z` | evidence quote matches `/Jan\. 15th, 2027/` |
| `deadlineType` | `exact` | stated closing date |
| `availabilityStatus` | `open` | deadline in the future, officially supported |
| `fields` | `["biomedical sciences"]` | stated |
| `countries` | `[]` | **the page states no country rule, so none is invented** |
| `costAmount` / `isFree` | `null` / `null` | no cost or stipend promoted into a contract field |
| `eligibilityStatus` | `verified` | every eligibility fact is explicitly stated on an official page — **not** because the card is public |
| education eligibility row | `status: "unknown"`, explanation matches `/rising juniors and seniors/i` | a stated student level is not a verified rule |
| citizenship criterion | absent | the SURP page states none |
| `requirements` | `["reference letters", "transcripts"]`, `isMandatory: false`, `evidenceIds: []` | page does not say mandatory; projection writes no child evidence links, so none are invented |
| `description` | exactly equals the `description` evidence quote | `quote_only` reuse policy |
| match vs full profile | `score: null`, `scoreStatus: insufficient_data`, matched `[Field]`, unknown `[Age, Country, Goal type, Language]`, `blockers: []` | available weight below threshold |

**Contract limitations honestly absent** (S2): the page names ASPET as sponsor, but no admissible field carries it — `"ASPET"` appears nowhere in the body and is never the organizer. Keys `sponsor`, `startDate`, `endDate`, `programDates`, `stipendAmount` do not exist. Programme dates (`May 24`, `2027-05-24`) are not the deadline and appear nowhere.

> The `reference letters` evidence quote contains a personal email address. It is **not reproduced** in this report.

### 3.4 Filters and dashboard (S3)

`status=open` → present; `status=verified` → present; `status=unverified` → absent; real `type` → present; `type=not-a-real-type` → absent; `savedOnly=true` → absent before saving. Dashboard `upcomingDeadlines` carries the card with the correct deadline and organizer; `upcomingCount ≥ 1`; a reader who ran nothing sees `recentActivity: []`. [P0.6-RUN]

---

## 4. Publication and provenance gates re-checked

Re-created from the captured bytes through the production pipeline and re-audited in this run. [P0.6-RUN]

**Operator ownership (O1–O12, all pass):** the exact SURP page + its exact declared publisher + the confirmation publish one real opportunity (O1); another page on the same host declaring the same publisher gets nothing (O2); any other publisher gets nothing even one the host record trusts (O3); the same publisher and path on any other host gets nothing (O4); a redirect away from the confirmed URL leaves the confirmation behind (O5); **CanSUR stays private with the confirmation in force and its authority unchanged** (O6); earlier approvals keep publishing on their own page-proven basis (O7); the confirmation answers ownership only — every other precondition still blocks publication (O8); withdrawing it takes the publication down and only an operator re-approval restores it (O9); re-fetching the same bytes creates no duplicate and loses no audit history (O10); a private source's claims never reach the public card (O11); a changed edition and a takedown keep every historical claim, quote and locator (O12).

**Revocation through HTTP (S6):** `reevaluatePublishedSourcePolicies(..., {apply:true})` with the shipped approval scope demotes only the SURP source; every reader surface loses it (404); the run owner keeps it with `organizerName = case.edu`, the same evidence ids and `deadline = null`.

**Terms sweep (T1–T14, all pass):** including T13 (a registry objection a published card outlived, applied only when asked) and T14 (a removed approval is withdrawn; never demotes on an unstated fact).

**Operator approval scope was not widened.** The suites install exactly the shipped records: `students-residents.aamc.org=Association of American Medical Colleges` plus `case.edu=Case Western Reserve University`; the single host-bound Pharmacology alias; and the single-URL ownership confirmation whose own scope text excludes every other Pharmacology page, the Cancer Center, CanSUR, University Hospitals and the Cleveland Clinic. AAMC approval unchanged. No new domain approved. No new `FACT_KEYS`, source integration or public API field added.

---

## 5. Trust and privacy

| Check | Evidence | Tag |
| --- | --- | --- |
| SURP public, CanSUR private | `seedBothPages` asserts `surpSource.visibility = "public"` and `cansurSource.visibility = "run_private"` | [P0.6-RUN] |
| Private neighbour not listable | S1 — `q=cansur` → `[]` | [P0.6-RUN] |
| Private neighbour not readable | S2 — reader `GET /opportunities/{cansurId}` → 404; owner → 200 | [P0.6-RUN] |
| Private neighbour not savable | S5 — save CanSUR → 404 | [P0.6-RUN] |
| No private leak on any reader surface | S7 — 8 surfaces, each 200 + `assertNoSecrets` + no CanSUR URL, site name, description, citizenship prose or id | [P0.6-RUN] |
| Detail body carries no private prose | S2 — no CanSUR URL, no `"Case Comprehensive Cancer Center…"`, no `"Launch Your Future in Cancer Research"` | [P0.6-RUN] |
| Public visibility ≠ verification | S2 — evidence stays `source_supported`; education eligibility stays `unknown`; `eligibilityStatus` derives from per-fact official support (`fact-projection.ts:629`), not from visibility | [P0.6-RUN] |
| Run privacy | S7 — owner activity readable; a stranger's run events → 404 | [P0.6-RUN] |
| Shipped app refuses unauthenticated reads | S8 — healthz 200/503; anonymous **and** test-header requests → 401 on list, detail, dashboard, saved | [P0.6-RUN] |
| **JASA disabled and restricted** | `jasa.ts:17-28` — `enabled: false`, `termsStatus: "restricted"`, all four capabilities `false`, `rateLimit.requestsPerMinute: 0`. `registry.ts:20` returns false on `!enabled || termsStatus !== "allowed"` **before** the `JASA_INGESTION_APPROVED` branch is reached, so the flag alone cannot enable it. Proved by the passing unit tests at `jasa.test.mjs:52-73`. `JASA_INGESTION_APPROVED` is ABSENT from the environment. | [INSPECTION] + [P0.6-RUN] |
| No fabricated demo opportunities | The only rows are the two captured live pages; no mock opportunity was created | [P0.6-RUN] |

---

## 6. Fixes made — only what the journey needed

Three changes, all frontend, all authorized. No backend, schema, contract, policy or dependency change.

### 6.1 Detail-page Location fallback (authorized item 5)

**Defect:** `pages.tsx` rendered `data.countries?.slice(0,2).join(', ') || (sourceOnly ? 'Unknown' : 'Global')`. For SURP, `countries = []` and `availabilityStatus = "open"` → `sourceOnly = false` → the detail page displayed **"Global"**, a location the page never states. It also contradicted the card footer, which already said "Location unknown".

**Fix:** new pure helper `artifacts/opportunity-ai/src/lib/opportunity-display.ts:1`

```ts
export function locationLabel(countries?: string[] | null): string {
  const named = (countries ?? []).map(country => country.trim()).filter(Boolean);
  return named.length ? named.slice(0, 2).join(', ') : 'Unknown';
}
```

Wired at `artifacts/opportunity-ai/src/pages/pages.tsx:71` (import at `:8`). The string `Global` no longer appears anywhere in `pages.tsx`.

**Deliberate boundary:** a country the page *actually states* is preserved. `domain.ts:86` treats a stated `global|worldwide|any country` value as a real eligibility signal, so suppressing such a value would discard source-supported data. The fix removes only the **invented** fallback. Unknown is represented as `[]` by the projection (`fact-projection.ts:300`, `unknown: []`), which now renders "Unknown".

### 6.2 Discovery empty-state copy (authorized item 7)

`pages.tsx:54` — was: *"Only research-backed opportunities from your own runs and your saved items are listed."* This omitted the shared public catalog and was misleading now that a published SURP card exists.

Now: *"Try a broader field or another opportunity type. Discovery lists published opportunities from the shared catalog, your own research runs, and your saved items."* — matches `visibleOpportunityCondition` (discoveredByUser OR savedByUser OR public+active shared catalog).

### 6.3 SaveButton error feedback (authorized item 8)

`components/shared.tsx:7,46,53` — the mutation had `onSuccess` only, so a failed save/unsave was silent. Added `onError` raising a destructive toast through the **existing** `@/hooks/use-toast` hook and the already-mounted `<Toaster/>` (`App.tsx:143`). **No new dependency.** The message distinguishes save from unsave and states that the shortlist is unchanged.

### 6.4 Explicitly left alone (out of scope)

- **Cost fallback** `"Not listed"` — honest, and not authorized to change.
- **Eligibility pill tone** — `data.eligibilityStatus === 'eligible'` never matches the stored `verified`/`unverified` values, so the tone is always amber. Cosmetic; the label text is correct and the status is evidence-backed. Not a journey blocker.
- **`ErrorState`** discarding backend error text — pre-existing, not a journey blocker.
- **`OpportunityCard` footer** (`shared.tsx:59`) — already honest ("Location unknown"); left untouched, so card and detail now differ only in wording, not in truthfulness.

---

## 7. Focused test and verification gates

### 7.1 Focused automated test (authorized item 6)

New `artifacts/opportunity-ai/src/lib/opportunity-display.test.mjs` — 4 tests, discovered by the existing `node --test src/lib/*.test.mjs` script. No new dependency, no jsdom, no testing-library.

1. No stated country → `Unknown`, never `Global` (`[]`, `null`, `undefined`, blank entries).
2. The published SURP shape (`countries: []`, `availabilityStatus: "open"`) → `Unknown` and explicitly `notEqual "Global"` — the exact regression.
3. Stated countries shown as written, capped at two, whitespace trimmed.
4. A genuinely stated `Global`/`Worldwide` value preserved, not replaced by `Unknown`.

### 7.2 Gate results — exact, from this run

| Gate | Command | Result | Floor | Tag |
| --- | --- | --- | --- | --- |
| API unit | `node --test --test-reporter=tap $(find src -name '*.test.mjs' ! -name '*.integration.test.mjs')` | **tests 238, pass 238, fail 0, skipped 0**, exit 0 | `MIN_UNIT_TESTS=238` → **GATE OK** | [P0.6-RUN] |
| PostgreSQL integration | `node --test --test-reporter=tap --test-concurrency=1 $(find src -name '*.integration.test.mjs')` | **tests 126, pass 126, fail 0, skipped 0**, exit 0, 223.6 s | `MIN_DB_TESTS=126` → **GATE OK** | [P0.6-RUN] |
| Frontend | `node --test --test-reporter=tap src/lib/*.test.mjs` | **tests 8, pass 8, fail 0, skipped 0** (was 4; +4 new) | none | [P0.6-RUN] |
| API typecheck | `npx tsc -p tsconfig.json --noEmit` | exit **0**, no diagnostics | — | [P0.6-RUN] |
| Frontend typecheck | `npx tsc -p tsconfig.json --noEmit` | exit **0**, no diagnostics | — | [P0.6-RUN] |
| API build | `node ./build.mjs` | exit **0** | — | [P0.6-RUN] |
| Frontend build | `PORT=22650 BASE_PATH=/ npx vite build --config vite.config.ts` | exit **0**, 1833 modules, built in 8.63 s | — | [P0.6-RUN] |
| Residue guard | `db-residue-check.mjs snapshot` → suite → `verify` | **"no fixture residue in opportunityai_test (21 tables compared)"**, exit 0 | — | [P0.6-RUN] |
| Privacy sweep | S7 + `assertNoSecrets` across 8 reader surfaces | pass | — | [P0.6-RUN] |

Both CI count gates require `tests == pass`, `fail == 0`, `skipped == 0` and `tests >= floor`. **All four conditions hold for both suites.** Nothing was skipped, so nothing is reported as passed that did not run.

The frontend build emits a pre-existing >500 kB chunk-size advisory. It is a warning, not an error, and was not introduced by these changes.

---

## 8. Blockers and NOT RUN

| Item | Status | Exact cause |
| --- | --- | --- |
| **Authenticated browser journey** (sign in, click through Discovery → Detail → Save → Saved → Unsave in a real browser) | **[BLOCKED]** | `VITE_CLERK_PUBLISHABLE_KEY`, `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` are all ABSENT; no `.env` exists at the repo root or in either artifact. `App.tsx:150` throws `Missing VITE_CLERK_PUBLISHABLE_KEY.`, caught by the `ErrorBoundary` in `main.tsx`, so the UI cannot render. No credential was fabricated. **No claim is made that a browser journey passed.** |
| **Signed Clerk JWT verification** | **[BLOCKED]** | Cannot verify a locally minted Clerk JWT without Clerk keys. The existing harness documents this gap rather than skipping a test (the CI gate fails on any skip). |
| **Rendered-DOM assertion that the detail page shows "Unknown"** | **[BLOCKED]** | No jsdom / testing-library / vitest in the workspace, and adding one is a new dependency — explicitly out of scope. The pure function is unit-tested (§7.1); the wiring at `pages.tsx:71` is verified by **[INSPECTION]** plus a clean typecheck and build. |
| **Live network discovery** | **NOT RUN** | Out of scope. The journey replays the captured live bytes through the shipped reader; no external fetch was made, so no robots.txt re-check was required. No claim of a new live discovery is made. |
| **Local frontend↔API wiring** | **[INSPECTION]** | Production relies on the Replit edge (`/api`→8080, `/*`→static 22650). The API serves only `/api` with no `express.static`, and `vite.config.ts` has no `server.proxy`, so locally the two are unconnected by default. Not a defect in the shipped topology; not changed. |

### 8.1 Previously verified, not re-proved here

The specific P0.5.3 row identifiers (opportunity `2c500846-…`, source `c43c24a0-…`) and the 17 recorded HTTP requests belong to that phase's run. Those rows were cleaned up; this run created and cleaned up its own. The **behaviour** was re-proved end-to-end here (§3, §4); the **historical identifiers** are [P0.5.3] only.

`docs/PRODUCT_READINESS_AUDIT.md` is stale on one central point: its finding B1 ("no `update(opportunitiesTable)`") is contradicted by `fact-projection.ts:666`, wired at `persist.ts:831` and `revocation.ts:166`. Its §1.8 (save has no `onError`) was accurate and is now fixed (§6.3).

---

## 9. Restrictions honored

No Clerk credentials provided or fabricated. No claim of a real authenticated browser journey. No authentication bypass added to the shipped app. **No new migration created or applied.** No production database or credential used. Publisher trust, alias scope and operator approval scope unchanged. CanSUR not published. JASA left disabled and restricted. No new `FACT_KEYS`, source integrations or public API fields. No provenance, authority, visibility or publication rule weakened. `FreeLLMAPI` and every unrelated container untouched. `/tmp/oa_pg_test_password` not modified. No SSRF, robots or rate-limit change. No deployment, commit or push. All test data disposable and cleaned up, verified by the residue guard.

**Files changed:** `artifacts/opportunity-ai/src/pages/pages.tsx`, `artifacts/opportunity-ai/src/components/shared.tsx`.
**Files added:** `artifacts/opportunity-ai/src/lib/opportunity-display.ts`, `artifacts/opportunity-ai/src/lib/opportunity-display.test.mjs`, this report.
Nothing else in the working tree was modified by P0.6.

---

## 10. Stop

The first real user journey has been demonstrated and audited **through the shipped API router**, the privacy checks are complete, and the three authorized fixes are in place with a focused regression test. Every gate that could run, ran and passed; every gate that could not run is listed in §8 with its exact cause.

**Stopped here. No further phase started. Awaiting the next authorization.**

The remaining gap to a genuinely user-visible journey is configuration, not code: a Clerk publishable key (and secret key for the API) plus the local edge or a dev proxy. That is a separate decision and was not undertaken.