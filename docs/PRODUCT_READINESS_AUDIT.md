# OpportunityAI — Final MVP Product Readiness Audit (A–Z)

Date: 2026-11-01
Commit under audit: `d31edcb` (working tree, 55 modified/untracked entries)
Authorised scope: read-only product audit. **No source code, schema, migration, container, or deployment was modified by this task.** The only file created is this report.

---

## 0. Executive summary

OpportunityAI is a well-architected research-provenance engine wrapped in a competent but shallow product shell. The trust layer (authority tiers, independence, claim lifecycle, privacy projection) is genuinely implemented and genuinely tested. The product layer — the part a real user touches — is not yet able to deliver its core promise, because of one dominant defect and several structural gaps.

**The dominant defect is structural inertness.** The ingestion pipeline writes an `opportunities` row with every substantive fact field hard-coded to null/empty, and no code path ever updates that row afterwards. Derived facts (deadline, countries, cost, age, language, eligibility, requirements) are computed into `fact_claims` and projected into the evidence panel, but they are never materialised onto the `opportunities` columns the UI and the matcher read. Consequence chain, all observable from source:

- [persist.ts:220-243](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts) writes `deadline: null`, `countries: []`, `fields: []`, `languages: []`, `ageMin/ageMax: null`, `costAmount: null`, `applicationUrl: null`, `organizerWebsite: null`, `eligibilityStatus: "unknown"`, `availabilityStatus: "unverified"`, `lastVerifiedAt: null`.
- There is **no `update(opportunitiesTable)` anywhere in production code** (verified by repo-wide grep; the only writes are the single `insert` at [persist.ts:318](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts)).
- Therefore the match score is always `insufficient_data`: every weighted factor requires `opportunity.countries.length > 0` / `.languages.length > 0` / age / deadline, so `availableWeight` never reaches 40 ([domain.ts:80-141](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)).
- Therefore the Discover "Open now" and "Verified eligibility" filters always return zero rows ([domain.ts:351-353](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)).
- Therefore the Dashboard "Upcoming deadlines" module is permanently empty (it selects on `deadline`, always null — [domain.ts:366-372](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts), rendered at [pages.tsx:43](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)).
- Therefore the detail page always shows `Deadline unknown`, `Location unknown`, `Free/Unknown` cost ([pages.tsx:68-70](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)).

**Second-order blockers, independent of the above:** there is no notifications subsystem anywhere in the repo (grep for `notification` across frontend, API and schema returns zero hits); there is no i18n mechanism at all, so the RU/EN/KZ requirement is 0% met while `index.html:2` pins `lang="en"`; non-Latin (Cyrillic/Kazakh) content silently breaks deduplication and fingerprinting; and 62 production/test source files including the entire `lib/provenance/` subsystem, `dedupe.ts`, all 7 SQL migrations, `docs/` and `.github/workflows/ci.yml` are **untracked at HEAD**, so a fresh clone cannot build or test this product.

### Readiness at a glance

| Area | Verdict | Single reason |
|---|---|---|
| Auth / session | **Close to ready** | Clerk browser+server wired on all 12 protected routes; never executed end-to-end here |
| API surface | **Ready, under-contracted** | 20 endpoints match the spec 1:1; the spec declares no security scheme and omits 401/400/429/500 |
| Provenance / trust engine | **Ready (Phase 2.7)** | 134/134 unit + 28/28 DB tests executed green this cycle |
| Privacy enforcement | **Ready** | SQL-side `run_private`/`link_only` suppression, tested |
| Discovery coverage | **Not ready** | 1 usable source (Tavily); 5 candidates/run; no RU/KZ sources; categories guessed from snippets |
| Opportunity data quality | **Broken** | `persist.ts:220-243` + no `update(opportunitiesTable)` |
| Matching | **Broken (by dependency)** | Always `insufficient_data` |
| Application tracker / plans | **Partial** | 4 hard-coded generic tasks, no due dates, no real requirements |
| Notifications | **Not implemented** | Zero code |
| Localization RU/EN/KZ | **Not implemented** | No i18n library, no dictionaries |
| UI/UX | **Partial** | Cohesive design, but unlabelled controls, no sorting/pagination, no error text from backend |
| Accessibility | **Partial/weak** | No ARIA on progress, `maximum-scale=1`, colour-only status, no live regions |
| Delivery / ops | **Not ready** | Untracked code, no migrate command, no Dockerfile, Replit-only deploy |
| Real-user readiness | **NOT READY** | A user can sign up and queue a search, then sees unverifiable stub rows with no dates, no places, no deadlines and no match |

**What is explicitly *not* claimed by this report:** this audit ran no server, no browser, no HTTP request, and no database connection. Every statement below is static analysis of the current tree, except where it cites test results actually executed in the Phase 2.7 cycle (documented in `docs/PHASE_2_7_REPORT.md`). Section 3 separates the two rigorously.

---

## 1. Page-by-page audit

Route table source: [App.tsx:89-105](/path/to/OpportunityAI/artifacts/opportunity-ai/src/App.tsx). There are exactly 13 routes and **no more page files**: the entire product UI is `pages/pages.tsx` plus `pages/not-found.tsx`. Pages the brief asks about and that **do not exist**: `/profile` (profile editing lives inside Onboarding and Settings), `/tasks` (tasks live only inside a plan), `/tracker` (`/applications` is the tracker), `/evidence` (evidence is a section of the detail page), `/notifications` (absent repo-wide).

### 1.1 Landing — `/` (`HomeRoute` → `LandingPage`)

- **Exists and renders.** `isLoaded` gate shows `LoadingState`; signed-in users are redirected to `/dashboard` ([App.tsx:83-87](/path/to/OpportunityAI/artifacts/opportunity-ai/src/App.tsx)).
- **Backend connection:** none needed, none present. Static marketing page.
- **Buttons work?** The CTAs route to `/sign-up` — functional. No dead links found.
- **Stub content:** the document description meta is still the Replit placeholder — `index.html:7` `"OpportunityAI — built on Replit. Update this description to reflect the app."` (also duplicated in og/twitter tags at `index.html:9-14`). This is user-visible in every link preview.
- **Errors:** N/A. **Mobile:** shares the global viewport defect (`maximum-scale=1`, `index.html:5`).
- **Readiness: ready for launch** with a copy fix.

### 1.2 Sign in / Sign up — `/sign-in`, `/sign-up` (`AuthPage`)

- Rendered through Clerk. `clerkMiddleware()` is mounted server-side and there is no dev bypass, so the gate is real.
- **Not verified by execution in this session.** A working sign-in requires a valid Clerk publishable+secret pair for this environment; none was exercised here.
- `GET /api/auth/user` ([routes/auth.ts:9](/path/to/OpportunityAI/artifacts/api-server/src/routes/auth.ts)) exists for the session probe.
- **Known data gap:** the `users` table columns `email`, `name`, `avatarUrl` are **never written** by any production code path. Identity lives only in Clerk; the local row is an id + timestamps. Any future feature that wants "your profile picture" from our DB will find nothing.
- **Readiness: probably ready (unverified).**

### 1.3 Onboarding — `/onboarding`

- Wired to `useUpdateProfile` → `PUT /api/profile` ([routes/opportunity-ai.ts:109](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)). Real DB write to `user_profiles`.
- **Form works in principle**, but the persisted values are **English option literals** (countries, fields, languages as free strings). With no i18n layer, a Russian/Kazakh user stores `"United Kingdom"` and the matcher compares against English source strings only.
- **Missing `onError`:** the mutation has no error handler, so a failed save shows no message — see §5.3.
- **Readiness: partially implemented** — functional for EN only, silent on failure.

