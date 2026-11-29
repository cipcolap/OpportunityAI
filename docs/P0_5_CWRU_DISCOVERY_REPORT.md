# MVP P0.5 — Case Western Activation & First Real Opportunities

Scope: the nine items of the P0.5 brief — approve `case.edu` through the existing
publisher-trust configuration (§1), check the two named Case Western programs
against what their official pages actually say (§2), respect robots.txt and the
SSRF-safe adapter before and during one bounded live fetch (§3), let the full
production chain decide publication rather than bending a gate (§4), verify the
result through the shipped HTTP read model (§5), keep JASA blocked and produce
the partnership request draft (§6), score the completion criteria honestly (§7),
run the whole verification pass (§8) and stop without deployment, commit or push
(§9).

Nothing was rewritten. Every change lands in modules the previous phases already
used: `APPROVED_PUBLISHER_DOMAINS` (`publisher-trust-v1`), the SSRF-safe Official
Page adapter, `extractPagePublicationSignals`, `persistSourcePage`,
`evaluateAuthority`, `detectCurrentCycle`, `extractDeterministicClaims`,
`projectOpportunityFacts`, `evaluateSourcePublication` (`publication-v2`) and the
SQL visibility predicates. **No new `FACT_KEYS`, no migration, no schema change, no
weakening of authority, publication, privacy or reuse policy, no change to real
Replit Secrets or the production environment, no deployment, no commit, no push,
no Phase 3 work.**

Status: **§1–§6 complete and locally verified. Zero real public opportunities were
created from the live Case Western pages, because three shipped gates each failed
them for a documented reason (§4.3) — the checks were not loosened to make one
pass. §7 scores every completion criterion. §8 lists the runs, and what was not
run. Six shipped defects and two policy consequences are recorded, not fixed
(§9).**

| Gate | Result |
| --- | --- |
| Unit (`*.test.mjs`, no database) | `# tests 183 # pass 183 # fail 0 # skipped 0` (23 files) |
| PostgreSQL + HTTP integration (disposable DB `opportunityai_test`) | `# tests 97 # pass 97 # fail 0 # skipped 0` (10 files) |
| New in this phase | C1–C9 (`case-western-activation.integration.test.mjs`), W1–W9 (`case-western-http.integration.test.mjs`), 3 new `publisher-trust` unit tests |
| Real live fetch | 1 `robots.txt` GET + 2 page GETs through the production adapter (+ 2 repeat GETs of the same two URLs for raw-HTML inspection) — 5 requests, all to `case.edu` (§3) |
| Fixture-residue gate (`scripts/db-residue-check.mjs`, 21 tables) | `no fixture residue in opportunityai_test` |
| api-server `tsc -p tsconfig.json --noEmit` | clean |
| api-server `node ./build.mjs` | clean |
| frontend `tsc -p tsconfig.json --noEmit` | clean |
| frontend `vite build` | clean (`✓ built in 1.34s`), needs `PORT` and `BASE_PATH` — the shipped `vite.config.ts` throws without them |
| Privacy / authority / revocation regressions | visibility H1–H8, trust-revocation T1–T14, provenance and isolation suites all inside the 97 |
| CI counters | `.github/workflows/ci.yml`: `MIN_UNIT_TESTS` 180 → 183, `MIN_DB_TESTS` 79 → 97 |

---

## 1. §1 — `case.edu` approved through the production trust path

### 1.1 The exact allowlist after this phase

```
APPROVED_PUBLISHER_DOMAINS=students-residents.aamc.org=Association of American Medical Colleges,case.edu=Case Western Reserve University
```

* Exact-host records only. No wildcard, no `*.case.edu`, no suffix match:
  `med-ed.case.edu`, `bioinformatics.case.edu`, `case.edu.www.evil.net` and friends
  have no record and stay untrusted (C4, unit tests in `publisher-trust.test.mjs`).
* The record is `host=Organizer`, so the approval is bound to one named organizer —
  "Case Western Reserve University" — exactly as the AAMC record is (§1 of the brief:
  *organizer binding обязательен*).
* No other university, affiliated institution, sponsor or third-party organisation
  is approved. ASPET, named as the program's sponsor on the live SURP page, is
  refused by the same binding (C9); the Case Comprehensive Cancer Center is grouped
  as its own publisher and never folded into the university's (C3).
* Only the existing local configuration mechanism changed: `.env.example` line 62
  plus its comment block. There is no `.env` in this working tree, no Replit Secret
  was read or written, and no production environment was touched.

### 1.2 The documented `www.` behaviour

