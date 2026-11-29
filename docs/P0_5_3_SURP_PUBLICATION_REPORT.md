# P0.5.3 — SURP Operator-Approved Ownership & First Public Opportunity

**Status: COMPLETE.** One real public SURP opportunity now traverses the full
production path — official page → operator ownership confirmation → authority →
fact claims → projection → publication → public read model — and CanSUR stays
private. No approval scope was widened, no other domain was approved, AAMC is
unchanged, JASA stays disabled, no migration was added, no FACT_KEY was added, no
new public API field was added, and no deployment, commit or push was performed.

This report covers every item required by §8 of the brief. Personal contact
details that appear verbatim in a public page quote are redacted here (see
"Claims and evidence"); the stored claim/evidence retains the verbatim public
quote under the `quote_only` reuse policy.

---

## §7 — Success criterion

> Целевой результат — одна настоящая публичная SURP opportunity, которая проходит
> полный путь: Official page → operator ownership confirmation → authority → fact
> claims → projection → publication → public read model.

**Met.** The live run (4th successful run, captured in `/tmp/p053_live_check.json`)
produced exactly one public opportunity:

| Stage | SURP result |
| --- | --- |
| Official page | `https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program`, HTTP 200, no redirect |
| Operator ownership confirmation | `operator_approved_publisher_alias`, confirmed `true`, policy `operator-ownership-v1` |
| Authority | tier `official_primary`, rule `operator_confirmed_primary_page` |
| Fact claims | 6 claims, all `stated`, deterministic extraction |
| Projection | opportunity `2c500846-e627-471f-b6ac-dbc5a70cb69a`, type `research_program`, deadline `2027-01-15` |
| Publication | visibility `public`, rule `official_source_published`, reuse `quote_only` |
| Public read model | `organizerName: "Case Western Reserve University"`, visible to an unrelated reader |

CanSUR did **not** pass: it stays `run_private` (see "Status of SURP and CanSUR").
No other page, unit, center, partner, institution or domain gained anything.

---

## §1 — Operator approval: exact parameters

