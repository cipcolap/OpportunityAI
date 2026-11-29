# MVP P0.5.2 — SURP Publisher Alias, Fact Extraction & Discovery Completion

Date: 2026-11-05
Operator permission in force: one narrow publisher alias — exact host `case.edu`, exact
declared publisher `Pharmacology | School of Medicine | Case Western Reserve University`,
canonical organizer `Case Western Reserve University`, scope "publications of the Department
of Pharmacology, School of Medicine, on the exact host `case.edu`". Nothing else was approved.

## 0. Outcome

The pipeline now reads a real Case Western page almost completely, and it still refuses to
publish it. Both halves of that sentence are the result.

| | SURP (Department of Pharmacology) | CanSUR (Case Comprehensive Cancer Center) |
|---|---|---|
| live fetch | 200, `text/html`, 1 442 chars read | 200, `text/html`, 7 071 chars read |
| publisher trust | `approved_publisher_alias` — **the hold is gone** | `approved_publisher_organizer_mismatch` — held |
| page kind | `program_page` (was `application_portal` in P0.5.1) | `program_page` |
| cycle | `current` | `current` (was `undated` in P0.5.1) |
| deadline | claim `2027-01-15`, verbatim quote kept | claim `2027-01-15`, verbatim quote kept |
| stated claims | 6, all `stated` | 8, all `stated` |
| cost | none — the stipend is not a cost | none — the $5 000 stipend is not a cost |
| authority | `unknown` / `insufficient_signals` | `unknown` / `insufficient_signals` |
| publication | **BLOCKED — `authority_not_official`** | BLOCKED — `publisher_not_trusted` |
| visibility | `run_private` | `run_private` |
| unrelated reader | sees nothing (404 on every read) | sees nothing (404 on every read) |

**The phase target — "the first full, trustworthy, potentially public opportunity" — is not
met, and the rules were not loosened to chase it.** With the alias in force, SURP's first
objection moved one gate later: it is no longer the publisher but the ownership evidence the
page itself does not carry. §9 gives the exact reason; §13 gives what a follow-up would need
from the operator or from the publisher.

## 1. §1 — the publisher alias, and the exact scope it carries

### 1.1 Decision

A second, narrower operator record, consulted only *after* the existing host record:

```
APPROVED_PUBLISHER_ALIASES=[{"host":"case.edu",
 "declaredPublisher":"Pharmacology | School of Medicine | Case Western Reserve University",
 "canonicalOrganizer":"Case Western Reserve University",
 "scope":"Publications of the Department of Pharmacology, School of Medicine, on the exact host case.edu",
 "policyVersion":"publisher-alias-v1"}]
```

Recorded in `.env.example` with its rationale; production secrets untouched. JSON, not CSV,
because a declared publisher is a breadcrumb that can itself contain `=`, `,` and `|` — a list
that fails to parse approves nothing, which is the only safe failure mode. A CSV of
`host=publisher` pairs would have been ambiguous for exactly this string.

### 1.2 Where it is consulted — `publisher-trust.ts`

`evaluatePublisherTrust` keeps its existing order and the existing ruleIds. The alias is looked
up in one branch only: the host has an operator record naming an organizer, and the page
declares a different one (publisher-trust.ts:214-226). A match requires all three of

- `normalizeHostname(alias.host) === host` — the exact host, no suffix or parent/sibling domain;
- `normalizePublisherName(alias.declaredPublisher) === declaredKey` — the **whole** normalized
  declared-publisher string, so no suffix matching, no "ends with CWRU", no substring;
- `normalizePublisherName(alias.canonicalOrganizer) === organizerKey` — the alias must resolve
  to the organizer the host record *already* names.

New ruleId `approved_publisher_alias`; `PublisherTrustDecision.alias` carries the record that
decided it and is `null` whenever a host record alone decided, so every decision remains
attributable. `policyVersion` is `publisher-alias-v1` (`PUBLISHER_ALIAS_POLICY_VERSION`).

### 1.3 What the alias cannot do

It narrows; it never expands. It cannot approve a host (no host record → the existing
`no_approved_publisher_record` / `allowlist_not_configured` answers stand), cannot name an
organizer other than the one the host record carries, and is not consulted for a subdivision
that no entry lists. No new allowlist entries were added:
`APPROVED_PUBLISHER_DOMAINS` still holds exactly `students-residents.aamc.org=Association of
American Medical Colleges,case.edu=Case Western Reserve University`. Authority, publication and
reuse rules were not changed for this (§10 of `docs/P0_5_1_CWRU_REPAIR_REPORT.md` describes the
ownership requirement that still binds).

### 1.4 The seven required refusals, as tests

`src/lib/provenance/publisher-trust.test.mjs` — 24 tests, all passing. The seven the brief demands
are numbered in the file, exactly in that order:

1. *"the exact approved alias for the exact approved host is trusted"* — SURP's string on `case.edu`
   → trusted, ruleId `approved_publisher_alias`, `state: "verified"`, `alias` carries the record;