### 1.4 Dashboard — `/dashboard`

- Connected to `GET /api/dashboard` ([routes/opportunity-ai.ts:130-185](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)); real queries, real payload, no mock data.
- Four modules: metrics, "From your research runs", "Coming up" (deadlines), "Recent agent activity" ([pages.tsx:43](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)).
- **Two of four modules are permanently empty/degenerate** because of the inertness chain: `upcomingDeadlines` requires `deadline IS NOT NULL` (always false) → always renders "No deadlines on your radar yet."; `taskCount/completedTaskCount` only ever counts the 4 synthetic plan tasks.
- "Plan progress" divides by `taskCount` with a zero guard — no NaN, but always 0% until a user checks a box.
- **Readiness: partially implemented** — the page works, the data behind two cards cannot exist yet.

### 1.5 Discovery / Search — `/discover`

- Fully wired to `GET /api/opportunities` with `{q, type, status, limit: 24}` ([pages.tsx:49-52](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)). Real data, real loading/error/empty states, real "Clear filters" action.
- **No pagination UI.** `limit: 24` is fixed; the `offset` parameter exists in the contract and is honoured by `listOpportunityViews` ([domain.ts:366-372](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)) but no control ever sends it. A user with >24 results cannot reach the rest. `data.total` is shown, which makes truncation visible and unexplainable ("187 opportunities found" with 24 shown and no way forward).
- **No sorting at all.** The OpenAPI spec defines no `sort` parameter ([lib/api-spec/openapi.yaml](/path/to/OpportunityAI/lib/api-spec/openapi.yaml), 20 operations), so this is a design gap, not a UI omission. Ordering is hard-coded to `updatedAt DESC, id DESC`.
- **Two of three status options are dead:** "Open now" and "Verified eligibility" filter on `availabilityStatus='open'` / `eligibilityStatus='verified'` ([domain.ts:351-353](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)); the pipeline writes only `"unverified"` and `"unknown"` ([persist.ts:240-241](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts)). Selecting them always yields the empty state.
- Search is a `LIKE '%q%'` on title/description with proper escaping ([domain.ts:354-357](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)) — no full-text, no ranking, no stemming.
- `savedOnly` is declared in the contract as `zod.coerce.boolean()` ([api-zod/src/generated/api.ts:270](/path/to/OpportunityAI/lib/api-zod/src/generated/api.ts)) — `?savedOnly=false` coerces to `true` because any non-empty string is truthy. Not reachable from this page, but reachable from any hand-built URL.
- **Readiness: partially implemented.** Honest, working, and visibly incomplete.

### 1.6 Opportunity details — `/opportunities/:id`

- Wired to `GET /api/opportunities/:id` with visibility enforcement; 404 for inaccessible ids ([routes/opportunity-ai.ts:215-229](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)). Real, not stubbed.
- Sections: header + facts, Eligibility, Requirements, Sources & evidence, Match sidebar ([pages.tsx:68-70](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)).
- **Facts trio is always `{Deadline unknown} / {Free|Unknown} / {Location unknown|Global}`** — direct consequence of §0.
- **Requirements section is always empty.** `opportunityRequirementsTable` is selected ([domain.ts:258](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)) and rendered, but **never inserted by production code** (only by a test fixture at `provenance.integration.test.mjs:1275`). Users will perpetually see "No requirements have been extracted from this source."
- **Eligibility always shows one hard-coded "unknown" row** — [persist.ts:408](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts) inserts exactly `criterion: "eligibility", status: "unknown", evidenceIds: []`.
- **Match sidebar: honest failure.** `match.data || data.match` ([pages.tsx:70](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)); `insufficient_data` yields `null` score → renders `—`/100 and the `scoreStatus` text. Not a crash, but the product's headline feature never produces a number.
- `match` is fetched from **`GET /opportunities/:id/match`, which is rate-limited as a write and performs a DB write** — a GET with side effects (see §6.4).
- The `match_results` table is read ([domain.ts:231-232](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)) and never written — cached matches can never be reused.
- **"Official page" link is a raw `officialUrl`** — the fetched page URL, not a verified application portal; labelled "Retrieved source page" when `sourceOnly` is true, which is *always* true in practice ([pages.tsx:70](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)). The `role="status"` disclaimer is good practice.
- **Readiness: partially implemented.** Structure excellent, content hollow.

### 1.7 Evidence & sources (section of the detail page, not a route)

- **This is the strongest part of the product.** `projectOpportunityEvidence` + `toEvidenceDto` ([provenance/read-model.ts](/path/to/OpportunityAI/artifacts/api-server/src/lib/provenance/read-model.ts)) project claims to evidence with stable ids, `droppedEvidenceIds`, and SQL-side suppression of `run_private` and `link_only` content. Covered by the 28 executed DB integration tests.
- **However, in real runs only one evidence row exists per opportunity:** `field: "description"` with `confidence: "0.700"` and `evidenceStatus: "source_supported"` **hard-coded** ([persist.ts:255-264](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts)). No deadline/cost/eligibility evidence is ever attached to the opportunity row.
- Because adapters never populate `publishedAt`/`publisherName` ([sources/official-page.ts:100-110](/path/to/OpportunityAI/artifacts/api-server/src/lib/sources/official-page.ts) returns only `finalUrl, title, domain, retrievedAt, textContent, links`), `officialEligible` is always false, no source ever reaches official authority, and the visibility gate demotes every requested `public` source to `run_private` ([persist.ts:501-503](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts)). **Net effect: in production nothing is public, so the evidence panel shows the excerpt only to the run's owner.** Correct by design, but it means the trust tier never actually engages.
- The rich per-source metadata computed by Phase 2.6/2.7 (independence groups, corroboration counts, per-fact authority) is **not serialized into the evidence DTO** — the contract exposes exactly 10 fields. The engine is smarter than the UI can show.
- **Readiness: engine ready, product partially implemented.**

### 1.8 Saved — `/saved`

- Wired to `GET /api/saved` ([routes/opportunity-ai.ts:260](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)); real rows, real empty state.
- Save/unsave round-trips through `POST`/`DELETE /opportunities/:id/save` ([routes/opportunity-ai.ts:231,248](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)) with `SaveButton` invalidating saved/list/dashboard caches ([shared.tsx:43-51](/path/to/OpportunityAI/artifacts/opportunity-ai/src/components/shared.tsx)). This works.
- **No error surface on failure**: `SaveButton` supplies only `onSuccess` ([shared.tsx:51](/path/to/OpportunityAI/artifacts/opportunity-ai/src/components/shared.tsx)); a 401/429/500 silently leaves the button in the old state.
- No bulk actions, no notes, no tags, no "remove all". Acceptable for MVP.
- **Readiness: ready (with the error-handling gap).**

### 1.9 Application Tracker — `/applications`

- Wired to `GET /api/plans` ([routes/opportunity-ai.ts:405](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)). Real data.
- **Unbounded query** — no `limit`, no `offset`; `getPlans` performs an N+1 per-plan task load ([domain.ts:417+](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)). Fine at 5 plans, pathological at 500.
- **Deadline management does not exist as a feature.** The tracker has no deadline column because `opportunities.deadline` is always null (§0), and `application_tasks.dueDate` is serialized ([routes/opportunity-ai.ts:452](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)) but **never populated** at creation. There is no due-date editor UI.
- **Readiness: partially implemented** — a list of plans, not a tracker.