`normalizeHostname` (existing parser, unchanged) lowercases, trims, drops one
trailing dot and strips exactly one leading `www.`. Therefore `www.case.edu` and
`WWW.CASE.EDU` resolve to the same record as `case.edu` — that aliasing is the
whole exception, and it stops there: `www.med-ed.case.edu`, `wwww.case.edu`,
`www2.case.edu` and `case.edu.www.evil.net` do not.

Proved twice, as the brief required:

* unit: `www.case.edu is the same record as case.edu, and that aliasing stops there`
  (`src/lib/provenance/publisher-trust.test.mjs:266`);
* production path: **C5** runs `executeSourceJob` against a `https://www.case.edu/...`
  page and asserts both that the record answers and that no other spelling does.

### 1.3 Approval proven through the production code path, not a unit function

**C1** drives `executeSourceJob` end to end: candidate → `OfficialPageAdapter` →
`extractPagePublicationSignals` → `persistSourcePage` → `evaluateAuthority` →
claims → `projectOpportunityFacts` → `evaluateSourcePublication` →
`source_events`/`agent_events` → read model. The approved page publishes, the
`visibility_changed` event records `official_source_published`, the card carries a
real deadline and cost with their quotes, and an unrelated reader reads it through
the HTTP layer (**W1**, **W2**).

**C6** proves the other half of the brief — page metadata cannot confirm publisher
ownership by itself. `hasPageLevelOwnership` needs a host-bound signal
(`publisherMetadata` requires the declared publisher to be *bound to the approved
host*, and `organizerDomainAllowlist` requires the organizer to match); a page whose
`og:site_name` merely *says* "Case Western Reserve University" without host binding
stays `unknown` authority, and `selfDeclaredPublisherIdentity` alone is never
ownership.

Existing authority and publication-v2 requirements were not relaxed: the same
`evaluateSourcePublication` that grants C1 is the one that holds the live pages down
in §4.3, in the same order, with the same ruleIds.

---

## 2. §2 — the two named programs, checked against the real pages

The brief's figures were treated as control references, not values. Every value
below was read out of the HTML that the adapter actually received
(`/tmp/page_ebbf7a447cdfe6e15e7816e4ec20bc26.html`, 57,923 bytes on disk;
`/tmp/page_a6b6aff9735f3afec35ffc673e6ce875.html`, 80,421 bytes on disk).

### 2.1 SURP — Department of Pharmacology

`https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program`