2. *"the organizer the host record names stays approved with an alias configured"* — plain `Case
   Western Reserve University` → still `approved_publisher_domain` with `alias: null`, so the alias
   cannot displace the pre-existing answer;
3. *"no other Case Western unit is approved by an alias written for one of them"* — seven declared
   strings refused with `approved_publisher_organizer_mismatch` and `alias: null`: another school
   (`Optometry | …`), an invented institute, a breadcrumb missing the university
   (`Paediatrics | School of Medicine`), the unit alone (`Pharmacology`), the university without the
   unit, the university name truncated by one character, and the exact string with an extra tail.
   That set is what proves there is no suffix, prefix, substring or "ends with CWRU" matching;
4. *"a sponsor, a partner or any other publisher on the approved host stays untrusted"* — including a
   page that declares nothing, which answers `approved_publisher_organizer_undeclared`;
5. *"CanSUR and the cancer center are not approved by the pharmacology alias"*;
6. *"the same publisher string on any other host is still an unapproved host"* —
   `no_approved_publisher_record`: an alias never carries a host that has no record;
7. *"neither a parent nor a sibling subdomain gains the alias"* — `medicine.case.edu`, `som.case.edu`,
   `med-ed.case.edu`, `www.medicine.case.edu`, `pharmacology.case.edu`, `case.education`,
   `notcase.edu` and `edu` all refused.

Three more cover the shape of the rule rather than its matches: *"an alias narrows its host record
and can never widen it"* (an alias naming a different organizer than the host record is inert), *"a
malformed alias list approves nothing, while a well-formed one survives normalization"*, and *"the
alias is read from the environment the operator configures it in"*. The pre-existing test *"www.case.edu
is the same record as case.edu, and that aliasing stops there"* still passes: the `www.` normalization
is the host matcher's old documented behaviour, unchanged here, and it is not an alias widening.

## 2. §2 — deadline extraction, the critical repair

Two defects, both real and both now closed.

**`splitSentences` broke at `Jan.`** The shipped splitter ended a sentence at any period, so
`Application Deadline Jan. 15th, 2027` produced a fragment with no date and the whole sentence was
lost before matching. `isAbbreviationPeriod` (claims.ts:452-460) now suppresses the break in three
narrow cases: a month abbreviation before a digit (`jan`…`dec`, `sep`/`sept`), an honorific or
corporate abbreviation before a capital (`dr`, `mr`, `mrs`, `ms`, `prof`, `rev`, `hon`, `st`, `jr`,
`sr`, `inc`, `ltd`, `vs`, `no`), and a single-letter initial before any letter — which is what keeps
`U.S. citizens` in one sentence. Anything else still breaks, including a period before a lowercase
letter or another period, so ordinary prose is unaffected.

**`DEADLINE_TRIGGER` could not see the phrasing pages actually use** Added (claims.ts:574-590):
`open until`, `accepted until`, `accepted through`, alongside the existing `deadline`,
`closing date`, `final date`, `last date`, `close|closes|closed`, `due`, `apply by`, `applying
by` and the `submit/send/receive/mail … by` window.

**Date normalization** `normalizeIsoDate` now accepts `Jan. 15th, 2027`, `January 15 2027`,
`15 January 2027`, `15th of January, 2027` and ISO forms, stripping ordinal suffixes and the
periods inside month abbreviations.

### 2.1 The four date roles

`DateRole = "application_deadline" | "application_opening" | "programme_start" |
"programme_end" | "other"` (claims.ts:570) and `roleOfDateWindow` decides by the words that
introduce the date: a deadline trigger wins, then programme end, programme start, then opening
(claims.ts:596-603). A date is only filed as a deadline inside a sentence with
`APPLICATION_CONTEXT` (applications / apply / admission / applicant / candidate / submission /
deadline / eligibility). Opening days, programme start and programme end have no fact key and stay
in the page's prose and source evidence — they are never re-labelled as deadlines.

### 2.2 A range contributes its end, not its start

`RANGE_TAIL` (claims.ts:594) detects `Nov. 1st, 2026 - Jan. 15th, 2027` and takes the tail of the
window, so the application-opening range yields `2027-01-15`. Asserted directly: no claim on
either Case page normalizes to `2026-11-01`.

### 2.3 What the two live pages actually produced

| page | quote (verbatim, from the served text) | originalValue | normalized | locator |
|---|---|---|---|---|
| SURP | `Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027` | `Jan. 15th, 2027` | `2027-01-15` | paragraph 7, chars 914–976 |
| CanSUR | `Applications for 2027 are open until January 15, 2027.` | `January 15, 2027` | `2027-01-15` | paragraph 1, chars 38–92 |

Both with `extractionMethod: deterministic_rule`, `extractorVersion: deterministic-extract-2`,
`locator.selector: "text_span"`, and `valueJson {date, role: "application_deadline",
qualifier: "exact"}`. Every claim keeps its quote, locator, original value, normalized date and
document version; the deadline is never dated by `retrievedAt`.

