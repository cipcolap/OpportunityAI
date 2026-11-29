# MVP P0.4 — Source Activation & First Real Discovery

Scope: the eight items of the P0.4 brief — activate the operator-approved AAMC
host through the production publisher-trust path (§1), enforce the AAMC catalogue
rules and document where the extraction pipeline stops (§2), run one bounded live
check over two real AAMC pages (§3), keep JASA as a priority discovery source
whose Terms 8.2 block is still in force (§4), name the next trusted-source
candidates without approving any of them (§5), and finish the fixture/cleanup/CI
hygiene work (§6) — plus the full verification pass (§7) and an explicit list of
what was **not** run (§8).

Nothing was rewritten. Every change goes through the modules the previous phases
already used: the Source Registry, the SSRF-safe Official Page adapter, the
single publication evaluator (`publication-v2`), the publisher-trust rule
(`publisher-trust-v1`), `persistSourcePage` and `executeSourceJob`. No new
extraction system, no new reconciliation system, no `FACT_KEYS` extension, no
frontend change, no migration, **no deployment, no commit, no push, no change to
real Replit Secrets or the production environment**.

Status: **§1–§7 complete and locally verified. §8 names what could not be run
here. One real defect was found by the §3 live check and fixed (§3.5).**

| Gate | Result |
| --- | --- |
| Unit (`*.test.mjs`, no database) | `# tests 180 # pass 180 # fail 0 # skipped 0` (23 files) |
| PostgreSQL integration (disposable DB `opportunityai_test`) | `# tests 79 # pass 79 # fail 0 # skipped 0` — includes A1–A7 of the new AAMC activation suite |
| HTTP integration over a real socket | included above: H1–H8 pass |
| Fixture-residue gate (`scripts/db-residue-check.mjs`, 21 tables) | `no fixture residue in opportunityai_test` |
| `tsc -p tsconfig.json --noEmit` | clean |
| `node ./build.mjs` | clean |
| Real live fetch of two AAMC pages | **RUN** — 5 page requests to the one approved host, 0 requests to unapproved hosts (§3) |
| Real Tavily live search | **NOT RUN** — no `TAVILY_API_KEY` in this environment (§8) |
| Real Clerk session / browser flow | **NOT RUN** — no Clerk keys (§8) |
| CI workflow execution | **NOT RUN** — no push; the workflow file was edited only (§7.3) |

---

## 1. Task grades