### 1.10 Application plans — `/applications/:id`

- Wired to `GET /api/plans/:id` and `PATCH /api/plans/:id/tasks/:taskId` ([routes/opportunity-ai.ts:417,433](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)).
- **Every plan is the same 4 sentences.** `createPlan` inserts 4 hard-coded, `suggested: true`, `sourceEvidenceIds: []` rows ([domain.ts:409-413](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)): "Read official eligibility requirements", "Create or confirm your application account", "Prepare your application materials", "Review before submitting manually". They are honest (explicitly framed as suggestions, and the last one states the product never submits) — but they are not a plan generated from this opportunity.
- Users cannot add, edit, reorder or delete a task; only toggle status/priority.
- **No `onError` on task toggle** → checkbox appears to flip and then reverts with no explanation.
- **Readiness: partially implemented (cosmetically complete, substantively a stub).**

### 1.11 Tasks

- Not a route. Only exist inside a plan. Covered above. There is no cross-plan task list, no due dates, no reminders, no calendar — which is exactly why notifications (§2.13) are the missing keystone.

### 1.12 Settings — `/settings`

- Wired to `GET`/`PUT /api/profile`; real persistence; shows account identity from Clerk and research preferences.
- **Language control: does not exist** (no i18n). **Notification preferences: do not exist** (no notifications). **Delete account / export data: do not exist** — a GDPR/Clean Act exposure if real users are onboarded (see §6.7).
- **No `onError`** on save; failures are silent.
- Unlabelled `<select>` and `<textarea>` controls (see §5.4).
- **Readiness: partially implemented.**

### 1.13 Agent / Research run — `/agent`

- Wired to `POST /api/research-runs`, `GET /api/research-runs/:id`, `GET .../events`, `POST .../cancel`, `GET /api/research-runs` history ([routes/opportunity-ai.ts:276-352](/path/to/OpportunityAI/artifacts/api-server/src/routes/opportunity-ai.ts)).
- **This is the most carefully built page in the product** ([pages.tsx:133](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)): separate loading / error / empty states for the run panel, distinct "status could not be refreshed → showing last known state" banner, explicit cancel-pending and cancel-error states, per-source candidate/persisted/error breakdown, retry buttons, `data-testid` on every interactive element. This is the pattern the rest of the app should copy.
- Polling, not SSE/WebSocket — the contract has no streaming operation, so "Live activity" is a poll. Acceptable; the label overpromises slightly.
- **The run can only ever find ≤5 search candidates + ≤3 discovered links** ([research-source.ts:50](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-source.ts) `MAX_RESULTS = 5`, [job-runner.ts:36,329,414](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/job-runner.ts) `MAX_DISCOVERED_LINKS = 3`), from ≤4 queries ([plan.ts:73-74](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/plan.ts)). The UI is more capable than the engine feeding it.
- **Readiness: partially implemented** (excellent UX, minimal yield).

### 1.14 Not found — fallback route

- `NotFound` ([pages/not-found.tsx](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/not-found.tsx)) renders but is visually off-brand relative to the design system (see §5.5).

### 1.15 Page audit coverage table

| Route | Real backend data | Stubs/dead content | Buttons & forms | Error state | Verdict |
|---|---|---|---|---|---|
| `/` Landing | n/a | placeholder meta desc | OK | n/a | Ready |
| `/sign-in`,`/sign-up` | Clerk | — | not executed | Clerk-owned | Unverified |
| `/onboarding` | yes | — | works, silent on error | missing `onError` | Partial |
| `/dashboard` | yes | 2 of 4 modules always empty | OK | present | Partial |
| `/discover` | yes | 2 of 3 status filters dead | OK | present | Partial |
| `/opportunities/:id` | yes | facts, requirements, eligibility, match | OK | present | Partial |
| evidence section | yes | 1 hard-coded evidence row | links OK | present | Partial |
| `/saved` | yes | — | OK, silent on error | missing | Partial |
| `/applications` | yes | deadline column dead | OK | present | Partial |
| `/applications/:id` | yes | 4 canned tasks | toggle, silent on error | missing | Partial |
| `/settings` | yes | no lang/notifications/data export | save silent on error | missing | Partial |
| `/agent` | yes | capped yield | full lifecycle incl. cancel | best in app | Partial |
| `*` Not found | n/a | — | OK | n/a | Ready (style drift) |

---

## 2. Feature map

Legend: **FULLY IMPLEMENTED** / **PARTIALLY IMPLEMENTED** / **NOT IMPLEMENTED** / **NOT VERIFIED** (code exists, never executed here) / **BROKEN** (cannot produce its intended result given current code).
Per the brief: *having an endpoint is not the same as the user function being ready* — the third column states the user-visible outcome.