### 2.4 Ambiguity is left ambiguous

One deadline claim per document, or none. `normalizeIsoDate` runs over every candidate; if they do
not all resolve to the *same* day, the claim is stored with `claimStatus: "ambiguous"`,
`normalizedValue: null` and `valueJson {qualifier: "ambiguous", role: "application_deadline",
candidates: [...]}` — the candidates, not a pick (claims.ts:784-809). A fact that cannot be pinned
to a day never reaches the card: `projectOpportunityFactsLocked` takes only a normalized date, and
the unit tests *"a date that cannot be pinned to a day states no confirmed deadline"*, *"extraction
never invents a deadline from a season"*, *"no deadline is invented when the page states no date"*
and *"two different closing dates are reported as ambiguous, not as one deadline"* hold that line.
An ambiguous date is never promoted to a confirmed deadline.

### 2.5 Regression coverage

`claims.test.mjs` — 29 tests, all passing. The deadline group is
*"every phrasing the live pages use yields the same stated deadline"*, *"an acceptance range is due
on its last day, never on its first"*, *"only the application deadline is extracted, and the other
dates are not mistaken for it"*, *"abbreviations normalize only when a month stands there"* and the
four ambiguity cases above; the eligibility/requirement group is §3's five tests; the funding group
is §6's three. Both captured CWRU HTML fixtures
(`src/lib/test/fixtures/case-edu-surp.html`, `case-edu-cansur.html`) are replayed through the real
extractor, and the closed-vocabulary tests (*"the fact vocabulary is closed"*, *"extraction stays
inside the approved fact vocabulary"*) fail if a rule ever emits a key `FACT_KEYS` does not carry.

## 3. §3 — eligibility and requirements

Deterministic rules only, over keys the dictionary already has. `FACT_KEYS` is unchanged at 20
entries; the requirement facts use the `requirements.*` dynamic namespace the key validator
already permits (claims.ts:99). New rules: `ELIGIBILITY_TARGET`, `FIELD_OF_STUDY`,
`EDUCATION_LEVEL_HEAD`, `REQUIREMENT_RULES` (reference letters, transcripts, essay questions,
preferred mentors, citizenship) plus `splitLines` / `inRequirementList`, which lets a bullet list
carry its heading onto the items beneath it.

| page | fact key | value, as the page words it |
|---|---|---|
| SURP | `eligibility.education` | `rising juniors and seniors` |
| SURP | `eligibility.fields` | `biomedical sciences` |
| SURP | `requirements.reference-letters` | `Two reference letters` |
| SURP | `requirements.transcripts` | `Transcripts` |
| CanSUR | `eligibility.education` | `undergraduate students` |
| CanSUR | `requirements.citizenship` | `U.S. citizens, or Permanent residents` |
| CanSUR | `requirements.transcripts` | `A copy of your transcripts` |
| CanSUR | `requirements.reference-letters` | `two references` |
| CanSUR | `requirements.preferred-mentors` | `ranked list of top five preferred mentors` |
| CanSUR | `requirements.essay-questions` | `Responses to three application essay questions` |

CanSUR's citizenship rule is filed under `requirements.citizenship`, not
`eligibility.countries`: the page states a status requirement, not a list of eligible countries,
and turning "U.S. citizens, or Permanent residents" into a country list would be exactly the
inference about international eligibility the brief forbids. Its quote keeps the line break the
page serves (`U.S. citizens, or\nPermanent residents`) while `normalizedValue` is the joined
string. **Neither page produced an `eligibility.countries`, `eligibility.age_min`/`age_max` or
`eligibility.languages` claim, because neither states one** — those criteria remain `unknown` on
the card and in the match, which W10 asserts through HTTP.

Every claim carries a verbatim quote and a locator whose char span was checked against the stored
text: C10 asserts `textExcerpt.slice(charStart, charEnd) === quote` for each of the 14 claims on
the two pages. Where a rule cannot extract with confidence, the fact is left absent — the tests
pin the exact claim set per page, so a fact appearing without the page stating it is a failure, not
an improvement.

## 4. §4 — page kind (defect D9)

`detectPageKind` matched the phrase "application portal" (and `Apply Now`) anywhere in a page's
text, so a program page linking to its own portal was classified as the portal. Classification now
has to earn a role rather than mention one:

```ts
const PORTAL_PATH = /\/(?:apply|applications?|portal|login|log[- ]?in|signin|sign[- ]?in|register|submission)(?:[/?#]|$)/i;
const PORTAL_WORKFLOW = /\b(?:log\s+in|sign\s+in|create\s+(?:an|your)\s+account|username|password|
  submit\s+your\s+application|application\s+form|upload\s+(?:your|the|documents|transcript)|
  complete\s+(?:the|your)\s+application|application\s+status)\b/i;
const PROGRAM_SUBJECT = /\b(?:program(?:me)?|fellowship|internship|scholarship|summer\s+research)\b/i;
const PROGRAM_CONTENT = /\b(?:eligib\w+|deadline|stipend|who\s+(?:may|can)\s+apply|how\s+to\s+apply|
  application\s+(?:requirements|process|instructions)|program\s+(?:overview|description|dates|benefits|faq)|
  research\s+(?:projects|labs|experience|areas)|supports?\s+(?:\d+|undergraduate|graduate|student))\b/i;

function isSubstantiveProgramPage(text: string): boolean {
  return text.length >= 400 && PROGRAM_SUBJECT.test(text) && PROGRAM_CONTENT.test(text);
}
```

Order (`authority.ts:358-386`): worker classification (`directory` / `news` / `blog`) → `faq` →
`PORTAL_PATH` → `/news/` → `/blog/` → official PDF → `application_portal` **only if
`PORTAL_WORKFLOW` and not a substantive program page** → `program_page` if substantive → `null`. One CTA is not enough; a page that describes a program at length
keeps its description even when it links to its own apply button.

Tests: `authority.test.mjs` — 17 passing, including "a program page that names its own apply button
stays a program page", "one call to action states no workflow by itself", "a genuine portal is
still recognised, by its URL and by its login", "program prose is a role the page earns, not one a
link gives it". On the real bytes, both captured pages are stored as `program_page` (C10, W10 and
the live run agree). Authority rules were not weakened: `evaluateAuthority`,
`evaluateFactAuthority` and `hasPageLevelOwnership` are unchanged, and a reclassified page gains a
*description* of its role, not a grant — the SURP page is `program_page` **and** still private.