The approval is a single record in `APPROVED_PAGE_OWNERSHIP_CONFIRMATIONS`
([.env.example:104](../.env.example#L104)).
Exact matching fields and exact audit fields:

| Field | Value |
| --- | --- |
| `host` | `case.edu` (exact host) |
| `canonicalUrl` | `https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program` (exact page) |
| `declaredPublisher` | `Pharmacology \| School of Medicine \| Case Western Reserve University` (exact whole string) |
| `canonicalOrganizer` | `Case Western Reserve University` |
| Approval type / positive rule id | `operator_approved_publisher_alias` |
| Policy version | `operator-ownership-v1` |
| `scope` | "One page: the SURP program page at this exact canonical URL. No other Pharmacology page, no other CWRU unit, not the Cancer Center, CanSUR, University Hospitals or the Cleveland Clinic." |
| `rationale` | "The operator confirmed that the Department of Pharmacology name this page declares represents Case Western Reserve University, the organizer the case.edu host record already names." |
| `appliedAt` | `2026-11-06T00:00:00Z` |
| `approvalSource` | "Operator brief P0.5.3 §1, granted 2026-11-06" |

**Scope is one page.** The record confirms only that the Department of
Pharmacology name *this specific page* declares represents Case Western Reserve
University. It explicitly does not extend to: other Department of Pharmacology
pages; other CWRU subdivisions; the Case Comprehensive Cancer Center; CanSUR;
University Hospitals; the Cleveland Clinic; other universities; other domains or
subdomains.

The general host approval for `case.edu`
([.env.example:62](../.env.example#L62),
`APPROVED_PUBLISHER_DOMAINS`) is **unchanged**. The P0.5.2 publisher alias
([.env.example:76](../.env.example#L76),
`publisher-alias-v1`) is **unchanged**. The ownership confirmation is a separate,
narrower record consulted only after the host approval and alias already exist.

---

## §2 — Trust implementation

### Mechanism

New module
[artifacts/api-server/src/lib/provenance/operator-ownership.ts](../artifacts/api-server/src/lib/provenance/operator-ownership.ts)
implements the narrowest record in the provenance chain. Key guarantees, each
verified by code and test:

1. **All three exact fields must match the same record simultaneously.**
   `evaluateOperatorOwnership` (operator-ownership.ts:199) filters entries by
   exact normalized host, then finds the one entry whose `canonicalUrl` equals the
   exact page URL, then requires the normalized `declaredPublisher` to equal the
   page's declared publisher. Any mismatch refuses with a specific rule id.
2. **Canonical organizer must be CWRU and must equal the host record's organizer.**
   The decision refuses `operator_ownership_organizer_mismatch` unless
   `entry.canonicalOrganizer` equals `trust.entry.organizerKey` (the organizer the
   approved `case.edu` host record already names).
3. **Redirects refuse.** `exactPageUrl` (operator-ownership.ts:81) keeps the host
   literal and does **not** fold `www.` away; a page served from `www.case.edu` or
   any other URL is a different record and is refused
   (`operator_ownership_url_mismatch`). O5 exercises this.
4. **No suffix / wildcard / "ends with CWRU" matching.** Matching is exact-host,
   exact-URL, exact-whole-normalized-publisher-string. `parseOperatorOwnershipEntries`
   drops any record containing `*` in a matching field, any origin-only URL, any
   URL whose host is not the record's own host, and any unparseable list.
5. **No auto-trust of other CWRU subdivisions.** A confirmation names one page;
   CanSUR (Case Comprehensive Cancer Center) is refused. O2/O3/O4/O6 prove this.
6. **General host approval unchanged.** `publisher-trust.ts` was **not modified**
   in P0.5.3 (mtime 2026-11-05, P0.5.2). The ownership module reads trust; it never
   writes or widens it.
7. **Separate rule id and policy version.** Positive rule
   `operator_approved_publisher_alias`; policy `operator-ownership-v1`; six distinct
   refusal ids (`operator_ownership_not_configured`, `_host_mismatch`,
   `_url_mismatch`, `_publisher_mismatch`, `_publisher_untrusted`,
   `_organizer_mismatch`).
8. **Provenance / audit keeps the basis, scope, applied date and approval source.**
   `operatorOwnershipAudit` (operator-ownership.ts:270) writes `ruleId`,
   `policyVersion`, `confirmed`, `reason`, `decidedAt`, `host`, `canonicalUrl`,
   `declaredPublisher`, and the full `record` (scope, rationale, appliedAt,
   approvalSource, canonicalOrganizer, declaredPublisher, policyVersion) onto the
   existing `retrieved`, `role_assigned` and `visibility_changed` events' JSONB
   details — no new event type, no migration.

**Ownership prerequisite only.** The confirmation satisfies ownership and nothing
else. Publication date, cycle, relevance, per-fact support, publisher/source role
rules, terms, reuse policy and privacy are all still decided by the same code that
decides them for every other page. O8 proves every other precondition still blocks
publication when unmet.

**Page-declared identity is kept distinct from operator-confirmed ownership.**
`selfReferentialIdentity` is **not** faked: the live SURP page reports
`selfReferentialIdentity: false` (its JSON-LD organization node points away from
its serving host). The operator path is a separate signal
(`operatorConfirmedOwnership: true`); `deriveOwnershipSignals`
(publication.ts:253) only takes it when the page is self-canonical and declares a
publisher, and only when the host-bound verified path is unavailable. Claims are
**never** auto-promoted to `verified` because of the confirmation — all 6 SURP
claims remain `stated`.

### Wiring

- `authority.ts` — `deriveOfficialRoleClaims` / authority evaluation accept the
  operator-confirmed primary-program-page path (`operator_confirmed_primary_page`).
- `publication.ts` — `deriveOwnershipSignals` adds `operatorConfirmedOwnership`;
  `ownershipWithdrawn` revocation hook drops a source published on the confirmation
  when the record is withdrawn (publication-v2).
- `persist.ts` — records the `operatorOwnershipAudit` payload on `retrieved`,
  `role_assigned` and `visibility_changed`.
- `terms-reevaluation.ts` — re-evaluates ownership on terms change so a withdrawal
  is honored on the existing reevaluation path.
- `read-model.ts` — `loadOperatorOrganizerNames` presents the operator-confirmed
  organizer name on public read surfaces only (see §4).

### Changed files (P0.5.3)

Attribution confirmed by modification time (the git HEAD `d31edcb` predates the
provenance system, so most of these files are untracked from earlier uncommitted
phases; mtime distinguishes P0.5.3 work).

**New in P0.5.3:**
- `artifacts/api-server/src/lib/provenance/operator-ownership.ts` (2026-11-06)
- `artifacts/api-server/src/lib/provenance/operator-ownership.test.mjs` (2026-11-06)
- `artifacts/api-server/src/lib/case-western-ownership.integration.test.mjs` (O1–O12, 2026-11-06)
- `artifacts/api-server/src/routes/surp-ownership-http.integration.test.mjs` (S1–S8, 2026-11-10)

**Modified in P0.5.3:**
- `artifacts/api-server/src/lib/provenance/authority.ts` (2026-11-06)
- `artifacts/api-server/src/lib/provenance/publication.ts` (2026-11-06)
- `artifacts/api-server/src/lib/provenance/publication.test.mjs` (2026-11-06)
- `artifacts/api-server/src/lib/provenance/terms-reevaluation.ts` (2026-11-06)
- `artifacts/api-server/src/lib/provenance/read-model.ts` (2026-11-06)
- `artifacts/api-server/src/lib/research-engine/persist.ts` (2026-11-06)
- `artifacts/api-server/src/lib/domain.ts` (2026-11-06)
- `artifacts/api-server/src/lib/test/case-western-fixtures.mjs` (2026-11-06)
- `artifacts/api-server/src/lib/test/discovery-fixtures.mjs` (2026-11-06)
- `artifacts/api-server/scripts/live-source-check.mjs` (2026-11-10)
- `.env.example` (2026-11-06)
- `.github/workflows/ci.yml` (2026-11-10)

**Deliberately NOT modified:** `artifacts/api-server/src/lib/provenance/publisher-trust.ts`
(mtime 2026-11-05, P0.5.2) — the general host approval and alias logic are unchanged.

**Report added:** `docs/P0_5_3_SURP_PUBLICATION_REPORT.md` (this file).

No migration was added (migrations remain 0001–0008). No FACT_KEY was added. No new
public API field was added. The duplicate identity key is unchanged.

---

## §3 — SURP facts (live extraction)

Re-extracted and projected through the existing production pipeline using the
page's actual data and existing claims. Expected fact vs. result:

| Expected (§3) | Result | Carrier |
| --- | --- | --- |
| Organizer CWRU / Department of Pharmacology | Organizer presented as **Case Western Reserve University**; Department of Pharmacology appears in the title and the description quote | `organizerName` (public override); title; `description` claim |
| Programme: Summer Undergraduate Research Program | Present in title and description | title; `description` claim |
| Deadline January 15, 2027 | **Extracted**, normalized `2027-01-15`, qualifier `exact` | `deadline` claim → opportunity deadline |
| Programme dates May 24 – July 31, 2027 | **Unknown** — no start/end-date FACT_KEY or column in the current contract | left unknown (contract limitation) |
| Eligibility: rising juniors and seniors majoring in biomedical sciences | **Extracted** as two distinct facts | `eligibility.education` = "rising juniors and seniors"; `eligibility.fields` = "biomedical sciences" |
| Requirements: two recommendation/reference letters and transcript | **Extracted** as two distinct facts | `requirements.reference-letters` = "Two reference letters"; `requirements.transcripts` = "Transcripts" |
| Sponsor ASPET | Named on the page (second sentence of the intro) but **no admissible field carries it**; correctly **not** recorded as organizer | left unrepresented (contract limitation) |

Semantic separation honored: deadline, programme dates, requirements, organizer
and sponsor remain different facts. The deadline (`2027-01-15`) is never confused
with programme dates (unknown). ASPET is never the organizer. No cost or stipend
was invented — the page states none, so `costAmount`, `costCurrency`, `isFree` are
all `null`. SURP citizenship/foreign-national eligibility was **not** claimed: the
SURP page does not state it, so no `requirements.citizenship` claim exists for SURP
(contrast CanSUR, which does state it and stays private).

Per §3, fields the existing contract does not support are left **unknown** with the
limitation recorded (programme dates, sponsor, subdivision — see "Residual risks").

---

## §4 — User-facing display

Verified on the live public read model and real HTTP responses (no fixtures, no
substituted responses):

- **Card shows the university, not just the host.** Public list, detail and
  dashboard responses present `organizerName: "Case Western Reserve University"`.
  The stored `organizerName` and the duplicate identity key remain `case.edu`
  (unchanged, per §4 "Не меняй duplicate identity key"). `loadOperatorOrganizerNames`
  (read-model.ts) applies the operator-confirmed name only to public, active
  sources whose URL is in the confirmation list; private/owner views still show
  `case.edu`.
- **Department of Pharmacology as a subdivision/organizing unit, not an invented
  separate organization.** It appears in the page title and the description quote
  ("…the Department of Pharmacology has sponsored a Summer Undergraduate Research
  Program…"). There is no subdivision field in the current contract, so it is not
  fabricated as a separate organizer; the organizer is the university.
- **ASPET listed separately as sponsor.** Not possible under the current contract:
  there is no sponsor field, and the description claim is first-sentence-bounded so
  the ASPET sentence does not reach an admissible field. ASPET is therefore absent
  from the public card and is **never** the organizer (S2 asserts absence). Adding a
  sponsor field would require a new FACT_KEY/public field, which §9 forbids without
  separate approval. Recorded as a contract limitation.
- **Deadline shown as January 15, 2027.** Detail and dashboard return
  `deadline: "2027-01-15T23:59:59.999Z"`, `deadlineType: "exact"`.
- **Programme dates not confused with the deadline.** Programme dates are unknown
  (no field); the deadline is the only date presented.
- **Eligibility/requirements only from admissible claims.** Detail requirements are
  `reference letters` and `transcripts`; eligibility criteria are `unknown` (the
  projection writes the education row as `unknown` status with the stated value as
  explanation). No private claim reaches the card.
- **Evidence contains quotes and locators.** All 6 evidence rows are
  `source_supported` with verbatim quotes. Locators live on the claims
  (`charStart`/`charEnd`/`paragraph`/`selector`), asserted by O1/O12; the public
  evidence DTO has no locator field (contract limitation), so locators are preserved
  in the claim/audit layer rather than invented in the DTO.
- **Unknowns marked unknown.** Eligibility criteria `unknown`; programme dates,
  sponsor, cost, stipend, age, countries, languages all absent/null.

No new public API field was created and the duplicate identity key was not changed.

---

## §5 — CanSUR and other sources

- **CanSUR stays blocked.** Live: visibility `run_private`, authority `unknown` /
  `insufficient_signals`, **no** `visibility_changed` event. Ownership refused
  `operator_ownership_url_mismatch` (the confirmation names this host but not this
  page); publisher trust refused `approved_publisher_organizer_mismatch` (the host
  is approved for a different organizer than the page declares) → publication
  `publisher_not_trusted`. No publisher alias was created for the Case Comprehensive
  Cancer Center or its partners. CanSUR's authority is unchanged.
- **AAMC approval unchanged.** `students-residents.aamc.org=Association of American
  Medical Colleges` remains in `APPROVED_PUBLISHER_DOMAINS`; O7 proves the earlier
  approvals keep publishing on their own page-proven basis.
- **JASA stays the priority source but disabled.** `JASA_SOURCE` `enabled: false`,
  `termsStatus: "restricted"`, `JASA_INGESTION_APPROVED=false`. No scraping or
  ingestion enabled. `docs/JASA_PARTNERSHIP_REQUEST.md` preserved (unchanged).

---

## §6 — Testing

### The 12 mandatory integration tests (O1–O12)

All in
[artifacts/api-server/src/lib/case-western-ownership.integration.test.mjs](../artifacts/api-server/src/lib/case-western-ownership.integration.test.mjs),
run against the disposable PostgreSQL through the production pipeline:

| # | Brief requirement | Test |
| --- | --- | --- |
| 1 | Exact SURP page + exact declared publisher + approved alias pass the ownership prerequisite | **O1** — "the exact SURP page, its exact declared publisher and the confirmation publish one real opportunity" |
| 2 | Another page on `case.edu` gets nothing | **O2** — "another page on the same host, declaring the same publisher, gets nothing from the confirmation" |
| 3 | Another publisher on the same page gets nothing | **O3** — "the same page declaring any other publisher gets nothing, even one the host record trusts" |
| 4 | Another host gets nothing | **O4** — "the same publisher and path on any other host gets nothing" |
| 5 | Redirect outside the exact URL scope is blocked | **O5** — "a redirect away from the confirmed URL leaves the confirmation behind" |
| 6 | CanSUR stays private | **O6** — "CanSUR stays private with the confirmation in force, and its authority is unchanged" |
| 7 | AAMC and prior approvals keep working | **O7** — "the earlier approvals keep publishing on their own page-proven basis" |
| 8 | All other authority prerequisites still mandatory | **O8** — "the confirmation answers ownership only: every other precondition still blocks publication" |
| 9 | Revocation removes publication | **O9** — "withdrawing the confirmation takes the publication down, and only an operator re-approval restores it" |
| 10 | Re-fetch creates no duplicates and loses no audit history | **O10** — "re-fetching the same bytes creates no duplicate and loses no audit history" |
| 11 | Private claims never reach the public card | **O11** — "a private source's claims never reach the public card, and the public card shows only its own quote" |
| 12 | Historical claims and evidence preserved | **O12** — "a changed edition and a takedown keep every historical claim, quote and locator" |

### HTTP read-model suite (S1–S8)

All in
[artifacts/api-server/src/routes/surp-ownership-http.integration.test.mjs](../artifacts/api-server/src/routes/surp-ownership-http.integration.test.mjs),
using the real shipped router over a loopback HTTP server with real `fetch` (auth
substituted only at the Clerk boundary; no repository shortcut, no fake responses):

- **S1** — an unrelated reader finds one Case Western card in the catalog, named after the university.
- **S2** — the detail response carries the page's own quotes, its deadline and its unknowns (asserts ASPET absent, sponsor/startDate/endDate/programDates/stipendAmount fields absent, requirements `evidenceIds` empty with field-keyed quotes present).
- **S3** — the catalog's status, type and saved filters answer for the deadline and the eligibility the page supports.
- **S4** — matching the public card against a full profile keeps every unanswerable criterion unknown (`score: null`, `scoreStatus: "insufficient_data"`, matched `[Field]`, unknown `[Age, Country, Goal type, Language]`, blockers `[]`).
- **S5** — a reader may save and unsave the public card, and may not save the private one.
- **S6** — withdrawing the confirmation removes the card from every reader surface at once.
- **S7** — every reader surface answers for the admissible card and for nothing the private page stored.
- **S8** — the shipped app serves health and refuses every unauthenticated read of the Case card.

### Live HTTP verification (after the live fetch)

§6 requires verifying real HTTP endpoints after the live fetch. The live-check
script ran 17 real HTTP requests against the **live** rows (not fixtures) — see
"HTTP results" below. No fake responses, no production-pipeline substitution.

---

## Live fetch results

Controlled live fetch via
[artifacts/api-server/scripts/live-source-check.mjs](../artifacts/api-server/scripts/live-source-check.mjs)
through the production `official_web` adapter and pipeline.

### Robots re-check (before fetch)

`https://case.edu/robots.txt` re-fetched immediately before the run: HTTP 200,
12,548 bytes, 2 `User-agent: *` groups, 47 `Disallow`, 24 `Allow`, sitemaps only, no
`Crawl-delay`. Both target paths matched no disallow rule → **allowed**. No external
application portal or other university domain was visited: the SURP "Apply Now!"
link (`med-ed.case.edu`) and the CanSUR portal links (`cwru.infoready4.com`,
`case.edu`) were **not** queued (`queuedLinkCount: 0`).

### SURP

| Property | Value |
| --- | --- |
| Final URL | exact canonical URL (no redirect) |
| HTTP status / content type | 200 / `text/html` |
| Text length | 1442 |
| `publishedAt` | `2026-10-26T20:35:55.000Z` (origin `article_meta`) |
| `declaredPublisher` | `Pharmacology \| School of Medicine \| Case Western Reserve University` |
| `selfReferentialIdentity` | **false** (not faked) |
| `selfCanonical` | true |
| Document id | `e8f4d14b-d597-4b84-83cc-da6973a4a2f7` |
| Page kind / cycle | `program_page` / `current` |
| Content hash | `ab6fcae0a02f180763d61dfd119cfd5ef1102213bdc32b2e8a59193297a5b466` |
| Copy cluster | `cc_fad0af8f30c2289a1337ac65` |
| Opportunity id | `2c500846-e627-471f-b6ac-dbc5a70cb69a` |
| Source id | `c43c24a0-9cc3-4aad-911d-f21afb6e4ee3` |
| Visibility / authority / rule | `public` / `official_primary` / `operator_confirmed_primary_page` |
| Reuse policy | `quote_only` |
| Claims | 6, all `stated` |

Source events: `discovered` → `retrieved` → `role_assigned` → `visibility_changed`
(publication-v2, `official_source_published`, publisherTrust `approved_publisher_alias`,
`run_private` → `public`) → `independence_updated` (`independent`). The
`operatorOwnership` audit payload (rule `operator_approved_publisher_alias`, policy
`operator-ownership-v1`, confirmed `true`, full record with scope/rationale/appliedAt/
approvalSource) rides `retrieved`, `role_assigned` and `visibility_changed`.

### CanSUR

| Property | Value |
| --- | --- |
| Final URL | `https://case.edu/cancer/training-education/cansur` (no redirect) |
| HTTP status / content type | 200 / `text/html` |
| Text length | 7071 |
| `publishedAt` | `2026-11-02T18:44:35.000Z` |
| `declaredPublisher` | `Case Comprehensive Cancer Center \| School of Medicine \| Case Western Reserve University` |
| `selfReferentialIdentity` | false |
| Document id | `81336185-d9f9-4b32-aeb5-907925cc2b21` |
| Content hash | `9c3ef240b5af038d46403a592ecbdd7ccb63a296d05e9d24ca375c700bf98376` |
| Copy cluster | `cc_32cb91128fe303f40766893b` |
| Opportunity id | `6fdc2f5c-42e2-437b-a28a-8494912603fd` |
| Visibility / authority | **`run_private`** / `unknown` (`insufficient_signals`) |
| Ownership refusal | `operator_ownership_url_mismatch` (record null) |
| Trust refusal | `approved_publisher_organizer_mismatch` |
| Publication refusal | `publisher_not_trusted` |
| `visibility_changed` event | **none** |
| Claims | 8, all `stated` (private; never reach a public card) |

---

## Claims and evidence

All claims are `stated`, confidence `0.7`, method `deterministic_rule`, extractor
`deterministic-extract-2`. **None was promoted to `verified` by the operator
confirmation.** Locators are `text_span` with `charStart`/`charEnd`/`paragraph`.

> **Redaction note:** the SURP `requirements.reference-letters` quote contains a
> personal email address on the public page. It is redacted below as
> `[email redacted]`. The stored claim and evidence retain the verbatim public quote
> under `quote_only` reuse; only this report redacts the contact detail.

### SURP — 6 claims (public)

| factKey | originalValue | normalizedValue | quote | locator (start–end, ¶) |
| --- | --- | --- | --- | --- |
| `eligibility.education` | rising juniors and seniors | rising juniors and seniors | "This program is dedicated to rising juniors and seniors who major in biomedical sciences, including but not limited to chemistry, biology, biochemistry, biomedical engineering, and others." | 296–484, ¶2 |
| `eligibility.fields` | biomedical sciences | biomedical sciences | (same quote as above) | 296–484, ¶2 |
| `deadline` | Jan. 15th, 2027 | `2027-01-15` | "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027" | 914–976, ¶7 |
| `requirements.reference-letters` | Two reference letters | Two reference letters | "Two reference letters need to be sent directly to Dr. Marcin Golczak at [email redacted]" | 1036–1123, ¶5 |
| `requirements.transcripts` | Transcripts | Transcripts | "Transcripts must be mailed to:" | 1184–1214, ¶9 |
| `description` | For nearly 40 years, the Department of Pharmacology has sponsored a Summer Undergraduate Research Program (SURP) designed to introduce college students to basic laboratory research. | (same) | (same) | 0–181, ¶0 |

`deadline.valueJson`: `{ date: "2027-01-15", role: "application_deadline", qualifier: "exact" }`.

**Public evidence (detail DTO):** 6 rows, all `source_supported`, confidence 0.7,
fields `deadline`, `description`, `eligibility.education`, `eligibility.fields`,
`requirements.reference-letters`, `requirements.transcripts`, each with its verbatim
quote and `sourceUrl`. The reference-letters evidence quote carries the same personal
email (redacted here). The public evidence DTO has no locator field; locators are
preserved on the claims (O1/O12).

**Projected child rows:** requirements `reference letters` and `transcripts`,
`isMandatory: false`, `evidenceIds: []` (the projection writes child rows without
evidence links; the quotes reach the reader as field-keyed evidence instead).
Eligibility: `{ criterion: "eligibility", status: "unknown" }` and
`{ criterion: "education", status: "unknown", explanation: "rising juniors and seniors" }`.

### CanSUR — 8 claims (private, never public)

| factKey | originalValue | normalizedValue | locator (start–end, ¶) |
| --- | --- | --- | --- |
| `eligibility.education` | undergraduate students | undergraduate students | 348–484, ¶4 |
| `deadline` | January 15, 2027 | `2027-01-15` | 38–92, ¶1 |
| `requirements.transcripts` | A copy of your transcripts | A copy of your transcripts | 5018–5044, ¶95 |
| `requirements.reference-letters` | two references | two references | 5045–5136, ¶96 |
| `requirements.preferred-mentors` | ranked list of top five preferred mentors | (same) | 5138–5205, ¶97 |
| `requirements.essay-questions` | Responses to three application essay questions | (same) | 5206–5252, ¶98 |
| `requirements.citizenship` | U.S. citizens, or Permanent residents | U.S. citizens, or Permanent residents | 5353–5411, ¶101 |
| `description` | Launch Your Future in Cancer Research | (same) | 0–37, ¶0 |

These claims exist only on the private source. O11/S7 prove they never reach a
public card; an unrelated reader gets 404 for the CanSUR detail, match and save.

---

## Authority and publication decisions

### SURP (shadow policy run agrees with the real persisted decision)

- **Publisher trust:** `trusted: true`, state `verified`, rule `approved_publisher_alias`.
- **Operator ownership:** `confirmed: true`, rule `operator_approved_publisher_alias`,
  policy `operator-ownership-v1`, full record present.
- **Ownership signals:** `operatorConfirmedOwnership: true`; all page-self signals
  (`organizerDomainAllowlist`, `publisherMetadata`, `footerLegalEntity`,
  `bylineAffiliation`, `crossLinkFromPrimary`, `selfDeclaredPublisherIdentity`)
  `false` — the page does not prove its own identity, the operator confirms it.
- **Role claims:** `isPrimaryProgramPage: true`.
- **Cycle:** `current` ("The page references the current or upcoming program year.").
- **Authority:** tier `official_primary`, rule `operator_confirmed_primary_page`.
- **Publication:** visibility `public`, rule `official_source_published`, granted
  `true`; assumptions `relevanceEstablished: true`, `reusePolicy: quote_only`,
  `termsStatus: allowed`.

### CanSUR

- **Publisher trust:** `trusted: false`, state `ambiguous`, rule
  `approved_publisher_organizer_mismatch`.
- **Operator ownership:** `confirmed: false`, rule `operator_ownership_url_mismatch`,
  record `null`.
- **Ownership signals:** all `false`.
- **Role claims:** `isPrimaryProgramPage: false`.
- **Authority:** tier `unknown`, rule `insufficient_signals`.
- **Publication:** visibility `run_private`, rule `publisher_not_trusted`, granted
  `false`. No `visibility_changed` event was emitted.

The blocking rule ids for CanSUR are exact: ownership
`operator_ownership_url_mismatch`, trust `approved_publisher_organizer_mismatch`,
publication `publisher_not_trusted`. No check was weakened to publish it.

---

## Status of SURP and CanSUR

| | SURP | CanSUR |
| --- | --- | --- |
| Visibility | **public** | **run_private** |
| Authority | `official_primary` | `unknown` |
| Publication rule | `official_source_published` | `publisher_not_trusted` (blocked) |
| Ownership rule | `operator_approved_publisher_alias` (confirmed) | `operator_ownership_url_mismatch` (refused) |
| Public organizer name | Case Western Reserve University | not visible (owner view shows `case.edu`) |
| Visible to unrelated reader | yes | no (404 on detail/match/save) |
| Claims | 6 stated, public evidence | 8 stated, private only |

---

## HTTP results

17 real HTTP requests against the **live** rows via the shipped router (loopback,
real `fetch`; auth substituted only at the Clerk boundary). Reader = an unrelated
authorized user; owner = the run's user; anonymous = no auth.

| Method | Path | As | Status | Key result |
| --- | --- | --- | --- | --- |
| PUT | `/profile` | reader | 200 | profile saved |
| GET | `/opportunities?limit=50` | reader | 200 | count 1; holds public card; `organizerName` CWRU; no private card |
| GET | `/opportunities?limit=50&q=summer%20undergraduate%20research` | reader | 200 | count 1; search finds the public card |
| GET | `/opportunities/2c500846…` | reader | 200 | `organizerName` CWRU; deadline `2027-01-15T23:59:59.999Z`; 6 evidence; requirements reference letters + transcripts; eligibility unknown |
| GET | `/opportunities/2c500846…/match` | reader | 200 | `score: null`, `insufficient_data`, matched `[Field]`, unknown `[Age, Country, Goal type, Language]`, blockers `[]` |
| GET | `/opportunities?limit=50&status=open` | reader | 200 | holds public card (deadline filter via availability) |
| GET | `/opportunities?limit=50&status=verified` | reader | 200 | holds public card (eligibility status filter) |
| GET | `/dashboard` | reader | 200 | upcoming count 1; deadline card CWRU, `2027-01-15T23:59:59.999Z` |
| POST | `/opportunities/2c500846…/save` | reader | 200 | `{ saved: true }` |
| GET | `/saved` | reader | 200 | holds public card |
| DELETE | `/opportunities/2c500846…/save` | reader | 200 | `{ saved: false }` |
| GET | `/saved` | reader | 200 | no card after unsave |
| GET | `/opportunities/6fdc2f5c…` (CanSUR) | reader | 404 | Opportunity not found |
| GET | `/opportunities/6fdc2f5c…/match` | reader | 404 | Opportunity not found |
| POST | `/opportunities/6fdc2f5c…/save` | reader | 404 | Opportunity not found |
| GET | `/opportunities/6fdc2f5c…` (CanSUR) | owner | 200 | `organizerName` `case.edu`; 8 evidence (private owner view) |
| GET | `/opportunities?limit=50` | anonymous | 401 | Authentication required |

List, search, detail, evidence, matching, deadline/availability filter, eligibility
status filter, save/unsave all verified on real responses. The contract has no
dedicated deadline-range or eligibility query parameter; deadline filtering is
exercised through `status=open` + dashboard `upcomingDeadlines`, and eligibility
through `status=verified` + detail eligibility + match (contract limitation).

---

## §8 — Verification gates

Every gate was run as its own single-purpose command against the disposable
PostgreSQL (`opportunityai_test`, container `opportunityai-pg-test`, hardened guard
`REQUIRE_DB_TESTS=1 ALLOW_TEST_DB_RESET=1 TEST_EXPECTED_DB_NAME=opportunityai_test`).
Production was untouched.

| Gate | Result |
| --- | --- |
| Unit tests | **238 / 238** pass, 0 fail, 0 skip |
| PostgreSQL integration | **126 / 126** pass, 0 fail, 0 skip (13 files; includes O1–O12 and S1–S8) |
| Frontend unit tests | **4 / 4** pass |
| API typecheck (`tsc --noEmit`) | clean |
| API build (`build.mjs`) | clean (`dist/index.mjs` ~3.0 mb) |
| Frontend typecheck | clean |
| Frontend build (vite 7.3.7) | clean (1832 modules; `index-Vo_ARujN.js` 517.70 kB; pre-existing tooltip-sourcemap note + >500 kB chunk warning, unchanged) |
| Residue guard (`db-residue-check.mjs verify`) | **clean** — 21 watched tables, zero delta |
| Privacy / authority / revocation / reuse regressions | pass (within the 126; O6/O8/O9/O11/O12, S6/S7, plus the prior visibility/provenance/trust-revocation suites) |

CI floors updated in
[.github/workflows/ci.yml](../.github/workflows/ci.yml):
`MIN_UNIT_TESTS=238` (line 49), `MIN_DB_TESTS=126` (line 141). The DB gate requires
`tests == pass`, `fail == 0`, `skipped == 0`, and `tests >= MIN_DB_TESTS`, so deleted
or undiscovered tests fail the gate even if the rest pass.

The 13 integration files: `src/lib/{aamc-activation, case-western-activation,
case-western-ownership, fact-projection, isolation, provenance, trust-revocation,
visibility}.integration.test.mjs`, `src/lib/research-engine/queue.integration.test.mjs`,
`src/routes/{case-western-http, profile-http, surp-ownership-http,
visibility-http}.integration.test.mjs`.

### Live-check script defects found and fixed this phase

The live-check harness itself had three defects that were corrected so the live
verification is faithful (these are script fixes, not production-pipeline changes):
1. The shadow `detectPageKind` was fed a 300-char head (boilerplate → `null`),
   contradicting the real public decision; it now feeds the full classification text,
   matching production. Shadow and real decisions now agree.
2. The script imported the shipped router, whose modules use extensionless imports;
   it now registers `ts-extension-hooks.mjs` so `./auth` etc. resolve under Node ESM.
3. `cleanup()` ran inside `try` after the print, so a throw stranded rows; it now runs
   at the top of `finally`. Rows stranded by the earlier failed run were manually
   removed (only this run's rows); pre-existing 2026-11-04 rows were left untouched.

---

## NOT RUN and BLOCKED

### NOT RUN (intentional, per §9 and standing constraints)
- **Deployment, commit, push** — not performed (§9). All work remains uncommitted.
- **Phase 3** — not started (§9).
- **Migrations** — none created or applied; none applied to any permanent DB.
- **External application portals / other university domains** — not visited; the
  `med-ed.case.edu` and `cwru.infoready4.com` links were not queued or fetched.
- **JASA scraping/ingestion** — not enabled.
- **Production Secrets / environment** — not changed; only `.env.example` and the
  existing local configuration mechanism were used.
- **PostgreSQL containers, FreeLLMAPI, `/tmp/oa_pg_test_password`** — not touched
  (the test-role password reset was the separately authorized one-time operation,
  already complete; the credential file was not modified this phase).

### BLOCKED (left private with exact blocking rule ids)
- **CanSUR** — `run_private`. Ownership `operator_ownership_url_mismatch`; trust
  `approved_publisher_organizer_mismatch`; publication `publisher_not_trusted`.
  Requires a separate, page-specific operator approval to proceed; none was granted.
- **JASA** — `enabled: false`, `termsStatus: restricted`,
  `JASA_INGESTION_APPROVED=false`. Ingestion blocked pending partnership approval.
- **SURP programme dates / sponsor / subdivision** — not blocked by authority but
  **unknown by contract**: no FACT_KEY/column/public field exists. Left unknown per
  §3; adding them needs separate approval (§9).

---

## Residual risks and contract limitations

1. **ASPET sponsor absent from the public card.** ASPET is named on the page (second
   sentence of the intro) but the description claim is first-sentence-bounded and
   there is no sponsor FACT_KEY/field, so no admissible field carries it. It is
   correctly never the organizer. Representing it as a sponsor needs a new
   FACT_KEY/public field (forbidden without separate approval). S2 asserts absence.
2. **Programme dates (May 24 – July 31, 2027) unknown.** No start/end-date FACT_KEY
   or column. The page describes a "10-week program"; specific dates are not
   projected. Left unknown per §3.
3. **Department of Pharmacology has no subdivision field.** It appears in the title
   and description quote; the organizer is the university. Not fabricated as a
   separate organization.
4. **Public evidence DTO has no locator field.** Locators are preserved on claims
   and in the audit trail (O1/O12), not invented in the DTO.
5. **Requirements child rows carry `evidenceIds: []`.** The projection writes child
   rows without evidence links; the quotes reach the reader as field-keyed evidence.
   S2 asserts this rather than inventing links.
6. **No deadline-range / eligibility query parameter.** Deadline filtering is via
   `status=open` + dashboard upcoming deadlines; eligibility via `status=verified` +
   detail + match.
7. **Type `research_program` → Goal type unknown in matching.** Available weight 25
   (Field 20 + GoalType 5) < 40 → `insufficient_data`, `score: null`. This is honest
   (the contract does not map `research_program` to a goal type), not a defect.
8. **Personal email in a public quote.** The SURP reference-letters quote exposes a
   personal email on the public official page (`quote_only` reuse). Redacted in this
   report; the stored quote is verbatim. A future privacy pass may redact contact
   details in projected evidence — out of scope here (no FACT_KEY/field change).
9. **Robots not automated in the adapter.** Robots was re-checked manually before the
   fetch and both paths allowed; the adapter does not yet enforce robots
   automatically (pre-existing limitation, unchanged).
10. **Live text length 1442 vs fixture 1466.** The live page differs slightly from the
    fixture; the live run used the real bytes, and the shadow decision now agrees with
    the real persisted decision.
11. **Pre-existing 2026-11-04 residue.** 7 `agent_runs` + 13 `users` from the
    visibility-http suite predate this phase and were left untouched. The residue
    guard is delta-based, so they produce zero delta and do not affect the gate.
12. **Single-page approval is brittle by design.** Any redirect (including
    `www.case.edu`), any other page, any other publisher string, or any host change
    refuses the confirmation. This is the intended narrow scope, but it means a
    future canonical-URL change on the publisher's side would take the card down until
    an operator re-approves the new exact URL (O5/O9 behavior).

---

## §9 — Constraints honored

- Approval scope not widened; no other domain approved; AAMC approval unchanged;
  CanSUR not published; JASA not enabled.
- No FACT_KEYS added; no migrations created or applied; no migration applied to a
  permanent DB; only the disposable PostgreSQL with the hardened guard was used.
- PostgreSQL containers, FreeLLMAPI and `/tmp/oa_pg_test_password` not touched;
  production Secrets not changed.
- No deployment, commit or push; Phase 3 not started.
- Publisher trust and authority requirements were never disabled or weakened to
  publish; `selfReferentialIdentity` was not faked; page-declared identity and
  operator-confirmed ownership are kept distinct; claims were not auto-verified.
- HTTP tests used real responses through the shipped router, not repository
  shortcuts; robots was re-checked before fetch; no external portal or other
  university domain was visited; no claim was created from absent text; SSRF
  protection unchanged.

**Stopped after completion, awaiting the next operator permission.**