| # | Feature | Status | User-visible outcome | Evidence |
|---|---|---|---|---|
| 2.1 | Clerk authentication | NOT VERIFIED | Browser + server middleware both wired, no dev bypass; never exercised end-to-end in this audit | `main.tsx`/`App.tsx` provider, `clerkMiddleware()` in API bootstrap |
| 2.2 | Authorization / row isolation | FULLY IMPLEMENTED | Per-user scoping enforced in app SQL; cross-user 404 verified by executed tests | `domain.ts:164-179`, `read-model.ts:30-40`, `isolation.integration.test.mjs` |
| 2.3 | Postgres Row-Level Security | NOT IMPLEMENTED | Isolation is application-layer only — a single raw-query bug becomes a cross-tenant leak | no `CREATE POLICY`/`ROW LEVEL SECURITY` in any migration |
| 2.4 | User profile CRUD | PARTIALLY IMPLEMENTED | Save works; EN literals only; silent on failure | `routes/opportunity-ai.ts:82,109` |
| 2.5 | Local `users.email/name/avatarUrl` | NOT IMPLEMENTED | Columns exist, never written | grep: no production write |
| 2.6 | Discovery (research runs) | PARTIALLY IMPLEMENTED | Runs, persists ≤8 rows, reports honestly — but each row is a fact-less shell | `job-runner.ts`, `persist.ts:220-243` |
| 2.7 | Search | PARTIALLY IMPLEMENTED | substring `LIKE` over own rows; no ranking, no pagination UI | `domain.ts:354-357` |
| 2.8 | Filters | BROKEN (partial) | 2 of 3 status values can never match; type filter works | `domain.ts:351-353` vs `persist.ts:240-241` |
| 2.9 | Sorting | NOT IMPLEMENTED | fixed `updatedAt DESC`; no `sort` in the contract | `openapi.yaml` (20 ops, none sorted) |
| 2.10 | Pagination | PARTIALLY IMPLEMENTED | server honours `offset`, client never sends it | `domain.ts:371` vs `pages.tsx:51` |
| 2.11 | Research Engine (queue/worker/retry/lease) | FULLY IMPLEMENTED | DB queue with `FOR UPDATE SKIP LOCKED`, heartbeat lease, retry policy, unit-tested | `queue.ts`, `worker.ts`, `job-runner.ts` |
| 2.12 | Worker placement | PARTIALLY IMPLEMENTED | co-started inside the API process; every replica runs a worker | `index.ts:27` |
| 2.13 | Source adapters | PARTIALLY IMPLEMENTED | 1 of 3 usable. Tavily searchable; JASA blocked by design; `official_web` is only a page fetcher | `registry.ts:6-10`, `jasa.ts:81-89,99-104`, `official-page.ts:100-110` |
| 2.14 | `source_registry` table | NOT WIRED | written by health probes, never read to drive discovery | `health.ts:27-43`, no reader |
| 2.15 | Deduplication | BROKEN for non-Latin | merges only `exact_duplicate`; Cyrillic/Kazakh titles normalize to empty and simhash collapses to a constant | `dedupe.ts:20-28`, `fingerprint.ts:29-31` |
| 2.16 | Copy clusters | BROKEN for non-Latin | constant `0000000000000000` fingerprint ⇒ unrelated Cyrillic pages can share a `copy_cluster_id` | `repository.ts:431-439,455-464` |
| 2.17 | Provenance authority tiers T0–T4 | FULLY IMPLEMENTED | `officialEligible` requires recorded publication; never satisfied in practice because adapters emit no `publishedAt` | `authority.ts:139,166,280,307`; `official-page.ts:100-110` |
| 2.18 | Independence groups / corroboration | FULLY IMPLEMENTED | distinct publisher groups − 1; single writer `recomputeClusterIndependence`; executed tests cover it | `independence.ts:120-216` |
| 2.19 | Claim lifecycle & supersession | FULLY IMPLEMENTED | immutable history, greatest-of `last_confirmed_at`, stale-edition replay keeps the current pointer | `persist.ts:462-521`, 28 DB tests |
| 2.20 | Evidence projection | FULLY IMPLEMENTED | stable ids, `claim:<id>` synthetics, `droppedEvidenceIds`, SQL-side privacy | `read-model.ts:30,66,170,268,316,380` |
| 2.21 | Per-fact authority surfaced to users | NOT IMPLEMENTED | computed and stored, absent from the 10-field evidence DTO | `toEvidenceDto` |
| 2.22 | Reuse policies (`link_only`/`excerpt`) | NOT IMPLEMENTED (dead) | enforced in SQL, but the pipeline never sets `reusePolicy` — unreachable | `persist.ts` provenance patch |
| 2.23 | Matching | BROKEN | `availableWeight` never ≥ 40 ⇒ score always `null` / `insufficient_data` | `domain.ts:80-141` |
| 2.24 | `match_results` cache | NOT WIRED | read at `domain.ts:231`, never written | repo-wide grep |
| 2.25 | Save / unsave | FULLY IMPLEMENTED | toggle + 3-cache invalidation; no failure feedback | `shared.tsx:43-51` |
| 2.26 | Application plans | PARTIALLY IMPLEMENTED | 4 identical hard-coded suggestions per opportunity | `domain.ts:409-413` |
| 2.27 | Tasks | PARTIALLY IMPLEMENTED | status/priority toggle only; `dueDate` never populated; no CRUD | `domain.ts:409-413`, `routes/opportunity-ai.ts:452` |
| 2.28 | Deadline extraction | NOT IMPLEMENTED | claims may hold a deadline, but `opportunities.deadline` is always null | `persist.ts:235` |
| 2.29 | Deadline reminders | NOT IMPLEMENTED | no code | — |
| 2.30 | Dashboard | PARTIALLY IMPLEMENTED | 2 of 4 modules depend on always-null columns | `routes/opportunity-ai.ts:130-185` |
| 2.31 | Notifications | NOT IMPLEMENTED | zero matches repo-wide | grep `notification` = 0 |
| 2.32 | Localization RU / EN / KZ | NOT IMPLEMENTED | no i18n lib, no dictionaries, `lang="en"`, EN option literals persisted | `index.html:2`, `pages.tsx:49` |
| 2.33 | Official-source verification | NOT IMPLEMENTED (correctly disclaimed) | capability was removed in an earlier phase; UI states this openly | `Pill`/disclaimer at `pages.tsx:70` |
| 2.34 | Application submission | NOT IMPLEMENTED (by design) | explicitly "never submits applications automatically" | `domain.ts:413` |
| 2.35 | Admin / moderation console | NOT IMPLEMENTED | no route, no role column | — |
| 2.36 | Rate limiting | PARTIALLY IMPLEMENTED | in-memory token bucket, writes only, per-process — no protection across replicas | `rate-limit.ts:16-35` |
| 2.37 | Migration application to a real DB | NOT IMPLEMENTED | 7 SQL files exist; no repo command applies them; `post-merge.sh` uses `push` | `scripts/post-merge.sh` |
| 2.38 | CI | NOT VERIFIED (never run) | workflow exists locally, untracked, and GitHub Actions has never executed for this repo | `.github/workflows/ci.yml` untracked; `docs/PHASE_2_7_REPORT.md` CI section |

**Endpoint ↔ feature honesty check.** All 20 operations exist and are reachable, but six of them back a user function that cannot succeed: `/dashboard` (empty modules), `/opportunities?status=open|verified` (always 0), `/opportunities/:id/match` (always `insufficient_data`), `/plans` + `/plans/:id/tasks/:taskId` (canned tasks, no dates), and the `requirements[]` array inside `/opportunities/:id` (always `[]`). "Endpoint present" ≠ "feature ready" holds in exactly these places.

---

## 3. User scenarios — executed vs. reasoned

The brief requires naming what was really tested. **Executed in the Phase 2.7 cycle, results real and reproducible**: 134/134 unit tests (0 skipped), 28/28 PostgreSQL integration tests against the disposable DB `opportunityai_test` at 127.0.0.1:55432 (0 skipped), `tsc` typecheck clean, workspace builds clean with `PORT`+`BASE_PATH` set, and both CI count gates (`MIN_UNIT_TESTS=134`, `MIN_DB_TESTS=28`) locally reported `GATE OK`. See `docs/PHASE_2_7_REPORT.md`.

**Not executed in this audit**: no server boot, no HTTP request, no browser session, no Clerk login, no live Tavily call, no research run, no DB connection, no migration. Reasons, stated plainly: `TAVILY_API_KEY` and a valid Clerk keypair for a live environment were not exercised, and the standing constraints of this task forbid deployment and container changes. Therefore **every scenario below is NOT VERIFIED end-to-end**, and I am not claiming any user-facing success that was not measured.

| # | Scenario | Status | What is actually known |
|---|---|---|---|
| S1 | Sign up → onboarding → dashboard | **NOT VERIFIED** | Code path complete and type-safe. Clerk round-trip untested here. Landing *will* be empty-state: `/dashboard` reads real tables that a brand-new user has no rows in; three of four cards show their designed empty states, which is correct behavior. |
| S2 | Queue a research run and see results | **NOT VERIFIED end-to-end; statically predicted** | Requires `TAVILY_API_KEY` — absent from `.env.example`, so a fresh environment produces a run that fails at the source step and surfaces `providerStatus: "not_configured"` plus the honest `providerMessage`. If the key is present, the run yields ≤5 candidates and ≤8 persisted rows, each with null deadline/countries/cost. |
| S3 | Search / filter the discovered set | **NOT VERIFIED** | `q` and `type` are structurally functional. `status=open` and `status=verified` are structurally dead (§2.8). Non-Latin queries return nothing for `q` and silently degrade dedupe (§2.15). |
| S4 | Open a detail page and judge the opportunity | **NOT VERIFIED** | The page renders, the disclaimer is honest, and the three facts read "unknown". A user cannot decide anything from it. This is the MVP's core failure — a product-integrity issue, not a crash. |
| S5 | Save → revisit in Saved | **NOT VERIFIED** (logic unit-covered) | Mutations + cache invalidation present in code; no executed HTTP test. |
| S6 | Generate a plan → tick tasks | **NOT VERIFIED** | Works structurally; the plan is 4 canned strings unrelated to the opportunity; no due dates; failures are silent. |
| S7 | Track deadlines / get reminded | **IMPOSSIBLE TODAY** | Two independent gaps: deadline never lands on the row (`persist.ts:235`) and notifications do not exist (§2.31). No credentials or environment could change this — the code is absent. |
| S8 | Use the product in RU or KZ | **IMPOSSIBLE TODAY** | No localization mechanism at all, plus non-Latin content actively breaks fingerprinting. Not a credentials problem. |