## 5. §5 — cycle detection (defect D10)

`detectCurrentCycle` matched the bare word "ongoing", so CanSUR's list item "contributing to
ongoing cancer studies" — a duty, not a schedule — undated the page. Rolling admissions is now
recognised only in an application context (`ROLLING_APPLICATIONS`, authority.ts): rolling
admissions/applications/review/basis, `admissions are rolling`, applications
`are|is|can be|will be` accepted|reviewed|considered `at any time|on a rolling basis|year-round|
continuously`, the active-voice equivalents, `year-round applications` and `always open`,
`no (fixed) deadline`. `undated` is therefore decided by what a page says about **its applications
and deadlines**, and the scan then falls through to the stated year: 2027 on a page fetched in 2026
is current.

Tests cover both directions: "a schedule word outside the application process does not undate a
program" (`ongoing cancer studies`, `continuing commitment`, `remains ongoing`) and "an application
process that is genuinely rolling is still undated" (five phrasings). CanSUR is now `current` —
which changes nothing about its visibility, because it is held one gate earlier.

## 6. §6 — funding is not cost

A cost fact is read only from a sentence that names a fee, tuition, charge or price, and **any
funding word in that sentence vetoes it** (`FUNDING_CONTEXT`: stipend, scholarship, fellowship,
award, grant, fund, allowance, salary, wage, paid, pay, payment, compensation, reimbursement,
waiver, receives). `cost.is_free` still requires the page's own free-of-charge statement
(`FREE_PATTERN`).

Consequence on the real data: CanSUR states "Students receive a $5,000 stipend for the program,
and housing and travel allowances are available for select appointees." The live run and the
fixture replay produce **zero** `cost.*` claims for it, and the card's `costAmount`,
`costCurrency` and `isFree` are all `null` — not `0` and not `true`. P0.5.1 stored this same
stipend as `cost.amount_total = 5000.00 USD`; that was a wrong fact, and it is now a test failure
if it returns (asserted in C1, C3, C10, W10).

The information is not lost: the sentence is in the stored page excerpt and reachable as source
evidence under `quote_only`. What is missing is a place to put a structured funding amount.

**Recommendation for the next schema-contract stage (not implemented here, no FACT_KEY added, no
migration created):** a funding amount with its own semantics — e.g. `funding.stipend_amount`,
`funding.stipend_currency`, `funding.stipend_period` (per-program / per-year / per-month),
`funding.covers` (housing, travel, tuition) — projected to additive nullable columns
(`funding_amount`, `funding_currency`, `funding_period`, `funding_covers`), with the same
quote/locator/version discipline the cost facts already use, and an explicit rule that funding and
cost never share a column. This needs operator permission because it extends `FACT_KEYS` and
changes the API contract.

## 7. §7 — organizer, host and sponsor (defect D4)

### 7.1 What is true today, on the live rows

Both Case opportunities are stored with `organizerName = "case.edu"` — the fetched host, not an
organization. `organizerWebsite` is `null`. SURP's sponsor, ASPET, and its organizer, the
Department of Pharmacology, exist only inside the page's own prose and its stored excerpt: no fact
key, no column, no API field. So the three roles the brief asks to separate are, in the shipped
contract, one field — and that field currently holds a hostname.

### 7.2 Why it was not simply rewritten