| Brief item | Grade | Evidence |
| --- | --- | --- |
| §1 AAMC operator approval, exact host, organizer-bound | **PASS** (local configuration only) | record in [.env.example:51](../.env.example#L51); read at decision time in [publisher-trust.ts:71](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L71); granted through the worker in A1 |
| §1 "works through the production code path, not only a unit function" | **PASS** | A1–A7 call `executeSourceJob` → `persistSourcePage` → `evaluateSourcePublication` ([job-runner.ts:266](../artifacts/api-server/src/lib/research-engine/job-runner.ts#L266), [persist.ts:560](../artifacts/api-server/src/lib/research-engine/persist.ts#L560)) |
| §1 No wildcard, exact hostname only, ownership not derived from page metadata | **PASS** (unchanged rules, now asserted end-to-end) | [publisher-trust.ts:90](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L90), [:110](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L110); A4 (parent domain), A5 (site name ≠ organizer), A6 (no record ⇒ nothing publishes) |
| §2 AAMC is a curator, not the organizer of what it lists | **PASS** | A3: catalogue → `directory`, no opportunity, no claims; every followed programme page keeps its own `publisherName` and gets `no_approved_publisher_record` |
| §2 Pipeline limits of catalogue splitting | **DOCUMENTED** | §2.3 — the budget, the anchor-text-only split, the undated listing |
| §3 Bounded live check of two real pages | **RUN** | §3.2–§3.4, [`scripts/live-source-check.mjs`](../artifacts/api-server/scripts/live-source-check.mjs) |
| §3 Defect the live check found (challenge page read as content) | **FIXED** | §3.5 — [research-source.ts:454](../artifacts/api-server/src/lib/research-source.ts#L454), [official-page.ts:63](../artifacts/api-server/src/lib/sources/official-page.ts#L63), test A7 |
| §4 JASA stays a priority source with Terms 8.2 in force | **PASS** (no enabling) | [jasa.ts:23](../artifacts/api-server/src/lib/sources/jasa.ts#L23), [registry.ts:16](../artifacts/api-server/src/lib/sources/registry.ts#L16); §4 |
| §5 Next trusted-source candidates | **PASS** (candidates only, nothing approved) | §5 |
| §6 Fixture cleanup, CI counters, residue guard | **PASS** | §6; [.github/workflows/ci.yml](../.github/workflows/ci.yml) |
| §7 Full verification | **PASS** | §7 |
| §8 What was not run | **DOCUMENTED** | §8 |

## 2. §1–§2 — What "approved" means, and what it does not buy

### 2.1 The record

The activation is one line of deployment configuration, in the format P0.3
already shipped — no new mechanism, no new table, no admin UI:

```
APPROVED_PUBLISHER_DOMAINS=students-residents.aamc.org=Association of American Medical Colleges
```

* **Exact host.** `students-residents.aamc.org` is matched as one normalized
  hostname ([publisher-trust.ts:99](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L99)).
  `aamc.org` is not covered by it, `www.aamc.org` is not covered by it, and no
  other `*.aamc.org` is. Subdomains are separate records; a wildcard, a scheme, a
  path, a port or an IP is dropped rather than guessed.
* **Organizer-bound.** The record names the one organizer it was verified for, so
  the host publishes only a page that declares that organizer
  ([publisher-trust.ts:110](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L110)).
  A page on the approved host that binds itself to a different organizer is
  refused with `approved_publisher_organizer_mismatch` (proved by A2 and, with the
  real AAMC markup, by A5).
* **Scoped to AAMC's own publications.** Listing somebody else's programme on
  that host does not publish it: a catalogue page is classified `directory`
  before the evaluator is ever reached ([job-runner.ts:393](../artifacts/api-server/src/lib/research-engine/job-runner.ts#L393)).
* **Nothing is derived from the page.** `og:site_name`, JSON-LD `publisher`, a
  self-referential organization URL, a canonical link and a copyright footer are
  read as *claims by the page* ([page-metadata.ts](../artifacts/api-server/src/lib/sources/page-metadata.ts));
  they can satisfy ownership preconditions but can never make a host trusted.
  Authority and publication rules are exactly the P0.3 ones — this phase changed
  no rule, only the configuration and the coverage of tests over it.
* **Operator permission is documented where an operator reads it**: the comment
  block above the value in
  [.env.example:29](../.env.example#L29)
  records the grant date (2026-11-04), the subject (the AAMC host for its own
  publications), and the explicit exclusions (parent domain, other subdomains,
  every university domain an AAMC page links to).

This file is a template. The deployment that runs this code sets its own value
through its own secret store; **no real Replit Secret and no production
environment was read, written or compared**, and no secret value appears in this
report (the only credential-shaped strings handled locally are the disposable
test-database password, which lives outside the repository in `/tmp` and was
never printed).

### 2.2 Proof that it goes through the production path

`publisher-trust-v1` as a unit function was already covered by 10 unit tests. The
brief asked for the *path*, so `aamc-activation.integration.test.mjs` drives
`executeSourceJob` exactly as the worker loop does — insert a due source job,
claim its lease, run the job — and replaces only the two network edges (the
search provider, the page reader). The Source Registry lookup that supplies
`termsStatus`, the adapter's page mapping, the extractor, `persistSourcePage`,
the evaluator, the audit writes and the visibility read model are production
code, called from inside the job.

| Test | What the path did |
| --- | --- |
| A1 | Approved host + its own organizer + declared date + current cycle → `public`, `official_primary` / `organizer_primary_page`, `reuse_policy = quote_only`, `source_events.details.ruleId = official_source_published`, `publisherTrust = approved_publisher_domain`, and `isOpportunityVisible(otherUser) = true`. Every claim on the document is `deterministic_rule` with `extraction_model IS NULL` — approval to *publish* adds no *fact*. |
| A2 | Same host, page declares a university → `run_private`, `authority = unknown`, rule `publisher_not_trusted`, trust rule `approved_publisher_organizer_mismatch`. |
| A3 | Catalogue page → candidate `status = directory`, `extraction_status = directory_page`, `page_kind = directory`, **no `opportunity_sources` row**, 0 claims; 3 of its 12 links queued (budget), the 4th never requested; each followed programme page lands `run_private` with `no_approved_publisher_record`, its own `publisherName`, `discoveredFromDirectory = true` as discovery evidence only, and never `official_primary`; AAMC is written as organizer of none of them. |
| A4 | `www.aamc.org` with AAMC's own metadata → `run_private`, `no_approved_publisher_record`. The parent gains nothing. |
| A5 | The real AAMC markup (section name in `og:site_name`, entity-encoded, self-referential JSON-LD identity, canonical, © footer) → date and cycle read correctly, but `approved_publisher_organizer_mismatch` and `authority = unknown`. |
| A6 | Same page, `APPROVED_PUBLISHER_DOMAINS` empty → `allowlist_not_configured`. Removing the operator record removes the publication; nothing in the repository approves a host by itself. |
| A7 | A machine-check interstitial from the approved host → candidate `fetch_failed`, **no document, no source, no opportunity, no `candidate_persisted` event**, `research_jobs.last_error` names the refusal, exactly one request (terminal, never retried). |

### 2.3 Where the pipeline stops on a catalogue (§2 limit, documented)

The brief said to document the limit rather than invent opportunities. The real
limits, in order of how soon they bite:

1. **A catalogue is a surface, not a record.** `classifySourcePage`
   ([research-source.ts:426](../artifacts/api-server/src/lib/research-source.ts#L426))
   calls a page a directory when its title/URL carries a listing word **and** it
   exposes ≥ 3 relevant links. The directory branch stores the document, marks
   the candidate `directory`, and never creates an opportunity. So the AAMC page
   "Summer Undergraduate Research Programs" contributes **one document and zero
   opportunities**, which is correct but means a catalogue alone yields no
   publishable programme.
2. **The split is link-following, not parsing.** Each run follows at most
   `MAX_DISCOVERED_LINKS = 3`
   ([job-runner.ts:36](../artifacts/api-server/src/lib/research-engine/job-runner.ts#L36))
   of a catalogue's links, prioritized by same-host and by apply/application/
   eligibility keywords ([job-runner.ts:241](../artifacts/api-server/src/lib/research-engine/job-runner.ts#L241)).
   The real AAMC page exposes 12 programme links; the pipeline can therefore only
   ever reach a quarter of one catalogue in one pass, and which three it reaches
   is a heuristic, not AAMC's ordering.
3. **Deadline, cost, eligibility and application URL are not read from the
   catalogue at all.** They must come from each organizer's own page, and they
   only reach an opportunity column through the claim projection, which ranks
   facts by per-fact authority ([fact-projection.ts:240](../artifacts/api-server/src/lib/provenance/fact-projection.ts#L240)).
   A directory page produces no claims, and a page whose host has no operator
   record produces no *published* source, so an unapproved organizer's deadline
   cannot become a displayed fact. That is the enforcement of the §2 rule; the
   consequence is that with today's single approval **no university programme from
   this catalogue can be published**, only discovered.
4. **Program identity is URL-based.** Splitting one catalogue into N programmes
   relies on canonical URL + title similarity; two institutions that publish the
   same programme name on different hosts are two candidates, and the same
   programme reachable under two paths can produce two documents. Identity
   resolution stays at the level it was documented at in earlier phases; no
   fuzzy program matching was added here.
5. **Publisher names are read literally.** The real AAMC markup declares
   `og:site_name` = `Students &amp; Residents` — the section, entity-encoded, not
   the organization. The extractor reports exactly that string
   ([page-metadata.ts](../artifacts/api-server/src/lib/sources/page-metadata.ts)).
   With the organizer-bound record the result is a safe refusal (A5). The
   artefact is only cosmetic-dangerous under a *host-only* record, where a
   section name would become the displayed organizer; that is a further reason the
   shipped record names the organizer. HTML-entity decoding is a P1 item (§9), not
   a rule change smuggled into this phase.

## 3. §3 — The controlled live check

### 3.1 Method and its limits, stated before the results

* **robots.txt first.** `https://students-residents.aamc.org/robots.txt` was read
  before any page request (2026-11-04). Its `User-agent: *` section disallows
  `/admin/`, `/node/`, `/programs/`, `/search/`, `/core/`, `/profiles/`, several
  query-parameter patterns and media/oembed paths. Neither of the two briefed
  paths matches a `Disallow` rule, and neither carries a query string, so both
  were eligible. No `Allow` trickery, no sitemap-driven crawl, no additional path
  was requested.
* **The adapter does not parse robots.txt automatically.** It was honored by
  manual review for this check; that gap is recorded in §8 and recommended in §9.
* **Budget.** Two URLs, enforced twice: the script refuses to start with more
  than `LIVE_CHECK_MAX_PAGES` (default 2) and refuses *any* URL whose exact host
  is not an operator-approved record — including the links the catalogue queues.
  In the observed run those three queued links were refused **before** any
  request (`refusedButQueued`), so no university domain was contacted.
* **Identity.** Requests carry the project's own User-Agent, `OpportunityAI
  research bot; source retrieval only`
  ([research-source.ts:261](../artifacts/api-server/src/lib/research-source.ts#L261));
  the client is not disguised as a browser, no cookie jar, no JS execution, no
  credential. Where the site answered with a machine check, the check was
  accepted as an answer (§3.5).
* **Writes go only to the disposable database** guarded by the hardened
  test-DB gate (`REQUIRE_DB_TESTS=1`, `current_database()` verified), and every
  row the check created was deleted again; an independent residue query over the
  AAMC host, the challenge title, the challenge quote, the run and its users all
  return `0`.
* Requests actually made to the approved host in this phase: **5 page GETs plus 1
  robots.txt read**, across three bounded runs (two pages, then one page, then the
  final two pages after the fix). Nothing else on the internet was contacted.

### 3.2 Page 1 — `/phd-biomedical-science/summer-undergraduate-research-programs`

| Signal | Observed |
| --- | --- |
| HTTP | `200`, `text/html`, final URL unchanged |
| Title | `Summer Undergraduate Research Programs \| Students & Residents` |
| Readable text | 16 663 characters; opens "Listing of summer programs for undergraduates … **Please contact programs directly** regarding summer research opportunities." — the page describes itself as a curator's listing |
| Relevant links | 12, to 11 distinct organizer hosts (`case.edu` appears twice): einstein.yu.edu, augusta.edu, bcm.edu, drexel.edu, bumc.bu.edu, hskp.bwh.harvard.edu, brown.edu, case.edu, crissp.research.chop.edu, cincinnatichildrens.org, cityofhope.org |
| Declared publisher | `Students &amp; Residents` (the section, entity-encoded) |
| Declared `publishedAt` | **none** — no article meta, no JSON-LD `datePublished` |
| Self-referential identity / canonical / legal footer | true / true / true |
| Cycle | `unknown` — "No current or upcoming program year was found." |
| Classification | `directory` |
| Persisted | `source_documents` row with `page_kind = directory` (content 16 673, excerpt 16 663); candidate `status = directory`, `extraction_status = directory_page`; 3 discovery rows for queued links; **no `opportunity_sources` row, no `source_events` row, 0 `fact_claims`** |
| Evaluator (shadow run, since a directory never reaches it) | trust `approved_publisher_organizer_mismatch` (state `ambiguous`); authority `third_party_unverified` / `unverified_secondary` "Directory or listing pages are discovery surfaces, not evidence."; publication `publisher_not_trusted` → `run_private`, `granted = false` |

No date, no cycle, no organizer match — the page stays private and nothing was
invented to make it publish.

### 3.3 Page 2 — `/research-and-training-opportunities/research-and-training-opportunities`

The host answered with a machine-check interstitial: HTTP `200`, `<title>Client
Challenge</title>`, and as the entire readable content "A required part of this
site couldn't load. If that's unexpected, please double-check your browser
settings to make sure JavaScript and cookies are enabled." Final run result:
candidate `status = fetch_failed`, `research_jobs.last_error` names
"machine-check", **no document, no source, no opportunity, no claims, no
`candidate_persisted` event, one request and no retry**.

### 3.4 The eight briefed checks

| # | Check | Result |
| --- | --- | --- |
| 1 | Exact host allowed by the approval | **PASS** — `approvedHosts = [students-residents.aamc.org]`; both requested URLs are that host; three unapproved hosts were refused before any request |
| 2 | AAMC publisher detected correctly | **PASS with an artefact** — the declared publisher is the section name (`Students &amp; Residents`), which is what the page says; the extractor neither upgrades it to the organization nor invents one (§2.3.5) |
| 3 | Organizer binding works | **PASS** — `approved_publisher_organizer_mismatch` on both pages; the grant side is proved by A1 and the refusal side by A2/A5 |
| 4 | Publication metadata extracted | **PASS** — page 1 declares no date, so `publishedAt = null` was persisted as null; nothing was back-filled from `retrievedAt` |
| 5 | Cycle state determined | **PASS** — `unknown` with the evaluator's reason quoted; not guessed |
| 6 | Does the page pass the current publication requirements | **NO, correctly** — page 1 `publisher_not_trusted` (and it is a directory, which is not publishable at all); page 2 never reaches evaluation because it is not a content page |
| 7 | Document / discovery / provenance persisted correctly | **PASS** — the directory document, its `page_kind`, the candidate statuses, 3 queued discovery rows, the audit events (`runEventCount = 8`), and the absence of source/claim rows are all as the pipeline defines them |
| 8 | No false official claims | **PASS** — no `official_primary` anywhere in the live run, `source_role = discovery`, no `authority` other than `unknown`/`third_party_unverified`, AAMC written as organizer of nothing, and zero opportunities created from the catalogue |

### 3.5 The defect the live check found, and its fix

The first live run (before this fix) persisted page 2 as an **opportunity**: title
`Client Challenge`, organizer `students-residents.aamc.org`, and one `stated`
fact-claim whose quote was "A required part of this site couldn't load." It was
`run_private` with `authority = unknown`, so nothing was shown to any other user —
but it was a fabricated record built from a bot-check, and it put a host name in
the organizer column.

That is exactly what §2 forbids ("do not create fictional opportunities") and
what §3 forbids bypassing (a CAPTCHA/machine check must not be *defeated* — but it
also must not be *digested*). The fix refuses the document instead:

* `isInterstitialChallengePage`
  ([research-source.ts:454](../artifacts/api-server/src/lib/research-source.ts#L454))
  recognizes a machine check only when the marker names the **whole** document —
  a `<title>` from a short fixed set (`client challenge`, `just a moment`,
  `pardon our interruption`, `attention required`, …) or a challenge sentence in
  position 0 of the readable text — **and** the page carries under 2 000
  characters of readable text. A real programme page that merely mentions
  JavaScript, cookies or captcha in prose is not refused; the unit test asserts
  both directions.
* `fetchReadablePage` throws `SourcePageError("Source page is a machine-check
  interstitial.")` before any publication signal is read or any excerpt is kept
  ([research-source.ts:531](../artifacts/api-server/src/lib/research-source.ts#L531)).
* `mapPageError` maps it to a terminal `blocked` adapter error — **not retryable**,
  so a challenge host is asked once per run, not hammered
  ([official-page.ts:63](../artifacts/api-server/src/lib/sources/official-page.ts#L63)).
* Test A7 drives it through the worker with the **real reader** (only the socket
  is stubbed), so the guard is proved inside the production path, and the unit
  tests cover the classifier and the error mapping.

The no-opportunity outcome is a *recognition* rule, not a new publication or
authority rule: the evaluator's vocabulary, tiers and preconditions are untouched.

## 4. §4 — JASA: priority discovery source, Terms 8.2 still in force

Nothing was enabled. The state is deliberate and enforced in two places, not one:

| Layer | Current state |
| --- | --- |
| Source definition | `enabled: false`, `capabilities {search:false, fetch:false, api:false, structured_data:false}`, `termsStatus: "restricted"` ([jasa.ts:23](../artifacts/api-server/src/lib/sources/jasa.ts#L23)) |
| Ingestion gate | `isIngestionAllowed` returns false unless `enabled && termsStatus === "allowed"`; the `jasa` key additionally requires `JASA_INGESTION_APPROVED=true` ([registry.ts:16](../artifacts/api-server/src/lib/sources/registry.ts#L16)) |
| Operator flag | `JASA_INGESTION_APPROVED=false` in `.env.example:25`, with the comment "Setting this alone does not enable it" |
| Adapter behaviour | no network search; `health.reason` = "JASA automated ingestion requires written permission or an official feed (Terms 8.2)." |
| Tests | `jasa.test.mjs` (5 tests) asserts fixtures normalize only clearly valid listings, that ingestion is disabled and never searches, that **the approval flag alone cannot enable ingestion**, and that the default adapter list contains only enabled+allowed sources |

The Terms research stays as documented in
[JASA_SOURCE_RESEARCH.md](../docs/JASA_SOURCE_RESEARCH.md):
no documented public API/RSS/Atom, `robots.txt` permits crawling but is not a
licence, clause 8.2 forbids copying without permission, and internal Supabase
functions must not be used as an API.

**Readiness path, in the order the gates actually open** (nothing here is
enabled by this phase):

1. written permission from JASA, or an official feed — recorded as evidence,
   because `termsStatus` is a property of the source definition and flipping the
   env flag without it changes nothing;
2. the licence terms mapped to a `reuse_policy` (quoting vs. redistribution),
   which decides what the product may show at all;
3. an ingestion contract — official feed preferred; otherwise a bounded adapter
   with rate limit, robots honoring, incremental cursor and immediate deletion on
   request;
4. normalization into the existing `SourceCandidate` shape (already implemented
   and fixture-tested), so no new pipeline is needed;
5. **and still** the per-host publisher-trust requirement: `jasa.dev` would be a
   curator of other people's programmes, so JASA-listed opportunities keep their
   own organizers and their own hosts need their own approval records — exactly
   the AAMC catalogue situation in §2.3.

Until 1–3 exist, JASA remains an architectural priority source with
`enabled = false`, and discovery of real programmes continues through Tavily
results plus the organizer's own page.

## 5. §5 — Next trusted-source candidates (proposals, not approvals)

Being listed here is not approval. Every row requires a human to confirm that the
host belongs to the organizer named, and only then does its record belong in
`APPROVED_PUBLISHER_DOMAINS`. Status column: **APPROVED** = record shipped in the
local template; **CANDIDATE** = not approved, nothing fetched beyond §3; **BLOCKED**
= cannot be ingested at all under current terms.

| Host to approve | Record to write | Organizer / role | Status | Verification required before approval |
| --- | --- | --- | --- | --- |
| `students-residents.aamc.org` | `students-residents.aamc.org=Association of American Medical Colleges` | AAMC — catalog publisher and curator; its own publications only | **APPROVED** (2026-11-04) | done for this host; note that its catalogue still yields no publishable programme (§2.3) |
| `aamc.org` | `aamc.org=Association of American Medical Colleges` (`www.` is stripped before matching, so one record covers `www.aamc.org`) | AAMC parent site | **CANDIDATE** | human check that `www.aamc.org` is AAMC-operated and which page kinds it publishes; the §3 pages under it were never fetched |
| each program host in the AAMC catalogue (einstein.yu.edu, augusta.edu, bcm.edu, drexel.edu, bumc.bu.edu, hskp.bwh.harvard.edu, brown.edu, case.edu, crissp.research.chop.edu, cincinnatichildrens.org, cityofhope.org) | one exact record per host, each bound to *that* institution, e.g. `einstein.yu.edu=Albert Einstein College of Medicine`; subdomains are separate records (`chop.edu` ≠ `crissp.research.chop.edu`, `harvard.edu` ≠ `hskp.bwh.harvard.edu`) | the university or hospital that runs the programme, never AAMC | **CANDIDATE** — **no expansion is implied by the fact that AAMC links to them** | per institution: confirm the host belongs to it, confirm the page is the programme's own page, read the date/cycle signals, and decide one record per verified organizer. Until then each stays `run_private` with `no_approved_publisher_record` (proved by A3) |
| `jasa.dev` | `jasa.dev=…` only after §4 step 1 | JASA — curator/aggregator | **BLOCKED** | Terms 8.2 first: written permission or official feed, then a licence → `reuse_policy`, then the host record. Aggregator status means it can publish its own pages, not the programs it lists |
| any future aggregator/directory host | host record + `=Organizer` binding | curator role | **CANDIDATE** | a directory approval must never be treated as approval of the listings it carries — the `directory` classification and the negative signal `link_from_directory_or_third_party` are what enforce that ([authority.ts:88](../artifacts/api-server/src/lib/provenance/authority.ts#L88)) |

The honest summary of §1+§3: one host is approved, its catalogue is correctly
refused, and the first genuinely publishable record of an organizer's *own*
programme still requires an organizer host that will answer a plain HTTP client —
which today's two approved-adjacent hosts did not do.

## 6. §6 — Fixture hygiene, cleanup and CI counters

* **Residue gate.** `scripts/db-residue-check.mjs`
  ([source](../artifacts/api-server/scripts/db-residue-check.mjs))
  snapshots row counts of the 21 tables fixtures write, and `verify` fails the job
  if *any* watched count changes — a leak and an over-deletion are treated as the
  same class of mistake. It runs through the same disposable-DB guard, refuses a
  missing table instead of reporting zero, and is wired into CI before and after
  the database job. Final run: `no fixture residue in opportunityai_test`.
  `source_registry` is deliberately not watched, because `recordSourceHealth`
  upserts shared configuration state through the production path.
* **`cleanup()` covers what the new suites create**, including `agent_events`,
  discoveries, candidates, jobs, runs, source events by `sourceIds`, and
  `fact_claims` by `documentId` before the documents (the FK restricts deletion).
* **§6A bug found while wiring the new fixtures:** `fact-projection.integration
  .test.mjs` handed its own `cleanup()` a `runId` and a `userId` (singular) plus an
  empty `opportunityIds`, while that `cleanup()` only reads the plural lists
  ([fact-projection.integration.test.mjs:103](../artifacts/api-server/src/lib/fact-projection.integration.test.mjs#L103)),
  so the run, its user and its opportunities survived every previous run of that
  suite — the tests passed while the database quietly filled up. Fixed by naming
  the lists `cleanup()` consumes, and the residue gate now fails the class of
  mistake rather than the instance.
* **CI counters** in `.github/workflows/ci.yml`: `MIN_UNIT_TESTS=180`,
  `MIN_DB_TESTS=79` (both equal to the real counts measured in §7, raised with the
  suite, never lowered), `REQUIRE_DB_TESTS=1` so a guard rejection fails the job
  instead of skipping, and the glob `find src -name '*.integration.test.mjs'`,
  which picked up the new AAMC suite without further change. **The workflow itself
  was not executed** — nothing was pushed (§8).

## 7. §7 — Verification

### 7.1 Commands

```bash
cd artifacts/api-server
npx tsc -p tsconfig.json --noEmit                     # clean
node ./build.mjs                                       # clean (dist built)
node --test --test-reporter=tap \
  $(find src -name '*.test.mjs' ! -name '*.integration.test.mjs' -print)
DATABASE_URL="$TEST_DATABASE_URL" node scripts/db-residue-check.mjs snapshot  /tmp/residue-final.json
node --test --test-concurrency=1 --test-reporter=tap \
  $(find src -name '*.integration.test.mjs' -print)
DATABASE_URL="$TEST_DATABASE_URL" node scripts/db-residue-check.mjs verify    /tmp/residue-final.json
APPROVED_PUBLISHER_DOMAINS='students-residents.aamc.org=Association of American Medical Colleges' \
  node scripts/live-source-check.mjs <two briefed AAMC URLs>
```

`TEST_DATABASE_URL` points at the disposable Docker PostgreSQL
(`127.0.0.1:55432/opportunityai_test`, role `oa_test`); its password is kept
outside the repository and was never printed. `REQUIRE_DB_TESTS=1`,
`ALLOW_TEST_DB_RESET=1` and `TEST_EXPECTED_DB_NAME=opportunityai_test` were set
for every database command, and the guard verified `current_database()` before any
destructive statement.

### 7.2 Results

| Suite | Result |
| --- | --- |
| Unit, no database | `# tests 180 # pass 180 # fail 0 # cancelled 0 # skipped 0 # todo 0` |
| PostgreSQL + HTTP integration | `# tests 79 # pass 79 # fail 0 # cancelled 0 # skipped 0 # todo 0` |
| AAMC activation suite alone | A1–A7: `# tests 7 # pass 7 # fail 0 # skipped 0` |
| Residue verify after the full DB run | `no fixture residue in opportunityai_test (21 tables compared)` |
| Post-live-check residue query | 0 rows for `url ilike '%aamc.org%'` in `opportunity_sources`/`source_documents`, 0 `Client Challenge` opportunities, 0 claims quoting the challenge text, 0 `live source check` runs, 0 `live_%` users |
| `tsc --noEmit` | clean |
| `node ./build.mjs` | clean |
| Live check | exit 0, no stderr; two requested URLs, 2 fetched, 3 refused-before-request, `jobError: null` |

### 7.3 Diff surface of this phase

Production code (2 files): [research-source.ts](../artifacts/api-server/src/lib/research-source.ts)
(interstitial recognition + refusal), [sources/official-page.ts](../artifacts/api-server/src/lib/sources/official-page.ts)
(terminal `blocked` mapping). Tests: new
[aamc-activation.integration.test.mjs](../artifacts/api-server/src/lib/aamc-activation.integration.test.mjs)
(A1–A7), new unit tests in
[research-source.test.mjs](../artifacts/api-server/src/lib/research-source.test.mjs)
and [sources/official-page.test.mjs](../artifacts/api-server/src/lib/sources/official-page.test.mjs),
cleanup fix in `fact-projection.integration.test.mjs`. Tooling: `scripts/live-source-check.mjs`,
`scripts/db-residue-check.mjs`, `package.json` test scripts. Configuration:
`.env.example` (documented approval + worker/JASA/CORS/proxy block), `.gitignore`
(`.env*` except the example), `.github/workflows/ci.yml` (floors + residue steps).
Documentation: this file. No schema change, no route change, no frontend change.

## 8. §8 — What was not run, and why

| Not run | Reason |
| --- | --- |
| Real Tavily live search through the pipeline | no `TAVILY_API_KEY` in this environment. Not compensated with a fake "live" search: every search-shaped assertion above runs a stubbed provider explicitly labelled as such, and the two real pages in §3 were reached by direct URL, not by search |
| Tavily's own ranking of the AAMC pages | same — the discovery path from a query to a URL is therefore untested against the live provider |
| Real Clerk session, browser flow, deployed UI | no `CLERK_SECRET_KEY` / publishable key; the visibility assertions are made through the SQL read model and an in-process HTTP router on a real socket, not through a browser |
| CI workflow execution | nothing was pushed; the file was edited and its numbers were measured locally |
| Deployment, Replit environment, real secrets | explicitly out of scope for this phase (§1) |
| robots.txt automated compliance in the adapter | the adapter has no robots client; this check honored robots by manual review of the served file (§3.1). Any further live fetching before §9.2 lands must repeat that review |
| Fetching any `*.aamc.org` other than the approved host, or any university host | not approved; refused before the request. No `www.aamc.org`, no `*.edu` page was retrieved in this phase |

## 9. P1 recommendations (analysis only, nothing implemented)

1. **A publishable organizer page needs an approved *organizer* host, not an
   approved *catalogue* host.** The fastest real record is one university host,
   verified by a human, approved for exactly one program page, then re-fetched
   once its server answers a plain client. Until then the catalogue is discovery
   only, which is the correct outcome but produces no user-visible opportunity.
2. **Robots client in the page reader.** Fetch and parse `robots.txt` per host,
   honor `Disallow`/`Crawl-delay`, and refuse automatically rather than relying on
   an operator's manual review — the current gap is documented in §8.
3. **Decode entity references in declared publisher names** (`&amp;`, `&#39;`)
   before they reach `normalizePublisherName`, so a correctly named organizer is
   not refused for a markup artefact. This tightens *matching*, not the rules:
   a host-only record must stay unavailable for curators (§2.3.5).
4. **Directory expansion should be a budgeted, resumable job.** Three links per
   catalogue from a twelve-link page is a heuristic cap, not a policy; a follow-up
   job per directory document, with its own rate limit, would reach the rest of a
   listing without changing the "directory is not an opportunity" rule.
5. **Interstitial refusal needs an operator-visible signal.** `research_jobs
  .last_error` records it today; a run summary field ("N hosts refused a machine
   check") would make the difference between "no data found" and "data withheld"
   legible in the product instead of in the logs.
6. **Publisher-trust provenance.** The approval lives in an environment variable;
   a small append-only record of *who* approved *which host for which organizer*
   and *when* would let the allowlist rotate without losing the audit trail the
   P0.3 revocation work established.
