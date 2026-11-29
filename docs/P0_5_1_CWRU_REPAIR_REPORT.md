# MVP P0.5.1 — CWRU Pipeline & API Repair

Scope: the eight sections of the P0.5.1 brief — repair the boilerplate matcher that
deleted the Case Western program prose (§1), establish what SURP and CanSUR actually
declare as their publisher and decide the organizer question honestly (§2), repair the
`PUT /profile` 500 that reported failure after a successful write (§3), repeat the
bounded CWRU discovery through the real production path over HTTP (§4), keep JASA
closed (§5), run every gate (§6), report (§7) and stop at the constraints (§8).

Status: **§1 and §3 are fixed and proven. §2 is decided and BLOCKED: neither page is
published, because neither declares the one organizer the operator approved, and the
justification for an alias is an act only the operator can perform. §4 re-ran the real
discovery — two live pages, both held private, zero public opportunities created. §6
is green: unit 191/191, PostgreSQL + HTTP integration 104/104, both builds and both
typechecks clean, residue gate clean. Six defects that the extraction fix exposed are
recorded, not loosened (§9).**

| Gate | Result |
| --- | --- |
| Unit (`*.test.mjs`, no database) | `# tests 191 # pass 191 # fail 0 # skipped 0` (23 files) |
| PostgreSQL + HTTP integration (disposable DB `opportunityai_test`) | `# tests 104 # pass 104 # fail 0 # skipped 0` (11 files) |
| Fixed in this phase | D1 (extraction) and D3 (`PUT /profile`), both from `docs/P0_5_CWRU_DISCOVERY_REPORT.md` §9 |
| New tests | 7 in `research-source.test.mjs`, 1 in `publisher-trust.test.mjs`, PR1–PR6 (`profile-http`), C10 (`case-western-activation`), W7 rewritten |
| Real live fetch | 1 `robots.txt` GET, then 2 page GETs — only the two approved URLs, 0 external portals (§4.1) |
| Live outcome | 2 opportunities persisted, both `visibility = run_private`, `authority = unknown`, 0 visible to an unrelated reader |
| Fixture-residue gate (`scripts/db-residue-check.mjs`, 21 tables) | `no fixture residue in opportunityai_test` |
| api-server `tsc -p tsconfig.json --noEmit` | clean |
| api-server `node ./build.mjs` | clean |
| frontend `tsc -p tsconfig.json --noEmit` | clean |
| frontend `vite build` | clean — JS 517.70 kB (gzip 153.35), CSS 110.30 kB (gzip 18.41); needs `PORT` and `BASE_PATH`, and repeats the pre-existing chunk-size warning |
| CI counters | `.github/workflows/ci.yml`: `MIN_UNIT_TESTS` 183 → 191, `MIN_DB_TESTS` 97 → 104 |
| Deploy / commit / push | **not done** (§8) — `HEAD` is still `d31edcb`, working tree dirty |

---

## 1. §1 — HTML content extraction

### 1.1 Root cause

Two separate bugs, both in the reader, neither in the policy.

1. **Class names were matched as substrings.** `BOILERPLATE_PATTERN` tested a whole
   `class`/`id` attribute against an alternation that contained `sidebar`. SURP is
   wrapped in `<div class="row pre-sidebar">` and CanSUR in
   `<section … class="col-sm-12 col-md-9 has-sidebar">`; both contain the letters
   `sidebar`, so both whole-page wrappers were treated as sidebars and deleted with
   everything inside them.
2. **An element's span ended at the first same-named closing tag.** A non-greedy
   `</div>`/`</article>` match stops at a nested close, so an unbalanced wrapper
   swallowed the content that followed it — the SURP `<article>` (1,442 characters,
   including the ASPET sentence and the Nov 1 – Jan 15 window) went with it.

Net effect before the fix, as recorded by P0.5 (D1): SURP 57,922 raw characters →
2,650 cleaned → **70 readable**; CanSUR 80,408 → 16,329 → **416**.

### 1.2 The repair