`organizerName` is part of the duplicate-identity key. It is written at ingestion
(`persist.ts`: `signals.organizerName = page.domain`, `normalizedOrganizer = normalizeIdentity(page.domain)`)
and matched in `dedupe.ts` `compareIdentity.sameOrganizer`, which decides `exact_duplicate`
vs `variant` vs `related`; `recordIdentityDecision` then stores that `normalizedOrganizer` as the
audit record of the merge. Replacing the host with `Case Western Reserve University` — or with the
department the alias names — would silently move existing opportunities between identities and
either split or merge rows that were decided under the old key. The brief requires a separate
architectural analysis before touching that key, so it was not touched. The `organizer.name` fact
key is also deliberately unprojected (`fact-projection.ts:329`, `UNPROJECTED_REASONS`) for exactly
this reason.

### 7.3 The compatible contract change this phase recommends

Additive and read-model only, so no re-keying, no migration and no identity semantics change:

1. **`organizer.displayName` (nullable, response-only).** Computed by the read model at request
   time from the operator record that decided publisher trust for the card's primary source —
   `APPROVED_PUBLISHER_DOMAINS`'s organizer, or the alias entry's `canonicalOrganizer` plus the
   page's own declared publisher. Nothing is written to `opportunities.organizer_name`; the
   identity key stays `case.edu`. A card whose source is `run_private` gets `null`, so an
   unapproved page can never acquire a display name.
2. **`organizer.host` (the domain, explicitly labelled as one).** Same value as today, but named
   for what it is, so the UI stops rendering a hostname inside an organization's slot.
3. **`organizer.sponsor` (nullable).** Populated only when a future `sponsor.name` fact key exists
   with a quote and locator; until then the field is absent, not guessed. ASPET appears in SURP's
   prose and would be the first real value.
4. **A `policyVersion` bump** on the identity record whenever the projected organizer changes, so
   an auditor can tell which rule merged which rows.

This needs the API-contract stage's approval (it changes generated schemas), and it is the honest
answer to D4 for now: recorded, specified, and not implemented by inventing fields in this phase.
Meanwhile the card keeps `organizerName = "case.edu"`, and W2/W10 assert it as a documented
limitation rather than pretending otherwise.

## 8. §8 — CanSUR, the cancer center and JASA: nothing new approved

The alias list contains one entry. `Case Comprehensive Cancer Center | School of Medicine | Case
Western Reserve University` is refused by the host record's organizer check
(`approved_publisher_organizer_mismatch`), and its page stays `run_private` and publishable to no
reader — proved on the real bytes in C3/C10, in the HTTP sweep W10, and in the live run. No alias
or domain record exists for University Hospitals or the Cleveland Clinic, and none was added.
A multi-institution consortium center is not assigned to one university: CanSUR names four
institutions in its own prose, which is why its declared publisher string is not CWRU's and cannot
be made to be by normalization.

JASA is unchanged, as required: `enabled: false`, `termsStatus: restricted`, ingestion gated on
`JASA_INGESTION_APPROVED` which is `false` in `.env.example`, and
`docs/JASA_PARTNERSHIP_REQUEST.md` is kept as the partnership draft. `jasa.test.mjs` still asserts
that even an `=true` environment cannot allow ingestion through
`isIngestionAllowed(JASA_SOURCE, …)`.

## 9. §9 — the real discovery, repeated

### 9.1 robots first

`https://case.edu/robots.txt` was re-fetched before any page request: `User-agent: *` with 47
`Disallow` rules and no `Crawl-delay`, `Allow`, `Sitemap` or `Request-rate` directive that applies
to us. Neither target path is disallowed:

- `/medicine/pharmacology/education-training/summer-undergraduate-research-program` — allowed
- `/cancer/training-education/cansur` — allowed

Exactly those two URLs were passed to `scripts/live-source-check.mjs`, the same bounded live check
used in P0.4/P0.5: approved-host guard before any socket, `MAX_PAGES=2`, the disposable-test
database guard (`opportunityai_test`, hardened), the real SSRF-safe `OfficialPageAdapter` and the
production `executeSourceJob` → `persistSourcePage` path. No other domain, no external application
portal, no queued link was followed (`refusedButQueued: []`, `queuedLinkCount: 0`), no machine
check bypassed, and every row the run created was deleted again. The run's own source job completed
with `jobError: null` and 6 run events.

### 9.2 What the production path decided

```
SURP    trust: approved_publisher_alias (verified)  →  publication: authority_not_official
        authority: unknown / insufficient_signals   →  visibility: run_private
        pageKind: program_page   cycle: current     publishedAt: 2026-10-26T20:35:55Z
        6 stated claims: eligibility.education, eligibility.fields, deadline,
        requirements.reference-letters, requirements.transcripts, description
CanSUR  trust: approved_publisher_organizer_mismatch →  publication: publisher_not_trusted
        authority: unknown / insufficient_signals   →  visibility: run_private
        pageKind: program_page   cycle: current     publishedAt: 2026-11-02T18:44:35Z
        8 stated claims: eligibility.education, deadline, requirements.{transcripts,
        reference-letters, preferred-mentors, essay-questions, citizenship}, description
```