**Bottom line on scenarios:** S1–S6 could plausibly pass a smoke test once credentials exist. S7 and S8 cannot pass by any amount of testing, because the features are not implemented.

---

## 4. Discovery quality by category

Requested categories vs what the classifier can actually produce. The **only** typing signal is 9 substring tests over the search snippet/title, frozen at ingestion time ([sources/candidate.ts:21-33](/path/to/OpportunityAI/artifacts/api-server/src/lib/sources/candidate.ts)) — there is no LLM classification, no page-content typing, and no correction after the snippet changes.

| Category | Inferable? | Mechanism | Quality verdict |
|---|---|---|---|
| Scholarships | Yes | `"scholarship"` substring | English-only; "стипендия"/"шағылым" never match |
| Grants | Yes | `"grant"` substring | High false-positive rate ("grant-writing tips" pages) |
| Internships | Yes | `"internship"` | English-only |
| Fellowships | Yes | `"fellowship"` | English-only |
| Hackathons | Yes | `"hackathon"` | Adequate |
| Summer schools | Yes | `"summer school|programme|program"` | Adequate |
| Research programs | Yes | `"research program|programme"` | Adequate |
| Olympiads | Yes | `"olympiad"` | Narrow; "олимпиада" never matches |
| Competitions | Yes | `"competition"` | Adequate |
| **Volunteering** | **NO** | not in `inferOpportunityType` at all | **Never inferred** — falls to `other` |
| **Educational Programs** | **NO** | **absent from the enum**, so unrepresentable | Cannot be filtered or displayed |

### What actually works, and why coverage cannot be claimed

- **One searchable source.** `createSearchAdapters` filters on `capabilities.search` ∧ allowed ([registry.ts:38-45](/path/to/OpportunityAI/artifacts/api-server/src/lib/sources/registry.ts)); only Tavily declares `search: true` ([tavily.ts:23](/path/to/OpportunityAI/artifacts/api-server/src/lib/sources/tavily.ts)). JASA returns `ok:false` on **both** config branches and its `search()` throws `terms_restricted` ([jasa.ts:81-89,99-104](/path/to/OpportunityAI/artifacts/api-server/src/lib/sources/jasa.ts)) — a deliberate, documented Terms-8.2 restriction, not a bug. `official_web` has no search capability; it is the page fetcher.
- **Hard yield ceiling per run:** ≤4 queries ([plan.ts:73-74](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/plan.ts)), `max_results: 5` sent to the provider ([research-source.ts:50,568](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-source.ts)), ≤3 discovered links ([job-runner.ts:36,414](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/job-runner.ts)). **One run ≈ five to eight opportunities at most.**
- **Requested type/country do not filter the search.** The user's goal text is turned into queries; there is no `country` or `language` parameter passed to Tavily, so "opportunities in Kazakhstan" is a keyword hope, not a filter.
- **Zero RU/KZ-focused sources.** No directory, no government portal, no regional adapter. Nothing in `sources/` targets `kz`/`ru` domains. **This report therefore makes no claim of country or program coverage — it is single-English-web-source discovery with a 5-result ceiling.**
- **Non-Latin content is actively mishandled.** `normalizeIdentity` strips everything outside `[a-z0-9]` ([dedupe.ts:20-28](/path/to/OpportunityAI/artifacts/api-server/src/lib/dedupe.ts)) → Cyrillic titles normalize to `""`; `tokenize` matches `/[a-z0-9]+/g` ([fingerprint.ts:29-31](/path/to/OpportunityAI/artifacts/api-server/src/lib/provenance/fingerprint.ts)) → a Cyrillic page yields zero shingles → simhash degenerates to a constant, letting unrelated pages share a `copy_cluster_id` ([repository.ts:431-439,455-464](/path/to/OpportunityAI/artifacts/api-server/src/lib/provenance/repository.ts)). `pageIsRelevant` then fails and authority falls to `unknown`. Claim-extraction regexes are English-only.
- **`organizerName` is the hostname** ([persist.ts:226](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts)) — users see `www.example.edu`, not the organizing body.
- **Freshness mechanisms absent:** no cache/TTL, no re-verification schedule, no expiry, no `lastVerifiedAt` writer. `provenanceStatus`/`lastReconciledAt` columns are dead.
- **Formats:** `official-page` accepts HTML only — PDFs and JSON feeds are rejected. No `robots.txt` check. `Retry-After` is never read, so 429 backoff is heuristic ([policy.ts:48-68](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/policy.ts)).
- **Unbounded scans:** several lookups use `limit(5)`/`limit(100)` with no `ORDER BY` (non-deterministic), and `persist.ts:298-299` matches on `organizerName = page.domain` across a column with **no index** (the `opportunities_organizer_name` index is absent; the `opportunity_sources.url` index was dropped by `0001:51`).

**Net discovery assessment:** honest, bounded, defensible engineering wrapped around a genuinely thin supply chain. It finds a handful of English-language pages and reports accurately that it found a handful.

---

## 5. Design & UX

### 5.1 Visual integrity — good

One coherent system: `font-display` headlines, `font-data` numerics, teal primary with an amber accent, generous card radii, consistent `Pill`/`Metric`/`EmptyState` primitives ([shared.tsx:22-41](/path/to/OpportunityAI/artifacts/opportunity-ai/src/components/shared.tsx)). The Agent page and detail page look like a real product. The `bg-[hsl(var(--sidebar))]` hard-coded panel colours on the match card are the one place tokens are bypassed.

### 5.2 Navigation — complete for the routes that exist

Persistent `AppShell` sidebar, every card links to its detail page, back-links present, breadcrumbs implicit. Two structural complaints: the sidebar promises surfaces the router doesn't have (there is no Notifications entry because there is no notifications page — consistent, but it means the IA is one page short of the product narrative), and `/applications` and `/applications/:id` are the only place a user learns their deadlines, which are always empty.

### 5.3 Loading / empty / error — the biggest UX gap after the data itself

- **Loading**: `LoadingState` skeletons used on Dashboard, Discover, Detail. Agent page has three distinct states. Good.
- **Empty**: every list has a designed `EmptyState` with an action. Very good.
- **Error: the backend message is thrown away.** `ErrorState` renders a fixed sentence — "Try again in a moment. If the issue persists, the provider may be taking a short break." ([shared.tsx:35-37](/path/to/OpportunityAI/artifacts/opportunity-ai/src/components/shared.tsx)) — regardless of whether the server said `401 not authenticated`, `429 rate limited` or `500 database error`. All five API list/detail responses carry `{ error: string }`, and none of it is shown.
- **Four mutations have no `onError` at all**: onboarding save, settings save, `createPlan`, task toggle, plus the `match` query. Failure is indistinguishable from "nothing happened". Only `/agent` handles errors properly; it should be the template.

### 5.4 Responsive — one real defect, several risks