| Item | Official page says (server-rendered) | In the pipeline today |
| --- | --- | --- |
| Organizer | the page's own `<h1>`/title bind it to Pharmacology, School of Medicine, Case Western Reserve University | not recorded — see §2.3 |
| Sponsor | "This 10-week program is sponsored by the American Society for Pharmacology and Experimental Therapeutics (ASPET)" | **no claim**: there is no `FACT_KEY` for a sponsor, and none was invented |
| Length | "This 10-week program" | no claim (retained prose lost it) |
| Audience | "dedicated to rising juniors and seniors who major in biomedical sciences" | no claim (lost) |
| Application window | "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027" | no claim (lost; the shipped `DEADLINE_PATTERN` needs "applications close/due" adjacency and only sees 70 characters) |
| Program dates | "The program begins May 24th, 2027 and ends July 31th, 2027" | no claim (lost) |
| Materials | "Two reference letters need to be sent directly to Dr. [named faculty member at a `case.edu` address, on the page]" | no claim (lost; a named individual's mailbox is not a field the catalog stores, and no `FACT_KEY` for it was invented) |
| Citizenship | the page does **not** state a citizenship rule | correctly **unknown** — nothing was inferred (§2.3) |
| Cost | the page states no fee | correctly **unknown** |

### 2.2 CanSUR — Case Comprehensive Cancer Center

`https://case.edu/cancer/training-education/cansur`

| Item | Official page says (server-rendered) | In the pipeline today |
| --- | --- | --- |
| Organizer | Case Comprehensive Cancer Center (a multi-partner center), hosted by Case Western Reserve University | **not the approved organizer** — C3 and §4.3: `publisher:case comprehensive cancer center school of medicine case western reserve university` is its own publisher key |
| Length | "supports 32 undergraduates for a 10-week period from June through August" | **stated** as the `description` claim, quote and locator intact |
| Stipend | "Students receive a $5,000 stipend for the program, and housing and travel allowances are available for select appointees." | claimed as `cost.amount_total` = 5000 USD, `claimStatus ambiguous` — demoted because the cycle is not established; and the key itself is a shipped defect (§9 D2: a stipend the organizer pays out is read as a cost the applicant pays) |
| Deadline | "Applications for 2027 are open until January 15, 2027" | no claim (outside the 416 characters retained) |
| Citizenship | "Due to National Institutes of Health (NIH) guidelines, applicants must be: U.S. citizens, or Permanent residents of the United States" | no claim (lost) — and it is *not* the same as inferring international eligibility from silence, which the brief forbids and the chain does not do |
| Materials | transcript, two references, five preferred mentors, three essay questions | no claims (lost) |
| Housing/travel | "available for select appointees" | no claim; `isFree` stays `null` (C1 asserts exactly that: no sentence said the program is free) |

### 2.3 What was deliberately not done

* Organizer, sponsor and hosting institution are three different roles. The chain
  records one of the three today, and records it badly:
  `organizerName = page.domain` in `persist.ts`, so both live pages show
  `organizerName: "case.edu"` (`readerViews` in the evidence file). Recorded as
  defect **D4**; no separate sponsor/host field was added, and no new `FACT_KEYS`
  were introduced.
* No citizenship was derived from absence. Both cards keep every eligibility row at
  `status: "unknown"` (W2, W7).
* ASPET was never recorded as an organizer, and the Center was never treated as
  identical to the university (C3, C9).
* `publishedAt` came from the pages themselves — SURP `2026-10-26T20:35:55Z` and
  CanSUR `2026-11-02T18:44:35Z`, read from their own `article:published_time`
  (`2026-10-26T16:35:55-04:00` / `2026-11-02T13:44:35-05:00`). It was never replaced
  by the retrieval time (`2026-11-04T15:01:52Z`) nor by an application deadline, and
  **C8** proves the negative case: a page that declares no date is held with
  `authorityReason: publication_not_recorded` instead of being given a date to pass
  the policy.

---

## 3. §3 — robots, rate limits and what was actually loaded

### 3.1 robots.txt, checked before any page was fetched

`GET https://case.edu/robots.txt` → **200**, 12,548 bytes.

* Two `User-agent: *` blocks and no `Disallow: /`: the file speaks to a general bot,
  and there is no user-agent-specific rule the bot could be hidden behind or dodge.
* **No `Crawl-delay`**, no `Request-rate`, no `Disallow: /` for either path.
* Both target paths are permitted. The `Disallow` set is
  `/*-excl*`, `/*private*`, `/cgi-bin/*`, `/*AuroraCGI*`, `/*cgi/out*`, `/test/`,
  `/stage`, `/stage/*`, `/rothleadership/`, `/biographies/`, `/core/`, `/profiles/`,
  `/personalprofiles/`, `/siteinformation/`, `/admission/campus-life/our-campus/`,
  `/media/`, `/files/`, `/socialwork/display` and others — none of them prefixes
  `/medicine/pharmacology/education-training/summer-undergraduate-research-program`
  or `/cancer/training-education/cansur`.
* Corroboration rather than convenience: robots.txt *publishes* sitemaps for both
  sections — `https://case.edu/medicine/pharmacology/sitemap.xml` and
  `https://case.edu/cancer/sitemap.xml` — so these pages are meant to be read.
* 24 `Allow:` lines exist; none of them conflicts with the two paths.

Because robots permitted both URLs, the live check ran. Had either path been
disallowed, the phase item would have been recorded **NOT RUN** with the robots line
as the reason; no workaround was contemplated.

### 3.2 Request accounting

| # | Target | Via | Purpose |
| --- | --- | --- | --- |
| 1 | `case.edu/robots.txt` | single manual GET | permission check before fetching |
| 2 | SURP URL | production adapter inside `executeSourceJob` (GET 1) | the real pipeline run, with the adapter's own UA |
| 3 | CanSUR URL | production adapter inside the same run (GET 1) | the real pipeline run, with the adapter's own UA |
| 4 | SURP URL | manual GET with the same UA string | raw HTML saved for the §2 fact comparison |
| 5 | CanSUR URL | manual GET with the same UA string | raw HTML saved for the §2 fact comparison |

Two pages, as the brief capped it; five requests to one host in total, no queue, no
retry storm, no rate limit approached (the adapter is single-request, robots states
no delay, and the run had no other work). The two extra GETs were of the same two
already-permitted URLs, not of new pages.

### 3.3 Adapter properties used

`src/lib/research-source.ts` — unchanged.

* DNS-pinned HTTPS (`requestPinnedPage`, line 355+): addresses are validated as
  public before the socket opens, and a hostname that is not the one being fetched
  is refused — the SSRF guard the earlier phases built.
* `user-agent: "OpportunityAI research bot; source retrieval only"` (line 261) —
  sent as-is; no masking, no rotation.
* No cookies (no jar, no `cookie` header), no JavaScript execution, no CAPTCHA or
  machine-check interaction, no authentication, no proxy, no retry on a non-2xx.
* Response-size cap and timeout enforced before the body is read.
* `maxDepth`/link queue left at zero: `queuedLinkCount = 0` in the live run, so no
  page on another domain was loaded. `med-ed.case.edu` (the application portal) and
  `cwru.infoready4.com` (the library's application system) appear only as URLs the
  *official page* claims — never fetched, never approved. **W6** proves both:
  a fixture page served from `med-ed.case.edu` with the university's own
  `og:site_name` still gets `run_private`, is absent from a reader's list and
  answers 404 on the detail route.

---

## 4. §4 — real creation through the full production chain

### 4.1 What the live run wrote

Run: `status: "running"`, `jobError: null`, one job, two candidates, both
`candidateStatus: "persisted"`, `database: "opportunityai_test"` (disposable, under
the hardened guard). Approved hosts in force during the run:
`["students-residents.aamc.org", "case.edu"]`.

| SURP | CanSUR |
| --- | --- |
| opportunity `c67d5fd1-85d4-4c8a-ac49-f722c945f733` | opportunity `08d242c0-1fe6-4038-8a18-538170042e2d` |
| source `5c8bdb52-ee29-4190-a66c-0b01dc52adcf` | source `ba0ca99e-e28c-45ed-9a36-7497a539c013` |
| document `f11895e2-6f22-49a8-8fdf-1c95b07392b4` | document `2f4687b5-7586-4b12-ac72-17927fe4e6f7` |
| `contentLength 70`, `publishedAt 2026-10-26T20:35:55Z`, `cycleState unknown` | `contentLength 416`, `publishedAt 2026-11-02T18:44:35Z`, `cycleState unknown` |
| 1 claim: `description` **stated** | 2 claims: `description` **stated**, `cost.amount_total` **ambiguous** |
| `visibility run_private`, `authority unknown`, `authorityReason insufficient_signals`, `reusePolicy quote_only`, `sourceRole discovery` | same |
| 4 `source_events`: `discovered`, `retrieved`, `role_assigned`, `independence_updated` | same |

One opportunity per real program — never a catalog, never "the university".
`refusedButQueued: []` and `queuedLinkCount: 0`: nothing else entered the run.
Both rows were deleted again by the fixture cleanup; the residue gate reports
`no fixture residue in opportunityai_test`.

### 4.2 Duplicates

Re-fetching the same approved page does not create a second card, proved twice
against a real PostgreSQL:

* **C7**: two runs by two different users, same URL → identical
  `opportunity.id`, one `source_documents` row.
* **W9**: the same, read back through HTTP — the reader sees exactly one card, and
  three counts stay at `[1, 1, 1]` over `opportunity_sources.url`,
  `source_documents.canonical_url` and `opportunities.official_url`.

### 4.3 Why neither live program published, in the order the gates failed

Re-running the shipped `evaluateSourcePublication` over the persisted live rows
(the `shadowPolicyRuns` block of the evidence file) returns, for both pages:

1. `publisherTrust`: `trusted false`, `state ambiguous`,
   ruleId **`approved_publisher_organizer_mismatch`** — SURP declares
   `og:site_name` "Pharmacology | School of Medicine | Case Western Reserve
   University" and CanSUR declares "Case Comprehensive Cancer Center | School of
   Medicine | Case Western Reserve University"; neither is the organizer the
   operator approved. The host record names one organizer; it does not vouch for
   every unit on the host.
2. `ownership`: all five signals `false` (`organizerDomainAllowlist`,
   `publisherMetadata`, `footerLegalEntity`, `bylineAffiliation`,
   `crossLinkFromPrimary`) — because the trust step never resolved, the domain
   cannot count as organizer-controlled.
3. `cycle`: `state unknown`, "No current or upcoming program year was found" — the
   70 and 416 retained characters contain no year token, although the raw HTML
   does ("…2027…").
4. `authority`: tier `unknown`, ruleId **`insufficient_signals`**.
5. `publication`: `visibility run_private`, ruleId **`publisher_not_trusted`**,
   `granted false` — the first objection `publication-v2` reaches.
6. Consequence for facts: with the cycle unestablished, the current-cycle
   `$5,000` amount is demoted to `ambiguous` and never projected onto the card.

Both pages therefore stayed `run_private`, exactly as the brief instructs for
CanSUR ("оставь эту программу private") and as the shipped policy dictates for
SURP. **No gate was weakened to let either through, and no API response was
fabricated to make a test pass** — W6 asserts the held state through HTTP instead.

The honest note for the operator: the declared-organizer-equals-approved-organizer
rule is a very narrow door. A university-level approval can only ever publish a page
that names the university itself and is host-bound to it; department and center pages
stay private until an operator approves those exact declared publishers, or until the
organizer comparison learns hierarchy. A third shape exists and is looser still: a
host-only record (`APPROVED_PUBLISHER_DOMAINS=case.edu`, no `=Organizer`), which is
exactly what the `host`-form entry means — it would trust whatever publisher any page
on the host declares, the Cancer Center included, and so it trades away the organizer
binding §1 of the brief makes mandatory. That is why it was not used here. Both the
hierarchy design and any host-only record are decisions for a separate permission,
not this phase.

---

## 5. §5 — the read model, through the shipped HTTP endpoints

`src/routes/case-western-http.integration.test.mjs` — 9 tests, all run against a
real Express router on an ephemeral 127.0.0.1 socket, real zod response contracts
and real SQL visibility predicates. The auth shim lives in `lib/test/http-api.mjs`,
now shared with the P0.3 HTTP suite (see §8.4 for what it does and does not prove).

| Test | Endpoint(s) | What it proves |
| --- | --- | --- |
| W1 | `GET /opportunities` | an unrelated authorized reader finds the published Case Western card; its `description` is the reuse-permitted quote, `eligibilityStatus unknown`, `deadline` next-year, `officialUrl` the page itself; no session → 401 |
| W2 | `GET /opportunities/:id`, `/sources`, `/evidence` | detail attributes the card to its single official source, returns real evidence, keeps every eligibility row `unknown`, `countries: []`, and never leaks the approval boolean; no private marker in any body |
| W3 | `GET /opportunities?q=` | a quote match works; the prose the `quote_only` policy keeps is neither returned nor searchable — reuse policy is enforced in SQL, not in the UI |
| W4 | `?status=`, `?type=`, `GET /dashboard` | `status=verified` excludes a card whose criteria are unverified; `status=unverified` (the availability filter) also excludes it, and `status=open` includes it while still reporting `eligibilityStatus unknown` — availability never upgrades eligibility; a wrong type excludes, the card's own type keeps; `/dashboard.upcomingDeadlines` places the stated deadline as a future date, once |
| W5 | `POST/DELETE /opportunities/:id/save`, `/saved`, `?savedOnly` | save → visible → unsave → no saved row left; saving a held source answers 404 and writes nothing |
| W6 | list, detail, prose search | the live SURP page, the live CanSUR page and a `med-ed.case.edu` portal all stay `run_private`: invisible in a reader's list, 404 on detail, their prose unmatchable; the owner still reads their own text |
| W7 | `PUT /profile`, `GET /opportunities/:id/match` | matching a card with no stated criteria returns `scoreStatus insufficient_data`, `score null`, `matchedFactors []`, `mismatchedFactors []`, `blockers []` and `unknownFactors [Age, Country, Field, Goal type, Language]` — nothing inferred, nothing scored; the detail keeps the same answer |
| W8 | shipped `app.ts` over a real socket | `/healthz` answers without a session; `/opportunities` and the detail route answer 401 `{error:"Authentication required"}` for a published card |
| W9 | list | a second fetch of the same approved page leaves exactly one card, with all three URL-bearing tables at one row |

Plus the pre-existing P0.3 suite **H1–H8** (`visibility-http.integration.test.mjs`),
re-run green after the harness extraction, covering the privacy, revocation and
terms regressions over HTTP.

---

## 6. §6 — JASA stays off; the partnership request is drafted

Not one JASA flag moved. Verified in the tree, not asserted from memory:

* `src/lib/sources/jasa.ts:23` `enabled: false`; `:24` all capabilities `false`;
  `:25` `requestsPerMinute: 0`; `:27` `termsStatus: "restricted"`.
* `src/lib/sources/jasa.ts:85` still returns
  "JASA automated ingestion requires written permission or an official feed (Terms 8.2)."
* `src/lib/sources/registry.ts:21` still gates the source behind
  `JASA_INGESTION_APPROVED === "true"`; the variable is unset in this working tree
  (no `.env` exists) and was not set anywhere in the P0.5 runs.
* No JASA URL was fetched in this phase. Nothing was scraped, crawled, copied, bulk
  downloaded or auto-ingested from `jasa.dev`.

`docs/JASA_PARTNERSHIP_REQUEST.md` was created: a bilingual RU/EN draft letter
addressed to the contact published on the site, asking the twelve items the brief
lists — official API/feed, permitted retrieval method, permitted fields and volume,
commercial use, attribution, caching, redistribution/reuse, update frequency,
removal and correction handling, access limits, technical contact, coordination
process — plus what the project guarantees regardless of the answer, and sender
notes stating that the integration stays disabled until a written reply arrives.
**It is a draft for manual sending. No letter, form or API call was sent, and none
will be sent by this project without explicit instruction.** The document also
records the standing rule that JASA is credited as an aggregator, never as the
organizer of a program it lists.

---

## 7. §7 — completion criteria, scored honestly

| # | Criterion | Result |
| --- | --- | --- |
| 1 | `case.edu` passes the production trust path | **MET** — C1 through `executeSourceJob`; W1/W2 through HTTP; §1.1 record is `case.edu=Case Western Reserve University` |
| 2 | No other host gains trust automatically | **MET** — C3 (center), C4 (unapproved subdomains incl. the portal), C5 (`www.` only, and stops there), C9 (sponsor ASPET); unit tests cover the suffix and `evil.net` shapes |
| 3 | robots.txt respected | **MET** for the fetch that happened (§3.1–3.2). Not automated by the shipped adapter, which has no robots support at all — recorded as defect **D6** and a P1 recommendation |
| 4 | ≥1 real public opportunity, only if every existing condition holds | **NOT MET, and correctly so** — both live pages failed three shipped gates (§4.3). Publication was not weakened to manufacture a card |
| 5 | Otherwise: exact reasons, checks intact | **MET** — `approved_publisher_organizer_mismatch`, `insufficient_signals`, `publisher_not_trusted`, `cycle unknown`, with per-page numbers in §4.3 |
| 6 | A published card carries real facts and evidence | **MET as a capability** — C1 + W1/W2 show a fixture Case page publishing with its own deadline, amount and quotes. **No real Case card is published today** (criterion 4) |
| 7 | HTTP read model shows it to a normal authorized user | **MET as a capability** — W1–W9 (and W8 through the shipped `app.ts`) |
| 8 | Re-fetch creates no duplicates | **MET** — C7 (DB) and W9 (HTTP) |
| 9 | JASA stays off | **MET** — §6, flags unchanged and verified in the tree |
| 10 | Partnership request created | **MET** — `docs/JASA_PARTNERSHIP_REQUEST.md`, draft only, unsent |

---

## 8. §8 — verification

### 8.1 Environment

Disposable PostgreSQL container `opportunityai-pg-test` (127.0.0.1:55432,
`opportunityai_test`, role `oa_test`), never modified, never deleted, never
recreated; the password is read through `$(cat /tmp/oa_pg_test_password)` and never
printed. Every database command ran under the hardened guard
(`test-db-guard.mjs`: `evaluateTestDatabase`, `enforceRequiredTestDatabase`,
`assertConnectedDatabaseMatches`) with
`TEST_EXPECTED_DB_NAME=opportunityai_test ALLOW_TEST_DB_RESET=1 REQUIRE_DB_TESTS=1`,
so a wrong or missing target is a failure rather than a silent skip.
`FreeLLMAPI` was not touched.

### 8.2 Commands and results

| Command | Result |
| --- | --- |
| `node --test --test-reporter=tap $(find src -name '*.test.mjs' ! -name '*.integration.test.mjs')` | `# tests 183 # pass 183 # fail 0 # skipped 0` |
| `node --test --test-reporter=tap --test-concurrency=1 $(find src -name '*.integration.test.mjs')` | `# tests 97 # pass 97 # fail 0 # skipped 0` |
| `node --test … src/routes/case-western-http.integration.test.mjs` (isolated) | 9 tests, 9 pass, 0 fail, 0 skipped |
| `node --test … src/lib/case-western-activation.integration.test.mjs` (isolated) | 9 tests, 9 pass, 0 fail, 0 skipped |
| `node --test … src/routes/visibility-http.integration.test.mjs` (isolated, after the harness extraction) | 8 tests, 8 pass, 0 fail, 0 skipped |
| `node scripts/db-residue-check.mjs snapshot …` then `verify …` | `no fixture residue in opportunityai_test (21 tables compared)` |
| api-server `npx tsc -p tsconfig.json --noEmit` | clean |
| api-server `node ./build.mjs` | clean |
| frontend `npx tsc -p tsconfig.json --noEmit` | clean |
| frontend `PORT=8080 BASE_PATH=/ npx vite build --config vite.config.ts` | clean, `✓ built in 1.34s` |

`MIN_UNIT_TESTS` and `MIN_DB_TESTS` in `.github/workflows/ci.yml` were raised to
the new real counts (183 and 97) with the comment updated to name the P0.5 suites —
a floor is a regression gate only if it moves up with the suite.

### 8.3 Privacy, authority and revocation regressions

Inside the 97: `visibility.integration.test.mjs` (V1–V10),
`visibility-http.integration.test.mjs` (H1–H8),
`trust-revocation.integration.test.mjs` (T1–T14),
`provenance.integration.test.mjs`, `isolation.integration.test.mjs`,
`fact-projection.integration.test.mjs`, `research-engine/queue.integration.test.mjs`,
`aamc-activation.integration.test.mjs` (A1–A7). All pass, none skipped, so the P0.5
changes did not disturb P0.2/P0.3/P0.4 behaviour — including revocation, terms
re-evaluation and the self-gating detail read model.

### 8.4 NOT RUN

* **A signed Clerk token end-to-end.** No Clerk keys exist in this environment. The
  HTTP suites mount the shipped router with a `Symbol.for("@clerk/express.auth")`
  shim plus `x-test-user-id`, which the shim only honours in a test process. W8 runs
  the shipped `app.ts`, where no shim exists, and asserts the real 401. What is NOT
  proven: that a genuine Clerk-issued session reaches the same code path with the
  same result. Requires a deployed or key-equipped environment.
* **A browser verification of the catalog UI.** No dev server was driven against a
  signed-in user; the frontend was typechecked and built, not operated. The read
  model was verified at the HTTP layer instead.
* **CI.** `.github/workflows/ci.yml` was edited but not executed here; no push was
  made, so the `MIN_*` floors are unproven against a real runner.
* **Tavily / provider-backed discovery.** No provider key was used; the live fetch
  was a bounded direct GET to two already-approved official URLs
  (`retrievalMethod: "live_check"`, `sourceKey: "official_web"` in the discovery
  rows).
* **A third Case Western program page.** The brief capped the fetch at two pages; no
  more were loaded.
* **Production database, production secrets, Replit environment.** Out of scope by
  instruction; nothing was read from or written to them.

### 8.5 BLOCKED

* **Publishing a real Case card today** is blocked by the shipped chain itself, not
  by P0.5: readable-text collapse (§9 D1) removes the prose that would establish the
  cycle, and the organizer binding (§4.3) refuses a department/center `og:site_name`
  under a university-level approval. Both are policy-bearing surfaces; unblocking
  them is a separate decision with its own permission.
* **JASA ingestion** remains blocked by Terms 8.2 until written permission or an
  official feed arrives — by design, and unchanged.
* **`med-ed.case.edu` and `cwru.infoready4.com`** stay blocked as unapproved hosts;
  their URLs are stored only as destinations the official page claims.
* **New `FACT_KEYS`** (sponsor, hosting institution, materials) are blocked pending
  separate permission; nothing was added.

---

## 9. Shipped defects recorded (not fixed) and residual risks

> **Status as of 2026-11-05, read together with `docs/P0_5_1_CWRU_REPAIR_REPORT.md` and
> `docs/P0_5_2_FIRST_PUBLIC_OPPORTUNITY_REPORT.md`.** This table is the state at the end of P0.5 and
> is kept unedited as the record of what was found. Since then: **D1** is repaired (class-token
> matching, P0.5.1 §1); **D2** is repaired as a veto, not as a new key — a funding word in the
> sentence now blocks the cost claim entirely, and the structured funding fields are recommended for
> the next schema phase (P0.5.2 §6); **D3** is repaired (P0.5.1 §3, asserted by `PR3`/`W7`); **D4** is
> not repaired and its contract proposal is written up in P0.5.2 §7; **D5** is unchanged and
> confirmed as a real gap — the catalog has no deadline or eligibility filter at all (P0.5.2 §10);
> **D6** is unchanged (robots is still checked by a reviewed separate fetch, P0.5.2 §9.1).
> **R1** is half-addressed: the operator alias now answers the publisher question for one exact
> declared publisher on `case.edu`, and SURP consequently moved to the next gate — ownership, which
> still requires a host-bound identity the page does not emit (P0.5.2 §9.3).

| ID | Finding | Where | Why it matters | Action |
| --- | --- | --- | --- | --- |
| D1 | `stripBoilerplate` + `getPrimaryContent` destroy reader-visible prose, and the cause is a **class-name substring match**: SURP is deleted by `<div class="row pre-sidebar">` (2,478 chars swallowed, including the whole `<article>` with the ASPET sentence and the Nov 1 – Jan 15 window), CanSUR by `<section role="region" aria-label="main-content" class="col-sm-12 col-md-9 has-sidebar">` (17,219 chars). The regex then matches to the *nearest* closing tag of the same name, so an unbalanced wrapper eats the content after it. Net effect: SURP 57,922 raw HTML characters → 2,650 cleaned → **70 readable characters**, though its `<article>` alone yields 1,442; CanSUR 80,408 → 16,329 → **416**, though the article yields 7,071. Neither page has a `<main>` element, so there is nothing to fall back to | `src/lib/research-source.ts:359-376, 469-490` (`BOILERPLATE_PATTERN`, `stripBoilerplate`, `getPrimaryContent`) | the single reason the live Case pages cannot establish a cycle, and the reason most of §2's facts never became claims | **P1, highest value.** Match class *tokens* (split on whitespace), not substrings — `pre-sidebar` and `has-sidebar` are not a sidebar; prefer a parsed DOM so element spans are balanced; pick the largest content block rather than the first `<main>`/`<article>`; retry without stripping when the result is shorter than a content block already found |
| D2 | `FEE_PATTERN` matches any currency amount, so a stipend the organizer *pays out* is claimed as `cost.amount_total` — a cost the applicant *pays* | `extractDeterministicClaims` (recorded by **C1**, which asserts the shipped value rather than the intent) | a paid program can be shown as charging $5,000, which is the opposite of the truth | P1: distinguish stipend/award from fee — needs a `FACT_KEYS` decision, so it requires separate permission |
| D3 | `PUT /profile` answers **500** for a body the request contract allows, and the row is already written when the response validation throws | `UpsertProfileBody` marks `deadlinePreference` `.nullish()` (`lib/api-zod/src/generated/api.ts:111`) while `UpsertProfileResponse` requires it non-undefined (`:132`); the throw is at `src/routes/opportunity-ai.ts:123`. Asserted by **W7** | a legitimate profile save reports failure to the user while silently succeeding in the database | P1: align the two generated contracts (regenerate, don't hand-edit) |
| D4 | `organizerName = page.domain`, so the read model shows `"case.edu"` as the organizer and has no room for sponsor or host | `src/lib/research-engine/persist.ts` | the brief's organizer/sponsor/host distinction cannot be displayed; C1/C3 label it in-test as a limitation | P1/P2: carry the declared publisher through to the card |
| D5 | `status=unverified` filters **availability**, not eligibility, and the catalog has no filter for "eligibility unknown" | `src/lib/domain.ts:434-436` | a UI that labels this control "unverified" will mislead readers; W4 had to be written around the real semantics | P2: document the semantics in the contract or add an explicit eligibility filter |
| D6 | The shipped pipeline has **no robots.txt support** at all — nothing in `src/lib` reads it | grep over `src/lib` | every future live fetch depends on a human remembering to check first, which is exactly the safety property the brief asked to automate | P1: robots-aware fetch, with `Disallow`/`Crawl-delay` honoured in the adapter |
| R1 | A university-level approval publishes only pages that name the university itself and are host-bound to it; department and center pages stay private | §4.3 | real value stays invisible even on an approved host — the Case run is the example | operator decision: approve exact declared publishers, or design hierarchical organizer matching |
| R2 | Publication requires a page-declared date: `no official tier without a declared publishedAt` | `evaluateAuthority`, asserted by **C8** | an undated official page is held with `publication_not_recorded` — correct, but it means a publisher that omits metadata can never publish | keep as is (the alternative is a fabricated date); note for the operator |
| R3 | Everything proven here runs on fixtures plus five real GETs; a production deployment of the approval has not happened | §8.4 | the Replit-side behaviour is unverified until someone sets `APPROVED_PUBLISHER_DOMAINS` in the real secret store | manual, authorized step in the next phase |

### P1 recommendations, in order of value

1. D1 — fix readable-text extraction. The proximate bug is one substring: the
   boilerplate class test matches `sidebar` inside `pre-sidebar` and `has-sidebar`,
   and on both live Case pages it deletes the page's own main-content region. Until
   that is fixed, real official pages arrive as empty shells and every downstream
   gate fails for the wrong reason.
2. D6 — teach the adapter robots.txt before any further live fetching.
3. D3 — regenerate the profile contracts; a 500 on a valid write is user-visible.
4. D2 + R1 — one conversation with the operator about stipend-vs-fee keys and about
   how department pages publish under a university approval.
5. D4 — surface the declared publisher on the card so organizer, sponsor and host
   stop being one field.

---

## 10. §9 — prohibitions, confirmed

* No additional domain was approved; no wildcard; `*.case.edu` is not approved.
* JASA restrictions unchanged (§6), verified in the tree.
* Authority, publication, privacy and reuse policy were not weakened — the live
  Case pages are the proof (§4.3), and the P0.2/P0.3/P0.4 suites still pass (§8.3).
* No new `FACT_KEYS`; no migration written, none applied; only the disposable
  PostgreSQL under the hardened guard was used.
* No PostgreSQL container was modified or deleted; `FreeLLMAPI` untouched;
  `/tmp/oa_pg_test_password` still present and never printed.
* Production secrets untouched. No deployment, no commit, no push. Phase 3 not
  started.

Stopping here, awaiting the next permission.