Reader isolation, computed by the SQL visibility predicate for an unrelated user:
`visibleToUnrelatedReader: false` for both. Both cards carry `organizerName = "case.edu"` (§7).

### 9.3 The exact reason SURP is not published

`authority_not_official`, from `evaluateSourcePublication`, on the precondition
`deriveOwnershipSignals → organizerDomainAllowlist`. Ownership requires two independent halves:
an operator record for the serving host (the alias supplies this) **and** a page that binds its
declared publisher to that host — `signals.selfReferentialIdentity`, set only by an
`article:publisher` meta or a JSON-LD Organization `url`/`@id`/`sameAs` pointing back at
`case.edu`. The real SURP page declares its name in `og:site_name` and nothing else, so
`selfReferentialIdentity` is `false`, `deriveOfficialRoleClaims` returns
`{isPrimaryProgramPage: false, isOrganizerControlledSecondary: false}`, `evaluateAuthority`
answers `unknown / insufficient_signals` ("Ownership, relevance, or the current program cycle
cannot be established"), and publication stops there.

This is deliberate design, not an oversight: metadata a page writes about itself is forgeable by
any copycat, so the pipeline treats it as evidence about the document and never as ownership.
Per the operator's standing instruction, the rule was not loosened to produce a result. Two
honest ways to close it, both outside this phase's permission:

- **publisher side (preferred):** Case Western's Pharmacology page binds its own organization node
  to `https://case.edu/` (one `<script type="application/ld+json">` `"url"` field, or an
  `article:publisher` tag). Nothing in our code changes; the next re-fetch publishes it.
- **operator side:** treat the alias as sufficient ownership evidence for the exact
  host-plus-publisher pair. That is a change to `deriveOwnershipSignals`/`evaluateAuthority`, i.e.
  a deliberate weakening of the anti-forgery rule, and it needs a separate, explicit permission
  with its own threat-model review — it is not this phase's to grant.

The improvement this phase did produce is measurable: before it, SURP was refused at the publisher
gate with no prose, no cycle, no deadline, wrong page kind and no eligibility facts at all. Now
the publisher gate is passed by an operator record, every fact the page states is stored with its
quote, and the remaining objection is a single named page-side signal.

## 10. §10 — HTTP and user-facing verification

New test `W10` in `src/routes/case-western-http.integration.test.mjs` (10 tests in that file, all
passing) replays the two **captured live pages at their real URLs** through the shipped Express
router with the alias in force, alongside one admissible `case.edu` card built from the fixture
that supplies the host-binding SURP's page does not, and sweeps every read the brief lists:

| read | admissible card | live SURP (alias in force) | live CanSUR |
|---|---|---|---|
| `GET /opportunities` | present | absent | absent |
| search by its own title | present | absent | absent |
| search by stored prose (`"rising juniors and seniors"`) | — | absent | absent |
| `GET /opportunities/:id` (detail) | 200 | 404 | 404 |
| evidence inside detail | ≥1 entry, every one pointing at the single source URL, at least one carrying the page's own words | unreachable | unreachable |
| `GET /opportunities/:id/match` | 200, `insufficient_data`, unknowns `Age, Country, Field, Goal type, Language` | 404 | 404 |
| `POST /opportunities/:id/save` | `{saved:true}` | 404, no row written | 404 |
| `GET /saved`, `savedOnly=true`, `DELETE …/save` | full round trip, no residue | n/a | n/a |
| deadline view `GET /dashboard` | `upcomingDeadlines` includes the card | not included | not included |
| eligibility filter `status=verified` | excluded (criteria are unknown) | — | — |
| availability filter `status=open` | included, still `eligibilityStatus: "unknown"` | — | — |
| run owner's detail | 200 | 200, `deadline: null` | 200, `deadline: null` |
| stored document claims | — | 1 deadline (`2027-01-15`) + eligibility + requirements, 0 cost | same shape, 8 claims |

Unknowns are represented as unknowns everywhere: `costAmount`/`isFree` stay `null` for a page that
states a $5 000 stipend, `countries` is `[]` for a page that states no country rule, and no
`verified`/`approved`/`isVerified` boolean is exposed anywhere in the body.

**§10 contract gap found, and not worked around:** the shipped
`ListOpportunitiesQueryParams` (`lib/api-zod/src/generated/api.ts:266-272`) accepts only `q`,
`type`, `status`, `savedOnly`, `limit`, `offset`. There is **no deadline filter and no eligibility
filter** in the catalog API — a request carrying `deadlineBefore`, `eligibilityStatus` or
`minStipend` answers 200 with exactly the same items as without them (W10 asserts this equality).
The only server-side deadline surfacing is `GET /dashboard`'s `upcomingDeadlines`, and the only
eligibility-shaped filter is `status=verified|unverified`, which is really availability. A date
range or a criterion cannot be asked of the catalog at all. That additive contract change belongs
with §7's display fields and §6's funding fields in the next API/schema phase.

W10's positive half uses the fixture card because the live SURP is not publishable; fixtures are
not presented as live evidence (§11 of the brief), and the live pages are asserted only for what
the live run also showed. The 401 unauthenticated guard (W8) and the duplicate re-read guard (W9)
are unchanged and still pass.

## 11. Database changes

None. No migration was created and none was applied, to any database. No schema object changed:
`lib/db/src/schema/*` is untouched by this phase, and the alias arrives as configuration, not as a
column. All writes happened in the disposable test database `opportunityai_test` (container
`opportunityai-pg-test`, `127.0.0.1:55432`, guarded by `src/lib/test-db-guard.mjs` which refuses
any name that is not the expected test database).

Residue gate: `scripts/db-residue-check.mjs snapshot` before the suite, `verify` after — **no
fixture residue, 21 watched tables compared.** The live check deleted its own two opportunities,
sources, documents, claims, candidates, discoveries, jobs, events, runs and users, which is also
what the residue run re-proves. The only database-side change worth naming is behavioral: the rows
the pipeline writes now include abbreviation-correct deadlines, `program_page` classifications,
`current` cycles for both pages and no funding-shaped cost claims — all exercised through
`extractDeterministicClaims` → `validateClaimCandidate` → `persistClaimsForDocument` →
`projectOpportunityFactsLocked`, never by hand-inserting rows.

## 12. Tests and results

Every count below is the real TAP summary from this phase, not an estimate.

| gate | command | result |
|---|---|---|
| unit suite | `node --test --test-reporter=tap $(find src -name '*.test.mjs' ! -name '*.integration.test.mjs')` | **223 tests, 223 pass, 0 fail, 0 skipped** |
| ├ publisher trust (§1) | `src/lib/provenance/publisher-trust.test.mjs` | 24 |
| ├ claims / deadline / eligibility (§2, §3, §6) | `src/lib/provenance/claims.test.mjs` | 29 |
| └ authority: page kind + cycle (§4, §5) | `src/lib/provenance/authority.test.mjs` | 17 |
| PostgreSQL integration | `node --test --test-reporter=tap --test-concurrency=1 $(find src -name '*.integration.test.mjs')` | **106 tests, 106 pass, 0 fail, 0 skipped** (11 files) |
| ├ Case Western activation, incl. live-byte replay + alias | `src/lib/case-western-activation.integration.test.mjs` (C1–C11) | 11 |
| └ Case Western HTTP read model, incl. the §10 sweep | `src/routes/case-western-http.integration.test.mjs` (W1–W10) | 10 |
| typecheck | `npx tsc -p tsconfig.json --noEmit` | clean, exit 0 |
| API build | `node ./build.mjs` | built, exit 0 |
| frontend build | `PORT=8080 BASE_PATH=/ npx vite build` | built — 1 832 modules, 517.70 kB JS, 110.30 kB CSS |
| DB residue guard | `scripts/db-residue-check.mjs snapshot` → suite → `verify` | clean, 21 tables |
| CI floors | `.github/workflows/ci.yml` | `MIN_UNIT_TESTS=223`, `MIN_DB_TESTS=106` (raised with the suites, never lowered) |

Privacy, authority, publication and reuse regressions all still pass inside those counts, by the
suites that own them: revocation and the terms sweep (`T1`–`T14`), publication and visibility over
the read model (`V1`–`V10`), the HTTP provenance surface including revocation and the
self-vouching page refusal (`H1`–`H8`), profile HTTP (`PR1`–`PR6`), fact projection (the numbered
1–12 suite), the worker/queue/lease cases, the AAMC activation path (`A1`–`A7`) and Case Western
(`C1`–`C11`, `W1`–`W10`). No change to AAMC approval, no domain added, no policy relaxed.

Fixtures are not counted as live discovery: the only live evidence is §9's `live-source-check`
run over the two approved URLs, and its outputs are the ones quoted in §9.2.

## 13. NOT RUN and BLOCKED

**NOT RUN**
- Browser/UI verification of the reader-facing app. No card was produced by this phase for a human
  to look at; `vite build` proves the frontend compiles, not that a SURP card renders.
- Any deployment, publish or hosting step; `pnpm dev`/`pnpm start` against a real environment.
- Tavily/`official_web` provider live search (no new credentials touched; the discovery path was
  exercised through the production worker with the two operator-approved URLs, as §9 describes).
- Migrations, in either direction — none were created, so none were applied or rolled back.
- `git commit`, `git push`, tag or PR. Everything in this report is uncommitted working-tree work.
- FreeLLMAPI, production secrets, `.env` values and the PostgreSQL containers: not read, not
  modified, not restarted. The disposable container stayed up; its password was read from
  `/tmp/oa_pg_test_password` by the test harness and never printed.

**BLOCKED**
- **Publishing SURP as the first public opportunity** — gate `authority_not_official`, missing
  signal `selfReferentialIdentity` on the served page. §9.3 states the two ways to close it and who
  must authorize each. Rules were not weakened to produce a card.
- **Surfacing the facts that were extracted** — the deadline, eligibility and requirement claims
  are stored and correct, but `projectOpportunityFactsLocked` suppresses facts from a non-public
  source, so a private source's card shows `deadline: null` even to its owner (asserted in W10).
  This lifts the moment the ownership signal appears; nothing else stands between the extraction
  and a real card.
- **Organizer/host/sponsor separation and the funding amount and deadline/eligibility filters** —
  each needs an API/schema-contract decision (§7.3, §6, §10) that this phase may not make unilaterally.
- **CanSUR publication** — blocked by design and by the operator's explicit instruction.

## 14. Residual architectural limitations, honestly listed

1. **Ownership needs a page-side binding the web often omits.** `selfReferentialIdentity` is the
   only non-forgeable ownership signal a page can offer, and Drupal-era university pages rarely emit
   it. With the alias, the trust gate is passable by an operator alone; the authority gate is not
   passable by us at all. Consider documenting this for publishers as an onboarding requirement.
2. **`organizerName` doubles as hostname and identity key.** §7.3 is the proposal; until it lands,
   the UI shows a domain where an organization's name belongs, and an organizer rename would be an
   identity migration.
3. **No funding semantics.** A stipend, an award and a travel allowance are all stored as prose and
   invisible to filters. §6's recommendation is the smallest honest version.
4. **The catalog cannot be filtered by date or criterion** (§10), so even a published SURP could not
   be listed as "research programs closing before June 2027".
5. **`isSubstantiveProgramPage` needs ≥400 characters.** A genuinely thin program page that states
   its whole case in three sentences can still be classified by its path alone. Acceptable, but it
   is a threshold, not a law.
6. **The `requirements.*` namespace is open-ended.** A page that states many rules yields many keys
   (`requirements.preferred-mentors`, `requirements.essay-questions`, …), which is what the brief
   asked for but makes the projected `requirements` array's shape page-dependent. A naming
   convention or a closed sub-vocabulary is a later contract question.
7. **The adapter has no robots client.** robots compliance for §9 was verified by a separate,
   reviewed fetch before the run, not by the worker; the live check's page budget is what keeps the
   fetch bounded. Automating robots in the adapter is still open from P0.4.
8. **`candidate_persisted` run-event metadata has no `publisherTrust` key.** The decision is on the
   `visibility_changed` source event and recomputable from config, but an operator reading only run
   events sees `publicationRule` without the trust rule that produced it. C11 asserts the pair
   today; adding the key is an additive observability change.

## 15. Constraint compliance

| constraint | status |
|---|---|
| no new FACT_KEYS | kept — `FACT_KEYS` unchanged at 20; requirements use the existing dynamic namespace |
| no loosening of authority / privacy / publication / reuse | kept — `evaluateAuthority`, `evaluateSourcePublication`, `cardProseTierFor` and the SQL visibility predicates are untouched; SURP stayed private rather than being published |
| no new domain approvals | kept — `APPROVED_PUBLISHER_DOMAINS` holds the same two hosts; the alias reuses the existing `case.edu` record |
| no approval of CanSUR or Case CCC | kept — refused in C3, C10, W5, W6, W10 and in the live run |
| AAMC approval unchanged | kept — `A1`–`A7` pass unchanged |
| JASA ingestion not enabled | kept — `enabled: false`, `termsStatus: restricted`, `JASA_INGESTION_APPROVED=false` |
| no migration without separate approval | kept — none created |
| no migration applied to a persistent DB | kept — none applied anywhere |
| disposable PostgreSQL with the hardened guard only | kept — `opportunityai_test`, `evaluateTestDatabase` + `assertConnectedDatabaseMatches` on every run |
| PostgreSQL containers untouched | kept — `opportunityai-pg-test` left as found; no container created, stopped or removed |
| FreeLLMAPI and `/tmp/oa_pg_test_password` untouched | kept — the password file was read into connection strings only and never printed |
| production Secrets unchanged | kept — nothing outside `.env.example` and the working tree was modified |
| no deployment, commit or push | kept — working tree only; see §13 |
| Phase 3 not started | kept — this report is the end of P0.5.2 |

Personal data: the live SURP page states a public-contact address of a university employee in one of
its sentences, and that address appears in an extracted quote. It is redacted from every artifact
kept outside the repository and is deliberately not reproduced in this report.

---

**Stopped here, as instructed.** P0.5.2 is complete: the alias is in place and proved in both
directions, deadline/eligibility/requirement extraction is repaired against the real bytes, page
kind and cycle are fixed, funding is no longer mistaken for cost, and the full HTTP surface is
verified. The first public opportunity is not published, for one named reason
(`authority_not_official`: the page does not bind its publisher identity to `case.edu`), and the
two routes to fixing it — a publisher-side metadata change, or an explicit operator decision on the
anti-forgery rule — both need permission that this phase was not given. Awaiting the next
instruction.