All of it is inside the reader, in
[artifacts/api-server/src/lib/research-source.ts:355-445](../artifacts/api-server/src/lib/research-source.ts#L355-L445):

* `BOILERPLATE_TOKEN_PATTERN` (:360) is anchored `^(?:…)$` and is applied to
  **tokens**, not to the attribute — `attributeTokens()` (:367) splits `class` and
  `id` on whitespace, so `sidebar` excludes a `sidebar` class and nothing else.
  `has-sidebar` and `pre-sidebar` are single tokens that are not `sidebar`.
* `findElementRange()` (:380) counts same-named opens and closes from the opening tag
  forward, ignoring self-closing ones, and returns the range that actually belongs to
  the element; `findPrimaryElementContent()` (:396) uses it for `<main>` and
  `<article>`.
* Selection order changed (:443): `readableContent = stripBoilerplateContainers(
  getPrimaryContent(stripBoilerplateTags(html)))`. Tag-level noise (scripts, styles,
  `nav`/`header`/`footer`/`aside`/`form`, comments) is removed first so it cannot
  confuse the selector; container stripping happens **after** `<main>`/`<article>`/
  `<body>` selection, so a sidebar-shaped wrapper around the document can no longer
  take the page's own content with it.
* Exclusion still excludes: `navigation`, `navbar`, `cookie`, `consent`, `breadcrumb`,
  `social-links`, `share-buttons`, `site-header`, `site-footer`, `sidebar`,
  `advertisement`, `cookie-banner` as whole tokens, plus the boilerplate tag list.

### 1.3 Before / after, measured

The "before" column is P0.5 §9 D1. The fixture column is `extractReadablePage()` over
the captured HTML; the live column is `document.contentLength` from the §4 run.

| Page | raw HTML | readable before | readable after (fixture replay) | readable after (live 2026-11-04) |
| --- | --- | --- | --- | --- |
| SURP | 57,947-byte fixture / 57,922 raw chars (P0.5) | 70 chars | **1,466 chars** (1,466 bytes) | **1,442 chars** (1,442 bytes) |
| CanSUR | 80,486-byte fixture / 80,408 raw chars (P0.5) | 416 chars | **7,084 chars** (7,092 bytes) | **7,071 chars** (7,079 bytes) |

The fixture and the live figures differ by 24 and 13 characters. The stored fixtures
redact personal mailboxes — `[personal-address-redacted]`, 27 characters, twice in
SURP's retained text and once in CanSUR's — so the live page, which renders the real
address instead, is a few characters shorter. The pages also re-render per request;
the three captures of these URLs (P0.5 `/tmp` bodies 57,923 and 80,421 bytes, P0.5.1
fixtures 57,947 and 80,486) are not byte-identical.

### 1.4 What the retained prose actually contains now

Read out of the retained text, not out of the raw HTML.

| Item the brief asked for | SURP | CanSUR |
| --- | --- | --- |
| description | "For nearly 40 years, the Department of Pharmacology has sponsored a Summer Undergraduate Research Program (SURP)…" | "Cancer-focused Summer Undergraduate Research (CanSUR) gives you the chance to work side-by-side…" |
| requirements | "Two reference letters need to be sent directly to Dr. …", "Transcripts must be mailed to: SURP Admissions … 10900 Euclid Avenue, Cleveland, OH 44106-4965" | "Your ranked list of top five preferred mentors from Case CCC's list", "Responses to three application essay questions" |
| eligibility | "dedicated to rising juniors and seniors who major in biomedical sciences, including but not limited to chemistry, biology, biochemistry, biomedical engineering, and others" | "Due to National Institutes of Health (NIH) guidelines, applicants must be: U.S. citizens, or Permanent residents of the United States" |
| dates | "The program begins May 24th, 2027 and ends July 31th, 2027" | "supports 32 undergraduates for a 10-week period from June through August" |
| deadline | "Application Deadline Jan. 15th, 2027", "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027" | "Applications for 2027 are open until January 15, 2027" |
| cost / funding | "sponsored by the American Society for Pharmacology and Experimental Therapeutics (ASPET)" — no fee, no stipend is stated, and nothing was invented | "Receive a $5,000 stipend for participating in the program", "housing and travel allowances are available for select appointees" |
| application instructions | "The application itself is electronic and automatically sent when the online form is submitted", "Apply Now!" | "View Application Instructions", "To complete your application, you need:" |

No email address of an individual survives into the retained text of either page
(`0` matches for `/[\w.+-]+@[\w.-]+/` in both), and the repo fixtures store those
positions redacted.

### 1.5 What did **not** become a claim, and why

Retained prose and admitted claims are different things. The live run produced exactly
three claims across both pages (§4.4). The reasons are in §9: the shipped extractor
can only emit five fact keys (D7), and its deadline rule cannot read these two pages'
wording (D8). Nothing was hand-entered into the database to close the gap, and no new
`FACT_KEYS` were created — the brief's "не создавай claims из текста, который
фактически отсутствует" works in both directions.

### 1.6 Regression tests and what was left alone

`[research-source.test.mjs](../artifacts/api-server/src/lib/research-source.test.mjs)`
now holds 22 tests; seven are new — whole-token exclusion (:209, covering `sidebar`,
`has-sidebar` and `pre-sidebar`), a real sidebar navigation ending at its own closing
tag (:230), text nested inside `main` and an `article` inside `main` (:242), a wrapper
`article` not cut short by a nested `article` (:261), the captured SURP page (:286) and
the captured CanSUR page (:314), and "SURP states no cost or funding, so the reader
keeps it absent" (:308). The two Case pages are fixtures at
`src/lib/test/fixtures/case-edu-surp.html` (57,947 bytes) and
`case-edu-cansur.html` (80,486 bytes).

Unchanged, and still proven by the tests that cover them: `fetchReadablePage`, pinned
address resolution, the byte and redirect caps and the machine-check interstitial
refusal (`rejects private, local, credential-bearing…`, `rejects an unsafe redirect
target…`, `enforces redirect-count and response-size limits`, `a machine-check
interstitial is refused…` all pass). No JS execution, no cookies, no header tricks;
the SSRF path was not touched.

---

## 2. §2 — publisher identity, and why the answer is BLOCKED

### 2.1 What each page declares, read from the served HTML

| Signal | SURP | CanSUR |
| --- | --- | --- |
| `<title>` | `Summer Undergraduate Research Program (SURP) \| Pharmacology \| School of Medicine \| Case Western Reserve University` | `Cancer-focused Summer Undergraduate Research (CanSUR) \| Case Comprehensive Cancer Center` |
| `og:site_name` (the only declared-publisher signal) | `Pharmacology \| School of Medicine \| Case Western Reserve University` | `Case Comprehensive Cancer Center \| School of Medicine \| Case Western Reserve University` |
| `article:publisher` | **absent** from the served markup | **absent** from the served markup |
| JSON-LD | **no `application/ld+json` block at all** (0 occurrences in either captured page) | same |
| `article:published_time` | `2026-10-26T16:35:55-04:00` → `2026-10-26T20:35:55Z` | `2026-11-02T13:44:35-05:00` → `2026-11-02T18:44:35Z` |
| `<link rel="canonical">` | the page's own URL (self-canonical, `selfCanonical: true`) | the page's own URL (`selfCanonical: true`) |
| `selfReferentialIdentity` | `false` — no organization node binds the host | `false` |
| `legalEntityDeclared` | `true` | `true` |
| publisher key the pipeline stored | `publisher:pharmacology school of medicine case western reserve university` | `publisher:case comprehensive cancer center school of medicine case western reserve university` |
| who actually runs the page | the department: contact mailbox `pharm@case.edu`, mailing address "Department of Pharmacology, Case Western Reserve University, 10900 Euclid Avenue"; the program is *sponsored* by ASPET, a separate society | the Center itself, which the page describes as an "NCI-designated consortium comprehensive cancer center, Case CCC brings together…" and names its partners in the same sentence: **University Hospitals Seidman Cancer Center** and **Cleveland Clinic Taussig Cancer Institute** |

### 2.2 SURP — can the department be bound to the approved publisher?

Evidentially yes, mechanically no, and the gap is the operator's to close.

*The case for a host-bound organizer alias*: the page is served from the one approved
host; its canonical URL is itself; its `og:site_name` breadcrumb *ends with* the exact
approved string `Case Western Reserve University`; the mailing address it prints is
"Department of Pharmacology, Case Western Reserve University"; the copyright block and
the Title IX / nondiscrimination footer are the university's. On the official record,
the Department of Pharmacology is an organ of CWRU's School of Medicine, not a separate
legal person, and ASPET — the sponsor — is named on the page as a different body.

*Why that is not a change I am allowed to make*: `evaluatePublisherTrust` compares
`normalizePublisherName(declaredPublisher)` to `normalizePublisherName(approvedOrganizer)`
for exact equality
([publisher-trust.ts:115](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L115)).
A breadcrumb is a site-wide unit label, in both directions: if "…| Case Western
Reserve University" were trusted, then "Institute of Made-Up Science | School of
Medicine | Case Western Reserve University" would be too. The new unit test
`a breadcrumb that ends with the approved organizer is still not the approved organizer`
asserts exactly that — the two live breadcrumbs, a fabricated subdivision and the
truncated `Case Western Reserve` are all refused, and only the exact string is
trusted. The decision recorded for SURP is therefore: **alias justification prepared,
not applied. BLOCKED pending an explicit operator approval of one named subdivision.**

### 2.3 CanSUR — subdivision or multi-institution body?

The page answers this itself: Case Comprehensive Cancer Center is an NCI-designated
**consortium** whose members, named on the same page, include University Hospitals
Seidman Cancer Center and Cleveland Clinic Taussig Cancer Institute. It is not a
CWRU-only subdivision, so folding its declared publisher into the approved CWRU string
would publish a tri-institutional center's page under one university's name. Per the
brief, a multi-institution center is **not** automatically CWRU, and no broad alias
rule ("contains Case Western Reserve University", "any `case.edu` page", "any center
page") was created. **BLOCKED**; the correct next step is either an operator record for
the Center in its own right or an explicit statement of the relationship — neither of
which is mine to invent.

### 2.4 The format limitation an alias would hit first

`APPROVED_PUBLISHER_DOMAINS` cannot carry two organizer records for one host today:
parsing dedupes by host
([publisher-trust.ts:64](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L64))
and lookup takes the first entry for the host (`:101`, `entries.find(...)`). Writing
`case.edu=Case Western Reserve University,case.edu=Department of Pharmacology` would
silently keep only the first. An alias therefore needs a **format and resolution
decision**, not just a new string — which is another reason §2 ends as BLOCKED rather
than as a one-line config edit.

### 2.5 What was not touched

`case.edu=Case Western Reserve University` remains the only Case record;
`students-residents.aamc.org=Association of American Medical Colleges` is unchanged;
no other domain was approved; no wildcard, suffix or subdomain rule was added;
`publisher-trust-v1`, `evaluateAuthority`, `publication-v2`, the reuse policy and the
SQL visibility predicates were not weakened anywhere — the two Case pages are held by
them precisely as shipped.

---

## 3. §3 — `PUT /profile`

### 3.1 Exact cause

The generated contracts disagree with each other. `UpsertProfileBody` types
`deadlinePreference` as `.nullish()` — a key that may be **absent** is legal
(`lib/api-zod/src/generated/api.ts:111`); `UpsertProfileResponse` requires the key to
be present and non-`undefined` (`:132`). The handler ran
`res.json(UpsertProfileResponse.parse(profile))` *after* the `INSERT … ON CONFLICT …
RETURNING`, so a request that omitted the optional field wrote the row and then threw:
Express answered 500 and the database kept the change. `openapi.yaml` mirrors the same
split — `ProfileInput.deadlinePreference` optional, `UserProfile.deadlinePreference`
required-and-nullable.

### 3.2 The fix

[artifacts/api-server/src/routes/opportunity-ai.ts:109-140](../artifacts/api-server/src/routes/opportunity-ai.ts#L109-L140):
the write and the response serialization now happen inside one `db.transaction()`.
`UpsertProfileResponse.parse(profile)` runs on the row that came back from
`.returning()` — the stored state, never the request echoed — and a write that returned
no row throws inside the transaction, so the rollback covers both the data and the
response. A 500 now means nothing was changed. `UpsertProfileBody.safeParse` still
answers 400 before any write, and `requireUserId` still answers 401 first.

**The generated contracts were deliberately not hand-edited** (`lib/api-zod`,
`lib/api-spec`, `lib/api-client-react` are untouched this phase; their mtimes predate
it). The response has always been the stored row, so the frontend contract is
compatible without a change note: `GET /profile` and `PUT /profile` return the same
shape, and the observable behaviour change is that a legal body now answers 200 with
`deadlinePreference: null` instead of 500. Regenerating the two schemas so the body
also declares the key explicitly is a follow-up for whoever owns the generator.

### 3.3 HTTP integration tests (real `app.listen`, real fetch, never a repository call)

`[profile-http.integration.test.mjs](../artifacts/api-server/src/routes/profile-http.integration.test.mjs)` — 6 tests, all pass:

| Test | Asserts |
| --- | --- |
| PR1 | a valid update answers 200 and the body validates against `UpsertProfileResponse` |
| PR2 | the updated values read back through `GET /profile`, and a second `PUT` overwrites them |
| PR3 | **the defect**: a legal body that omits `deadlinePreference` is stored and answered 200 with `deadlinePreference: null`, not 500 |
| PR4 | an invalid body is 400 and the profile row is unchanged |
| PR5 | no auth is 401 and nothing is stored |
| PR6 | a write the database rejects is a clean 500 that leaves no half-saved profile |

`W7` in `case-western-http.integration.test.mjs` — which P0.5 had to assert the shipped
500 as a defect — was rewritten to assert the repaired behaviour (200, key present,
`null`).

---

## 4. §4 — the CWRU discovery, repeated through the production path

### 4.1 robots first, then exactly two pages

`https://case.edu/robots.txt` was fetched before any page: HTTP 200, 12,548 bytes, two
`User-agent: *` groups, 47 `Disallow` lines, no `Crawl-delay`, and **no rule matching
either target path** — both fetches are permitted. The check is still manual: nothing
in `src/lib` reads robots.txt (P0.5 **D6**, unchanged).

One run of `scripts/live-source-check.mjs` against the guarded disposable database
(`opportunityai_test`, verified by `test-db-guard` before and after connecting), which
drives the real path: `claimNextJob` → `executeSourceJob` → `OfficialPageAdapter` →
`fetchReadablePage` → `persistSourcePage` → claims → `projectOpportunityFacts` →
`evaluateSourcePublication` → SQL visibility. Requests issued: **1 robots GET + 2 page
GETs, all to `case.edu`**. `fetched` = the two approved URLs; `refusedButQueued` = `[]`;
`queuedLinkCount` = 0. The SURP "Apply Now!" link to `med-ed.case.edu` and the CanSUR
"Launch Application Portal" link to `cwru.infoready4.com` were recorded as link
metadata and never requested — the external portal and every other university domain
were not visited. `jobError: null`, 2 discovered candidates, 2 persisted, 0 errors,
6 run events. The script deleted its own rows at the end and the residue gate confirms
it.

### 4.2 Where each page is stopped, in gate order

| Gate | SURP | CanSUR |
| --- | --- | --- |
| `publisherTrust` | `trusted: false`, state `ambiguous`, ruleId **`approved_publisher_organizer_mismatch`** | same ruleId |
| `pageKind` (persisted, full text) | `application_portal` | `application_portal` |
| `isPrimaryProgramPage` / `isOrganizerControlledSecondary` | false / false | false / false |
| `detectCurrentCycle` | `current` | **`undated`** ("rolling or undated") |
| `authority` | `unknown`, `insufficient_signals` | `unknown`, `insufficient_signals` |
| `evaluateSourcePublication` | `publisher_not_trusted` → `visibility: run_private` | same |
| visible to an unrelated reader | `false` | `false` |

Both pages fail at the *first* gate, the organizer binding, exactly as in P0.5 — the
extraction fix changed what they say, not who they say they are. `detectCurrentCycle`
and `detectPageKind` are read downstream, so their new verdicts (§9 D9, D10) change
nothing about the outcome but are recorded because the fix exposed them.

### 4.3 What is actually saved

Two opportunities exist in the database as the row the pipeline writes, and **zero are
public**.

| | SURP | CanSUR |
| --- | --- | --- |
| `opportunityId` | `ba4cbc87-9f4f-4703-afdc-b308701d822d` | `3290312f-294c-4f96-9057-535ca7c304e8` |
| `sourceId` | `b437d235-984d-413e-b85d-7b879fda2d3a` | `fc359eb6-a4bf-45b1-927b-549daf61363f` |
| `documentId` | `4e3ff77a-1806-4224-ac33-80a229ae41c7` | `9fdfa700-3102-4a8b-8e8f-068a11303d0a` |
| canonical URL | the page's own URL | the page's own URL |
| `contentLength` | 1,442 bytes | 7,079 bytes |
| `publisherName` | `Pharmacology \| School of Medicine \| Case Western Reserve University` | `Case Comprehensive Cancer Center \| School of Medicine \| Case Western Reserve University` |
| `publishedAt` | `2026-10-26T20:35:55Z` (declared by the page) | `2026-11-02T18:44:35Z` (declared by the page) |
| `cycleState` / `pageKind` | `current` / `application_portal` | `undated` / `application_portal` |
| `visibility` / `authority` / `reusePolicy` | `run_private` / `unknown` (`insufficient_signals`) / `quote_only` | same |
| `organizerName` on the card | `case.edu` (defect **D4**) | `case.edu` (D4) |
| claims | 1 | 2 |
| source events | `discovered`, `retrieved`, `role_assigned`, `independence_updated` (copy cluster `cc_fad0af8f30c2289a1337ac65`) | same four |
| `visibility_changed` event | none — no publication was ever granted, so there is nothing to revoke | none |

These rows lived on the disposable test database and were deleted by the check's own
cleanup; the residue gate afterwards reported no fixture residue across 21 tables. No
production database holds either record.

### 4.4 Every claim the live run admitted, with its provenance

| factKey | page | value | quote / locator | status |
| --- | --- | --- | --- | --- |
| `description` | SURP | "For nearly 40 years, the Department of Pharmacology has sponsored a Summer Undergraduate Research Program (SURP) designed to introduce college students to basic laboratory research." | paragraph 0, chars 0–181, `text_span`, confidence 0.700, `deterministic-extract-1`, `collapse-whitespace-v1` | stated |
| `description` | CanSUR | "Launch Your Future in Cancer Research / Applications for 2027 are open until January 15, 2027." | first sentence, `text_span` | stated |
| `cost.amount_total` | CanSUR | `{"amount":"5000.00","currency":"USD"}` from "5,000" | "What You Gain from CanSUR / Get Paid to Do Meaningful Research / Receive a $5,000 stipend for participating in the program.", chars 850–969, paragraph 5 | stated |

The third is defect **D2** arriving with real prose behind it: a stipend the program
*pays* is stored as a cost the applicant *pays*. The key is what it is; distinguishing
stipend from fee needs a new `FACT_KEY`, and §8 forbids inventing one, so it is
recorded and left alone.

**Errors and unknown fields.** Deadline: both pages state one in prose and both were
confirmed by the official page (so the brief's "deadline must be confirmed by the
official page" is satisfied as a *fact*), but **no `deadline` claim exists** and the
card's deadline stays unknown — see D8 for the exact reason. Program dates were not
used as a deadline. Eligibility, requirements, location, `organizer.name`,
`organizer.website`, `official.url`, `application.url`, `cost.is_free`,
`cost.currency`: **all unknown on both cards**, and the SURP citizenship question stays
unknown because the page never says anything about it. CanSUR's U.S.-citizen /
permanent-resident restriction is present in the retained excerpt the evidence read
model serves under `quote_only`, but it is not a structured field, because the shipped
extractor has no eligibility rule at all (D7). No value was inferred from silence and
nothing was written by hand.

### 4.5 The full path over HTTP

`case-western-http.integration.test.mjs` drives the shipped Express app over a real
socket for the whole surface the brief listed — W1 catalog list, W2 detail + evidence
array, W3 search (held prose is neither readable nor searchable), W4 status/type
filters, W5 save/unsave, W6 held pages reach no other reader, W7 matching with a full
profile, W8 health + unauthenticated refusal, W9 dedupe on re-read. 9/9 pass. C10
replays the two captured live pages through the real worker path against the database
and asserts that what reaches storage is the corrected prose (byte-exact
`contentLength`, breadcrumb publishers, declared dates, `description` claim present,
zero eligibility claims, deadline and cost still null, `organizerName` still the host,
still `run_private`, still invisible).

---

## 5. §5 — JASA, unchanged

`enabled: false`, `rateLimit: { requestsPerMinute: 0 }`, `termsStatus: "restricted"`
([jasa.ts:23-27](../artifacts/api-server/src/lib/sources/jasa.ts#L23-L27));
`.env.example` still `JASA_INGESTION_APPROVED=false`; `docs/JASA_PARTNERSHIP_REQUEST.md`
untouched; the source, its tests and the roadmap entries remain in the architecture.
No JASA request was made, no ingestion was enabled, no scraping was added.

---

## 6. §6 — checks

### 6.1 Commands and results

| What | Command | Result |
| --- | --- | --- |
| Unit | `node --test --test-reporter=tap $(find src -name '*.test.mjs' ! -name '*.integration.test.mjs')` | `# tests 191 # pass 191 # fail 0 # skipped 0` |
| PostgreSQL + HTTP integration | `REQUIRE_DB_TESTS=1 ALLOW_TEST_DB_RESET=1 TEST_EXPECTED_DB_NAME=opportunityai_test node --test --test-reporter=tap --test-concurrency=1 $(find src -name '*.integration.test.mjs')` | `# tests 104 # pass 104 # fail 0 # skipped 0` |
| Live discovery | `node scripts/live-source-check.mjs <SURP> <CanSUR>` | 2 pages persisted, both held; rows cleaned by the script |
| Residue guard | `node scripts/db-residue-check.mjs verify` | `no fixture residue in opportunityai_test` (21 tables compared) |
| Typechecks | `tsc -p tsconfig.json --noEmit` (root `tsc --build`, api-server, frontend) | clean |
| Builds | `node ./build.mjs` (esbuild), `PORT=8080 BASE_PATH=/ vite build` | clean |

Integration files and their declared test counts (sum 104): aamc-activation 7,
case-western-activation 10, fact-projection 12, isolation 6, provenance 12,
research-engine/queue 10, trust-revocation 14, visibility 10, case-western-http 9,
profile-http 6, visibility-http 8.

### 6.2 Privacy, authority and revocation regressions

Inside the 104: trust-revocation T1–T14 (a withdrawn approval removes visibility at the
SQL layer and writes an audited `visibility_changed` event), visibility H1–H10,
provenance 12, isolation 6, fact-projection 12, and `publisher-trust` 14 unit tests
including the new breadcrumb test. Zero failures, zero skips.

### 6.3 NOT RUN

* No deployment, no commit, no push, no hosted CI run (§8) — `.github/workflows/ci.yml`
  was edited locally and never executed by a runner.
* No real Replit Secret change: the approval proven here exists only in local config
  and `.env.example`; production `APPROVED_PUBLISHER_DOMAINS` is untouched (**R3**).
* No migration was created or applied; the disposable database is on the existing
  0001–0007 set and no permanent database was written to.
* No browser session: `vite build` proves the frontend compiles; nobody clicked the
  profile form or the catalog UI.
* No Tavily or search-engine discovery, no AAMC live re-run, no JASA network call, no
  load or concurrency test, no OpenAPI generator re-run (its input did not change).

### 6.4 BLOCKED

§2, for both pages. SURP needs an operator decision on a host-bound organizer alias for
the Department of Pharmacology; CanSUR needs either its own record or proof that a
consortium center may be represented by one member. Until then both stay `private`,
which is what the shipped policy already does.

---

## 7. §7 — completion criteria

| Criterion | Verdict |
| --- | --- |
| Classes matched as tokens; `sidebar` ≠ `has-sidebar`/`pre-sidebar` | **met** — §1.2, tests at :209/:230 |
| `main`/`article`/primary containers survive; nav, ads and a real sidebar still excluded | **met** — §1.3, both fixtures, :242/:261 |
| SSRF, machine checks, no JS, no cookies | **met, untouched** — §1.6 |
| Page content now carries description, requirements, eligibility, dates, deadline, cost/funding, instructions | **met as page content** (§1.4); **not met as claims** for eligibility/requirements/deadline — recorded as D7/D8, not patched by invention |
| No claims from absent text | **met** — 3 claims, each with quote + locator; unknowns left unknown |
| Publisher identity evidence for both pages | **met** — §2.1 |
| Only `case.edu=Case Western Reserve University` approved; no broad alias; multi-institution center ≠ CWRU | **met** — §2.5 |
| SURP / CanSUR publication decision | **BLOCKED**, both private (§2.2–2.4, §6.4) — the brief's own fallback |
| Publisher trust and authority never disabled for publication | **met** — no gate was touched; nothing published |
| Legal `PUT /profile` answers successfully, response matches schema, no silent write behind a 500 | **met** — §3, PR1–PR6 |
| Frontend contract compatible or documented | **met** — unchanged; §3.2 documents the observable behaviour |
| Real HTTP tests, not a repository call | **met** — PR1–PR6, W1–W9 over a listening socket |
| Robots re-checked before fetch; only the two permitted pages; no external portals | **met** — §4.1 |
| Real production code path; deadline from the official page; dates ≠ deadline; organizer vs sponsor distinguished; CanSUR citizenship stated; unknowns unknown; provenance kept | **met as far as the shipped extractor reaches** — §4.2–4.4; sponsor (ASPET) and organizer are distinguished in evidence, and the card still shows only one role, which is D4 |
| Two public opportunities | **not produced, deliberately** — neither page passed honest publication requirements, so both stayed private |
| JASA untouched | **met** — §5 |
| All gates run with real counts | **met** — §6 |
| No new `FACT_KEYS`, migration, deploy/commit/push, container change, Phase 3 | **met** — §8 |

---

## 8. §8 — prohibitions, confirmed

No new `FACT_KEYS` (still 20, `claims.ts:75-96`); no `requirements.*` additions;
authority, privacy, publication and reuse rules unchanged and not relaxed; no domain
approved beyond `case.edu` and `students-residents.aamc.org`; the AAMC approval
untouched; JASA off; no migration written, none applied to any permanent database; no
deployment, no commit, no push (`HEAD` = `d31edcb`, tree dirty); the PostgreSQL
containers untouched — only the existing disposable `opportunityai-pg-test` on
127.0.0.1:55432 was used, with its credential read from `/tmp/oa_pg_test_password`
without printing or modifying it, and FreeLLMAPI untouched; no Phase 3 work. Secrets are
not reproduced in this report. Stopping here and awaiting the next permission.

---

## 9. Defects and residual risks

> **Status as of 2026-11-05, read with `docs/P0_5_2_FIRST_PUBLIC_OPPORTUNITY_REPORT.md`.** This
> section is the P0.5.1 record and is kept unedited. Closed since: **D7** (the extractor now emits
> `eligibility.education/fields`, and `requirements.*` facts from real pages — no `FACT_KEYS`
> addition was needed), **D8** (abbreviation-aware sentence splitting, `open until` /
> `accepted … until`, date roles, and range-end deadlines), **D9** (a program page that names its
> own apply button stays `program_page`) and **D10** (rolling-admission detection now requires an
> application context, so "ongoing cancer studies" no longer undates CanSUR), plus **D2** as a veto:
> a funding word in the sentence blocks the cost claim instead of being demoted to `ambiguous`.
> Open: **D4** (contract proposal written up in P0.5.2 §7), **D5** (worse than recorded — the
> catalog has no deadline or eligibility filter at all, P0.5.2 §10), **D6**, **D11**. **R1** is
> half-closed: an operator alias now answers the publisher question for one exact declared publisher
> on `case.edu`, and SURP moved to the gate after it — host-bound ownership (P0.5.2 §9.3). **R4**
> stands unchanged: still zero public Case Western opportunities, and the reason is now a single
> named missing signal rather than an unreadable page.

### 9.1 Fixed this phase

| ID | Defect | Where | Evidence |
| --- | --- | --- | --- |
| D1 | boilerplate substring matching + unbalanced element spans destroyed reader-visible prose | `research-source.ts:355-445` | §1.3 figures; 7 new tests; C10 |
| D3 | `PUT /profile` answered 500 after the row was written | `opportunity-ai.ts:109-140` | PR1–PR6; W7 |

### 9.2 New in this phase — recorded, not loosened

| ID | Finding | Where | Why it matters | Suggested level |
| --- | --- | --- | --- | --- |
| D7 | The deterministic extractor emits only five fact keys (`deadline`, `cost.amount_total`, `cost.is_free`, `application.url`, `description`); the other 15 keys in `FACT_KEYS` — every `eligibility.*`, `location.*`, `organizer.*`, `official.url`, `cost.currency`/`per_year`/`per_month` — appear in `FACT_KEYS` and in the normalization table but **no rule ever produces them** | `claims.ts:75-129`, emission sites at :545–:650 | eligibility, requirements and organizer facts are structurally unreachable from any official page, so a repaired reader still cannot fill the fields §1 of the brief asked about. Fixing it means new extraction rules, and `requirements.*` values would need the existing dynamic key — no `FACT_KEYS` addition was made here because §8 forbids it | P1, needs a contract decision |
| D8 | `DEADLINE_PATTERN` cannot read either Case deadline. SURP: `splitSentences` breaks at the abbreviation period in `Jan.`, so "Application Deadline Jan." and "15th, 2027" land in different sentences. CanSUR: "Applications for 2027 are **open until** January 15, 2027" and "Applications will be **accepted** Nov. 1st…" use no keyword in the pattern's vocabulary (`deadline`, `closing date`, `submissions? close`, `applications? close/closes/due`, `apply by`) | `claims.ts:515-518` + `splitSentences` | the one field users filter on stays unknown even when the page states it twice; program dates could be claimed while the deadline is not | P1: abbreviations in sentence splitting, plus `open until` / `accepted … until` phrasings |
| D9 | `detectPageKind` now labels **both** program pages `application_portal`, because the corrected prose contains "application portal" / "Apply Now!" anywhere in the (now much larger) text; `ORGANIZER_PRIMARY_PAGE_KINDS` is `[null, "program_page"]`, so a program page can no longer qualify as primary | `authority.ts` `detectPageKind`, `publication.ts:ORGANIZER_PRIMARY_PAGE_KINDS` | once extraction works, page-kind detection becomes the next thing that mis-classifies a real program page; it did not change today's outcome (both pages were already refused at trust) but it will bite on the next publisher | P1: rank portal detection against the dominant call-to-action, not any occurrence |
| D10 | `detectCurrentCycle` marks CanSUR `undated` because the rolling branch matches "Contributing to **ongoing** cancer studies" in the now-retained prose | `authority.ts` rolling regex | an explicitly dated 2027 cycle is read as "rolling or undated", which would hold a trusted page even after §2 is resolved | P1: require the rolling phrase near an applications/window context |
| D11 | Live bodies are not stable: three captures of these two URLs differ by tens of bytes, so byte-exact assertions belong on fixtures and only ranges on live runs | §1.3 | any test that pins exact live text will flake; C10 therefore asserts the fixture bytes and the live run is reported separately | P2: keep it as documented practice |

### 9.3 Carried forward

* **D2** — stipend claimed as `cost.amount_total`; now reachable from real prose (§4.4), so it is more visible, not more correct. Needs a `FACT_KEYS` decision.
* **D4** — `organizerName = page.domain`, so both cards say `organizerName: "case.edu"`; the brief's organizer / sponsor / host distinction exists in the evidence but has nowhere to live on the card (§4.3).
* **D5** — `status=unverified` filters availability, not eligibility; the catalog has no "eligibility unknown" control, which matters more now that D7 keeps eligibility unknown by construction.
* **D6** — no robots.txt support in code; every live run depends on the manual check that happened at §4.1.
* **R1** — a university-level approval publishes only pages that name the university itself; department and center pages stay private. §2.2/2.3 are the case study.
* **R2** — publication needs a page-declared `publishedAt`; both Case pages satisfy it, so this is no longer the binding constraint here — organizer binding is.
* **R3** — everything here is local plus two live GETs; the production secret was never applied.
* **R4** — the repair changes nothing about what is public today. Zero public opportunities from Case Western; the first one still requires the §2 operator decision, so P0.5's headline outcome is unchanged and the honest statement of this phase is "the pipeline can now read the pages; the identity question is the operator's".