- **`maximum-scale=1` in `index.html:5` disables user pinch-zoom.** This is a WCAG 1.4.4 failure and, on a product whose core content is long legalistic program text, a genuine usability blocker on phones. Should be the cheapest fix in this report.
- Grids are correctly tiered (`sm:grid-cols-2`, `md:grid-cols-2 xl:grid-cols-3`, `lg:grid-cols-[.8fr_1.2fr]`), and the Discover filter bar stacks `flex-col lg:flex-row`. Detail-page `<aside>` is `sticky top-24` — on a short viewport the match card can trap scroll. **Not verified in a real browser.**
- The Agent page's 4-column stat strip and the timeline's nested connector column are the two layouts most likely to break at 320px.

### 5.5 Accessibility — insufficient

- `<select data-testid="select-opportunity-type">` and the goal `<textarea>` have **no `<label>` and no `aria-label`** ([pages.tsx:49,133](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)); the search input is only implicitly wrapped.
- `ProgressBar` is a bare `<div>` with an inline width — no `role="progressbar"`, `aria-valuenow`, or text equivalent ([shared.tsx:27-29](/path/to/OpportunityAI/artifacts/opportunity-ai/src/components/shared.tsx)).
- Status is conveyed by colour (`bg-primary` vs `bg-accent` dots, tone-only `Pill`s) with the label text as the only redundancy in some spots and none in others (`ActivityRow`, [pages.tsx:47](/path/to/OpportunityAI/artifacts/opportunity-ai/src/pages/pages.tsx)).
- No `aria-live` on the polling run timeline — progress updates silently for screen readers. One `role="status"` exists (the source-only disclaimer).
- Positive: `data-testid` coverage is thorough, focus rings are declared on the textarea, and there is an `ErrorBoundary` with a route-keyed reset ([App.tsx:107-110](/path/to/OpportunityAI/artifacts/opportunity-ai/src/App.tsx)).
- `not-found.tsx` uses styling inconsistent with the design system.

### 5.6 Component unity — high, with dead weight

The app builds almost entirely from `shared.tsx` primitives + `ui/card`, `ui/badge`, `ui/button` — visual consistency is genuinely good. Cost: **55 shadcn files in `components/ui/` are imported nowhere**, inflating the tree and the review surface. One frontend test file exists (`src/lib/research-state.test.mjs`, 4 tests) and **is not run by any CI job**.

### 5.7 RU/EN/KZ on every page — not met, at 0%

There is no translation layer to add strings to. Every label is an inline English literal inside JSX across `pages.tsx` and `shared.tsx`; `index.html:2` is `lang="en"`; the persisted profile vocabulary is English. A language toggle would require extracting several hundred strings, re-keying stored profile values, and localising backend `providerMessage`/`error` strings. **Status: NOT IMPLEMENTED, on every page.**

### 5.8 Prioritized visual/UX problem list

1. Pinch-zoom disabled (`index.html:5`) — a11y blocker, one-line fix.
2. Backend error text discarded + 5 missing `onError` handlers — users cannot tell what failed.
3. Permanent "unknown" facts on every card/detail because of data, not design — the UI honestly displays emptiness, which reads as a broken product.
4. `requirements` and `eligibility` sections render perpetual "nothing extracted" copy — looks unfinished.
5. Match score permanently `—`/100 with a status label — headline feature visually dead.
6. No sorting, no pagination while `total` is displayed — promises results it can't deliver.
7. Two dead filter options ("Open now", "Verified eligibility").
8. Unlabelled `select`s/`textarea`; `ProgressBar` without ARIA.
9. No `aria-live` on the run timeline.
10. Replit placeholder meta/OG description visible in every share preview.
11. No notifications surface, though the product narrative implies reminders.
12. `not-found.tsx` style drift; 55 unused UI components.

---

## 6. Security & data integrity

**Genuinely good:**
- Per-user scoping in every read path ([domain.ts:164-179](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts), [read-model.ts:30-40](/path/to/OpportunityAI/artifacts/api-server/src/lib/provenance/read-model.ts)) with cross-user access covered by executed integration tests.
- Privacy enforced **in SQL**, not by filtering after the fact: `run_private` and `link_only` content cannot reach a response for a non-owner.
- Immutable claim history — supersession retires rows rather than mutating them; the 28 executed DB tests assert immutability and correct `last_confirmed_at` monotonicity.
- `LIKE` input is escaped and length-capped ([domain.ts:355-356](/path/to/OpportunityAI/artifacts/api-server/src/lib/domain.ts)); ids are parsed before use; no raw string interpolation into SQL was found.
- Outbound DB credentials are guarded: `test-db-guard.mjs` blocks metadata IPs and hosted-DB suffixes before any test connects.
- SSRF: page fetching is bounded to adapter-supplied URLs and non-HTML content types are rejected; a hard timeout is enforced ([job-runner.ts:340](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/job-runner.ts)).

**Gaps, ranked:**
1. **The OpenAPI spec declares no security scheme at all** and omits 401/400/429/500 responses; `ErrorResponse` has no zod validator ([lib/api-spec/openapi.yaml](/path/to/OpportunityAI/lib/api-spec/openapi.yaml)). The contract implies a public API for what is a private, authenticated product.
2. **No CSP / no helmet.** Fonts load from `fonts.googleapis.com` and no `Content-Security-Policy` header is set.
3. **Rate limiting is per-process, in-memory (`new Map`), writes only** ([rate-limit.ts:16-35](/path/to/OpportunityAI/artifacts/api-server/src/lib/rate-limit.ts)). With more than one replica the limits multiply; unbounded reads (`/plans`, `/research-runs/:id/events`) are unthrottled entirely.
4. **GET requests with side effects**: `ensureUser` writes on read paths, and `/opportunities/:id/match` is a GET carrying `writeRateLimit` — semantically wrong for caches/proxies and it consumes the write budget.
5. **No Row-Level Security.** Isolation lives entirely in application code — defence-in-depth is one layer, not two.
6. **`TRUST_PROXY` is consumed in two places** with no single validator, and the Clerk proxy forwards `Clerk-Secret-Key`; a mis-set proxy header chain becomes a spoofing path.
7. **Phantom env vars** (`SESSION_SECRET`, `SEARCH_PROVIDER_URL`) referenced in code/docs but unused; `.env.example` omits `TAVILY_API_KEY` while documenting variables that do nothing. An operator following the docs will mis-configure the app.
8. **`/api/healthz` returns 503 unless DB *and* Clerk keys are present** ([routes/health.ts:9-26](/path/to/OpportunityAI/artifacts/api-server/src/routes/health.ts)) and it is the deployment probe — a Clerk outage takes the app out of rotation.
9. **Data-erasure absent**: no delete-account or data-export endpoint. Onboarding real users in the EU/KZ without one is a compliance exposure.
10. **Integrity risks from query shape**: `organizer_name`-keyed matching ([persist.ts:298](/path/to/OpportunityAI/artifacts/api-server/src/lib/research-engine/persist.ts)) has no index; several `limit(N)` reads lack `ORDER BY`, so "pick any row" is non-deterministic under concurrent writes.
11. **Delivery integrity: 62 untracked source/test/SQL files.** The provenance subsystem, `dedupe.ts`, all migrations, `docs/` and `ci.yml` are absent from HEAD, so the reviewed product cannot be reproduced from the repository.

---

## 7. Bug register (reproducible from code)

| ID | Severity | Bug | Evidence |
|---|---|---|---|
| B1 | Blocker | Extracted facts never written onto `opportunities`; no update path exists | `persist.ts:220-243`; zero `update(opportunitiesTable)` |
| B2 | Blocker | Match always `insufficient_data` (B1 consequence) | `domain.ts:141` |
| B3 | Blocker | Status filters `open`/`verified` return 0 forever | `domain.ts:351-353` vs `persist.ts:240-241` |
| B4 | Blocker | Dashboard deadlines permanently empty | `routes/opportunity-ai.ts:130-185` + null `deadline` |
| B5 | Blocker | Non-Latin text empties identity normalization → dedupe silently no-ops | `dedupe.ts:20-28` |
| B6 | Blocker | Constant simhash for non-Latin docs → false copy clusters | `fingerprint.ts:29-31`, `repository.ts:431-439,455-464` |
| B7 | High | `z.coerce.boolean()` turns `savedOnly=false` into `true` | `api-zod/src/generated/api.ts:270` |
| B8 | High | `requirements[]` always empty; table never written | `domain.ts:258` vs no insert |
| B9 | High | `match_results` read but never written; cache dead | `domain.ts:231` |
| B10 | High | `source_registry` written, never read | `health.ts:27-43` |
| B11 | High | Backend error messages discarded in all `ErrorState` uses | `shared.tsx:35-37` |
| B12 | High | Missing `onError` on 4 mutations + match query | `pages.tsx` onboarding/settings/plan/task |
| B13 | High | Evidence `confidence "0.700"` / `evidenceStatus "source_supported"` hard-coded | `persist.ts:261-263` |
| B14 | High | No source is ever `public` (adapters emit no `publishedAt`), so all trust tiers stay dormant | `official-page.ts:100-110`, `persist.ts:501-503` |
| B15 | Medium | `index.html` meta/OG description still the Replit placeholder | `index.html:7-14` |
| B16 | Medium | `maximum-scale=1` blocks zoom | `index.html:5` |
| B17 | Medium | `test` script glob excludes `src/lib/provenance/*.test.mjs` while including integration files | `artifacts/api-server/package.json` |
| B18 | Medium | `/plans` unbounded + N+1; `/research-runs/:id/events` unbounded | `routes/opportunity-ai.ts:405,352` |
| B19 | Medium | Dead columns `provenanceStatus`, `lastReconciledAt`, `task.dueDate` | schema vs writes |
| B20 | Medium | `organizerName` = hostname, unindexed lookups | `persist.ts:226,298` |
| B21 | Low | `SESSION_SECRET` / `SEARCH_PROVIDER_URL` phantoms; `.env.example` incomplete | env docs |
| B22 | Low | Worker co-located with the API process | `index.ts:27` |
| B23 | Low | 55 unused shadcn components; 1 frontend test never run | `components/ui/` |
| B24 | Low | `pnpm install --frozen-lockfile` documented as failing | `docs/PROJECT_AUDIT.md:141` |

---

## 8. Missing capabilities (no code exists)

Notifications & reminders (email/push/in-app) · deadline extraction onto opportunities · re-verification and staleness expiry · sorting and pagination UI · RU/EN/KZ localization · language toggle · Volunteering & Educational Programs categories · multi-source discovery (RU/KZ directories, official portals, structured feeds) · official-source verification · task CRUD, due dates and calendar view · account deletion and data export · admin/moderation console · RLS policies · CSP · cross-process rate limiting · a documented way to apply migrations · a Dockerfile / non-Replit deploy path · contract tests and HTTP-level tests · typecheck/build/lint/e2e in CI.

---

## 9. Prioritized MVP plan

Sequenced so each stage is small and independently verifiable. Ordered by user-visible value, not engineering elegance.

### P0 — required before real users (6 stages)

**P0.1 Materialise extracted facts onto the opportunity row.** Add a single writer that promotes current, authority-qualified claims into the `opportunities` columns (`deadline`, `countries`, `fields`, `languages`, `age_min/max`, `cost_*`, `is_free`, `application_url`, `organizer_website`, `eligibility_status`, `availability_status`, `last_verified_at`) after claim supersession settles. Reuse the existing `CURRENT_FACT_KEYS`/`evaluateFactAuthority` machinery — **it already computes these values; they simply are not persisted to the row.**
*Verify:* run one bounded research job against the disposable DB, then assert `deadline IS NOT NULL` and `countries <> '{}'` for a fixture page with known text. Extend `provenance.integration.test.mjs` rather than inventing a new harness.
*Unblocks:* B1–B4, B8, and filters S3/S4. This is the highest-leverage change in the product.

**P0.2 Ship the error surface.** Make `ErrorState` accept and render the backend `error` string; add `onError` to onboarding save, settings save, `createPlan`, and task toggle; fix `B7` by replacing `z.coerce.boolean()` with an explicit enum/boolean parse.
*Verify:* 4 frontend tests in `research-state.test.mjs`-style unit tests + a mutation-failure assertion; run in CI (currently the frontend suite is never invoked).

**P0.3 Make non-Latin content safe.** Unicode-aware tokenization/normalization in `dedupe.ts` and `fingerprint.ts`, language-agnostic relevance in `pageIsRelevant`, and a guard that refuses to assign a `copy_cluster_id` when shingles are empty.
*Verify:* unit fixtures with RU and KZ titles asserting (a) non-empty normalized identity, (b) distinct fingerprints for two unrelated Cyrillic pages, (c) no shared cluster.

**P0.4 Fix the two one-line blockers: `maximum-scale=1` and the placeholder meta/OG copy** (`index.html:5,7-14`), plus `<label>`/`aria-label` on the two `select`s and the `textarea`, and ARIA on `ProgressBar`.
*Verify:* `axe` pass on `/discover` and `/agent` at 360px; manual zoom check.

**P0.5 Make the contract describe the real API.** Add the Clerk bearer security scheme, 401/400/429/500 responses, a validated `ErrorResponse`, and either remove or wire `savedOnly`/`offset`/`limit` so the spec and the client agree. Add a contract test that boots the app and hits all 20 endpoints — the repo currently has **zero HTTP-level tests**.
*Verify:* new job in CI; 20/20 endpoints asserted, including a cross-user 404.

**P0.6 Repair delivery integrity.** Commit the 62 untracked files (provenance subsystem, dedupe, migrations, docs, `ci.yml`) so the audited tree is reproducible; add `db:migrate` and `db:status` scripts that apply 0001→0006 through the same hardened guard used by tests; add a Dockerfile or an equivalent documented non-Replit run path; complete `.env.example` (add `TAVILY_API_KEY`, delete the phantoms).
*Verify:* fresh clone → `pnpm install` → `db:migrate` → `test:unit` + `test:db` all green. **Without this stage nothing above is deployable.**

### P1 — important for a usable product (5 stages)

**P1.1 Two more real sources, honestly gated.** Add a RU/KZ-friendly directory adapter and one structured official-program adapter, each with `termsStatus` recorded and an env flag like the existing `JASA_INGESTION_APPROVED` pattern. Raise the ceilings deliberately (`MAX_RESULTS`, `MAX_DISCOVERED_LINKS`) and expose them as run policy, not constants.
**P1.2 Finish the category enum** — add `volunteering` and `educational_program`, type from page content as well as the snippet, and let the user's requested `type` actually restrict the search.
**P1.3 Sorting + real pagination** on `/opportunities` (`sort` by deadline / match / relevance; cursor or offset), with the UI sending it.
**P1.4 Real application plans**: derive tasks from `requirements`/`eligibility` once P0.1 lands; add due dates (the column already exists), task add/edit/delete, and a deadline view.
**P1.5 Notifications, minimally**: in-app notification rows + a `/notifications` page + a daily digest of upcoming saved deadlines. Email delivery in a second stage. Start with the DB table and the read path so the UI and the reminder logic can decouple.

### P2 — can ship after launch

RU/KZ translation dictionaries and the persisted-vocabulary migration · localization of backend message strings · `source_registry`-driven scheduling, re-verification and staleness expiry · PDF/JSON ingestion · `robots.txt` and `Retry-After` compliance · Row-Level Security · Redis-backed rate limiting + worker separation · admin console · pruning the 55 unused components · CSP, dependency audit, lint/typecheck/e2e jobs in CI · data export & account deletion · moving `match_results` to a real cache.

### Already done — do not rebuild

The following are complete, tested, and only need *connecting*: the research queue/worker/lease/retry engine; migrations 0001–0006 and their schema; the whole `lib/provenance/` layer (authority tiers, independence groups, corroboration counts, claim lifecycle and supersession, stale-edition handling, `fingerprint`, `versions`); the claim→evidence projection with SQL-side privacy suppression; the 20-endpoint API and generated client/hooks; Clerk auth with no dev bypass; per-user isolation with executed cross-user tests; the full `/agent` run lifecycle including cancellation and error taxonomy; save/unsave with cache invalidation; landing/auth/settings/saved/dashboard skeletons; the design system and `shared.tsx` primitives; the test-DB guard; the CI count gates; and 134 unit + 28 DB tests that all pass today. **P0.1 in particular should be implemented as a projection step over the existing claim machinery, not as a new extraction pipeline.**

---

## 10. Readiness assessment by area

| Area | Score | Basis |
|---|---|---|
| Backend architecture | **8/10** | Clean layering, real queue, proven in tests; docked for GET side effects, in-process worker, unbounded queries |
| Data model & integrity | **7/10** | 21 tables, disciplined additive migrations, immutability enforced; 3 tables inert, no migrate command |
| Provenance & privacy | **9/10** | Best-engineered subsystem; 28 executed tests; never engages its top tiers only because adapters supply no publication metadata |
| API & contracts | **5/10** | 20 endpoints complete and honest; spec has no security scheme, no error schema, one coercion bug, zero HTTP tests |
| Discovery & content | **2/10** | One English web source, ≤8 rows/run, guessed categories, no RU/KZ supply, non-Latin breaks it |
| Product data quality | **1/10** | The inertness chain (B1) makes every user-facing fact field empty |
| Frontend functionality | **5/10** | Every route wired to real data; dead filters, no pagination/sorting, silent failures |
| UX / visual design | **6/10** | Cohesive and polished; undermined by perpetual "unknown" states and placeholder copy |
| Accessibility | **3/10** | Zoom disabled, unlabelled controls, no ARIA progress, no live regions; `data-testid` discipline is a plus |
| Localization | **0/10** | No i18n mechanism exists |
| Notifications/reminders | **0/10** | No code |
| Security | **5/10** | Strong authn/authz and privacy; no CSP, weak rate limiting, no RLS, no erasure path |
| Tests | **6/10** | 134+28 executed and green with 0 skipped; zero HTTP/contract/e2e coverage; minimums equal actual counts, so no headroom |
| CI/CD & deployment | **2/10** | Workflow never ran; untracked code; no migrate command; Replit-only |
| Documentation | **4/10** | Rich docs incl. a candid Phase 2.7 report; several stale "Done" claims and contradictory test counts |
| **Real-user readiness** | **2/10** | A user can register, search and save, and will then see a list of pages with no dates, no locations, no deadlines, no match score, no reminders and no language they can choose |

**Verdict.** OpportunityAI is not ready for real users, and the reason is unusually specific: the trust engine works and the product shell works, but the wire between them — claims → opportunity row — does not exist. That single defect (B1) produces four of the five blockers and degrades six more. P0.1 plus P0.2/P0.3/P0.6 turns a demo into a credible beta; discovery supply (P1.1), notifications (P1.5) and localization (P2) are what the product's stated mission additionally requires, and none of them exist today.

---

## 11. Резюме (Russian)

Аудит выполнен в режиме только чтения; изменён исключительно этот файл. Код, схема, миграции, контейнеры, FreeLLMAPI и деплой не затрагивались, Phase 3 не начиналась.

**Главный вывод.** Провенанс-движок (полнота источников, независимость, жизненный цикл утверждений, приватность на уровне SQL) реализован и подтверждён реально выполненными тестами: 134/134 unit и 28/28 DB-интеграционных, 0 пропущено, typecheck и сборки чистые. Но продукт не готов к реальным пользователям из-за одного структурного дефекта: конвейер записывает строку `opportunities` с жёстко нулевыми полями (`persist.ts:220-243`), а `update(opportunitiesTable)` в production-коде отсутствует вообще. Из этого следуют все остальные «поломки»: матчинг всегда `insufficient_data`, фильтры «Open now»/«Verified eligibility» всегда пусты, блок дедлайнов на Dashboard всегда пуст, страница детали показывает «Deadline unknown / Location unknown», секция Requirements всегда пуста.

**Что отсутствует полностью:** уведомления (ни одной строки кода), локализация RU/EN/KZ (нет i18n-слоя, `lang="en"`, хранимые английские литералы), сортировка, пагинация в UI, категории Volunteering и Educational Programs, верификация официальных источников, удаление аккаунта и экспорт данных.

**Discovery.** Реально работает один источник — Tavily; JASA заблокирован по Terms 8.2 (осознанно), `official_web` лишь загружает страницу. Потолок одного запуска — ≤5 кандидатов и ≤3 найденные ссылки. Тип категории = 9 подстрочных проверок по сниппету. Источников RU/KZ нет, параметра страны/языка в запросе тоже. **Покрытие стран или программ не заявляется — доказательств нет.** Кириллица и казахский текст молча ломают дедупликацию и simhash (константный отпечаток ⇒ ложные copy-кластеры).

**UI/UX.** Дизайн целостный, состояние загрузки/пустоты/ошибки продуманы на странице `/agent`, но текст ошибки бэкенда выбрасывается (`shared.tsx:35-37`), у пяти мутаций нет `onError`, отключён pinch-zoom (`index.html:5`), контролы без label, `ProgressBar` без ARIA, мета-описание осталось заглушкой Replit.

**Доставка.** 62 файла исходников и тестов (весь `lib/provenance/`, `dedupe.ts`, все 7 миграций, `docs/`, `ci.yml`) не отслеживаются в git на коммите `d31edcb`; в репозитории нет ни одной команды, которая применила бы миграции к реальной БД; GitHub Actions ни разу не выполнялись.

**План.** P0 = дописать проекцию «claims → opportunities», вернуть пользователю текст ошибки, починить Unicode-нормализацию, закрыть a11y-мелочи и placeholder-копирайт, привести OpenAPI к реальности (security scheme, коды ответов, HTTP-тесты), закоммитить исходники и добавить `db:migrate`. Это шесть небольших проверяемых этапов, и первый из них снимает четыре блокера сразу. P1 = ещё два источника (включая RU/KZ), добить категории, сортировка и пагинация, настоящие планы заявок, минимальные уведомления. P2 = локализация, пере-верификация, RLS, вынос воркера, админ-консоль.

**Готовность для реальных пользователей: 2/10.** Причина не в отсутствии функций-обёрток, а в разорванной цепи «извлечённые факты → строка возможности»: её восстановление вместе с P0.2, P0.3 и P0.6 превращает демо в бета-версию.
