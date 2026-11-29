# MVP P0.3 — Trust, Security & Real Discovery Validation

Scope: the four P0 items of the P0.3 brief — audited publication **revocation**,
**publisher trust**, a **self-gating detail read model**, and **terms
reevaluation** for already published sources — plus the P1 analysis that was
requested without implementation. Existing architecture was not rewritten: every
change goes through the provenance modules, the single publication evaluator
(`publication-v2`), the Source Registry and the read model that P0.1/P0.2
already used. No new extraction system, no new reconciliation system, no
`FACT_KEYS` extension, no P2 change, no frontend change, no migration applied to
a permanent database, no deployment, no commit, no push.

Status: **§1–§4 complete and locally verified; §5 analysis delivered; the live
checks that need credentials were not run and are named in §8.**

| Gate | Result |
| --- | --- |
| Unit (`*.test.mjs`, no database) | `# tests 177 # pass 177 # fail 0 # skipped 0` (23 files) |
| PostgreSQL integration (disposable DB `opportunityai_test`) | `# tests 54 # pass 54 # fail 0 # skipped 0` — V1–V10, T1–T14, A–L, projection 1–12, isolation A–F |
| HTTP integration over a real socket | `# tests 8 # pass 8 # fail 0 # skipped 0` — H1–H8 |
| `tsc --noEmit` | clean |
| `node ./build.mjs` | clean |
| Real Tavily smoke test | **NOT RUN** — no `TAVILY_API_KEY` in this environment (§8) |
| Real Clerk session / browser flow | **NOT RUN** — no Clerk keys in this environment (§8) |

The disposable database was swept before the final run and holds no rows
(`opportunities`, `opportunity_sources`, `source_documents`, `fact_claims`,
`source_events`, `agent_runs`, `users` all `0`), so every number above comes from
a clean start and every suite left its own rows behind it.

---

## 1. Task grades

| Brief item | Grade | Evidence |
| --- | --- | --- |
| §1 Audited publication revocation | **PASS** | `revokeSourcePublication` + `reapproveSourcePublication` ([revocation.ts:99](../artifacts/api-server/src/lib/provenance/revocation.ts#L99), [:186](../artifacts/api-server/src/lib/provenance/revocation.ts#L186)); T1–T3, T11, H7 |
| §2 Publisher trust and domain allowlist | **PASS** for the rule; **PARTIAL** for real approvals | `publisher-trust-v1` ([publisher-trust.ts:85](../artifacts/api-server/src/lib/provenance/publisher-trust.ts#L85)); T6–T10, H8; no host is approved in this deployment (§3) |
| §3 Detail read model does not depend on a route pre-check | **PASS** | `getOpportunityDetail` gates itself ([domain.ts:322](../artifacts/api-server/src/lib/domain.ts#L322)); T12, provenance E, H1–H4, H7 |
| §4 Terms reevaluation of published sources | **PASS** | `evaluateSourcePublication` demotes on a policy-axis objection ([publication.ts:94](../artifacts/api-server/src/lib/provenance/publication.ts#L94), [:156](../artifacts/api-server/src/lib/provenance/publication.ts#L156)) + the sweep ([terms-reevaluation.ts:101](../artifacts/api-server/src/lib/provenance/terms-reevaluation.ts#L101)); T4, T13, T14 |
| §5 P1 analysis (four areas, no implementation) | **PASS** | §6 of this report |
| §6 Real checks | **PASS** for unit/PostgreSQL/HTTP/re-fetch/revocation/terms/direct-read/trust/no-leak; **NOT RUN** for Tavily and Clerk/browser | §7, §8 |

## 2. §1 — Revocation is a first-class, audited action that deletes nothing

Before P0.3 the publication evaluator could only *grant*. It can now also take a
source back, and the revocation is a separate audited fact rather than a silent
column write.

**Centralized mechanism.** One function, no route. `revokeSourcePublication`
locks the source row (`select … for update`), writes
`visibility → run_private` (the column default — the safe state is an existing
state, not a new enum value), records one event, and re-runs the claim→row
projection so facts that only that source supported are withdrawn from the
shared card. `revocation-v1`
([revocation-audit.ts:4](../artifacts/api-server/src/lib/provenance/revocation-audit.ts#L4))
owns the audit shape: `initiatedBy`, `reason`, `initiatedAt`,
`publicationAction: "revoked"`, `visibilityBefore/After`, `documentId`,
`ruleId`, `revocationPolicy`, `policy` (the publication policy version that was
in force). Migration `0007_phase2_8_publication_revocation.sql` widened the
`source_events` vocabulary with `publication_revoked` / `publication_reapproved`;
where it is not applied the same payload is written on a `visibility_changed`
event with `legacyPublicationEventFallback`, because losing the record is worse
than sharing a type (T11 proves the legacy spelling still holds a source down).

**Nothing is deleted.** T1 counts documents, claims, evidence, discoveries,
candidates, run links and the opportunity row before and after and asserts the
maps are `deepEqual`; the row survives with its description, only `deadline` and
friends move to `null` in `projection.cleared`.

**Reprocessing cannot restore it.** `persistSourcePage` reads the lock
([revocation.ts:49](../artifacts/api-server/src/lib/provenance/revocation.ts#L49))
before evaluating and passes `revoked` into the policy, so a re-fetch of a
revoked page returns `revocation_in_force` and keeps the row private however
well the page proves itself. Only an explicit operator re-approval
(`reapproveSourcePublication`) lifts the lock — and it publishes nothing by
itself; the source becomes public again only by passing the full policy on a
later check (T3).

**`restricted` / `unknown` at the next check.** A terms status of `restricted` or
`unknown` is a policy-side fact, so it demotes an already published source
(`terms_not_allowed`, T4). A terms status that was never stated (`null`) is not a
terms change and does not demote — otherwise one provider that stopped publishing
a terms page would unpublish the catalog. The same rule applies to a withdrawn
reuse policy and to a withdrawn publisher approval, and it is the sweep of §5
that reaches sources nobody re-fetches.

**Endpoint verification after revocation** — the part the brief asked to check
rather than assume, over HTTP in H7
([visibility-http.integration.test.mjs:462](../artifacts/api-server/src/routes/visibility-http.integration.test.mjs#L462)):

| Reader | list | search by title | search by prose | detail | evidence | save | derived reads |
| --- | --- | --- | --- | --- | --- | --- | --- |
| stranger, no bookmark | absent | absent | absent | 404 `{error:"Opportunity not found"}` | no `evidence` key in the body | 404, and no row created | `/match` 404 |
| user who saved it **while it was public** | present (own bookmark) | present | **absent** | 200 | `evidence: []`, `sources: []` | already saved | `deadline: null` |
| the run owner | present | present | present | 200 | their own fetch, unchanged | — | unchanged |

The saver row is the honest boundary of this design: a bookmark is the reader's
own data, and a revocation removes *publication*, not somebody's saved list. What
disappears for that reader is every entitlement publication had granted — the
excerpt prose, the evidence, the attributable source, the projected deadline —
because `savedByUserSql` makes the row addressable while `accessibleSourceCondition`
([read-model.ts:33](../artifacts/api-server/src/lib/provenance/read-model.ts#L33))
decides what may be read out of it. The bookmark row itself is left in place,
which is what "не удаляй историю" requires. Making a revoked card
disappear from a saved list too is a product decision, not a leak; it is listed
as a P1 recommendation in §6.

There is deliberately **no HTTP route for revocation**: the API has no operator
authentication, so an endpoint that could unpublish any source would be
reachable by every signed-in user. The mechanism is a library call for an
operator-credentialed context, documented at the call site.

## 3. §2 — Publisher identity is an operator fact, never a page fact

`publisher-trust-v1`
([publisher-trust.ts](../artifacts/api-server/src/lib/provenance/publisher-trust.ts))
answers one question: did a human confirm that this exact host belongs to the
organizer whose programme it publishes?

| Case | Rule id | Outcome |
| --- | --- | --- |
| exact host, no organizer bound | `approved_publisher_domain` | trusted, and the authority bar still applies (T9) |
| exact host bound with `host=Organizer`, page declares that organizer | `approved_publisher_domain` | trusted |
| host bound to another organizer | `approved_publisher_organizer_mismatch` | not trusted, state `ambiguous` |
| host bound to an organizer, page declares none | `approved_publisher_organizer_undeclared` | not trusted, state `ambiguous` |
| host has no record | `no_approved_publisher_record` | not trusted, state `unknown` |
| no allowlist configured at all | `allowlist_not_configured` | nothing is trusted, nothing publishes |
| host unreadable | `publisher_host_unreadable` | not trusted |

**A page cannot vouch for itself.** `evaluatePublisherTrust` takes only a host, a
declared publisher name and the operator's entries. It never reads a canonical
URL, JSON-LD `publisher`, `og:site_name`, a footer or a copyright line as a trust
input — those are exactly the signals a copycat page can copy. `organizerDomainAllowlist`,
which existed in the registry without being wired to anything, is now the
`host=organizer` binding above. H8 drives this over HTTP with a fixture page that
*does* carry all of those self-declarations and an `allowed` provider terms
status: it still ends `run_private` with `ruleId: "publisher_not_trusted"`,
404 for a stranger, and readable only inside the run that fetched it. Subdomain
semantics are asserted too: an approval for `example.org` does not cover
`blog.example.org` (`www.` is stripped; nothing else is implied).

**Parsing fails closed.** A wildcard, scheme, path, port, IP or empty label in
`APPROVED_PUBLISHER_DOMAINS` is dropped rather than guessed, so a malformed list
can only ever approve *less*, never more.

**No trusted domain was invented.** The variable is documented and left empty in
`.env.example`; this deployment has **zero** approved hosts, which means real
discovery currently publishes nothing at all — the safe state the brief asked
for. Hosts that were observed in earlier real runs and need a human decision
before they could ever be approved:

| Host as recorded | Normalized record an operator would have to verify | Where it came from |
| --- | --- | --- |
| `https://www.cur.org/resources-publications/student-resources/internship-and-research-opportunities` | `cur.org` | `attached_assets/Pasted--OPPORTUNITYAI-FINAL-IMPLEMENTATION-VERIFICATION-AND-PO_1793354760455.txt:14` — fetched and persisted in the Replit development database |
| `https://students-residents.aamc.org/phd-biomedical-science/summer-undergraduate-research-programs` | `students-residents.aamc.org`, a separate record from `aamc.org` | same file:15 |
| an NIH page, HTTP 403, never persisted | not named in the evidence | same file:16 |

None of these is approved here; none was verified by me. JASA stays out of the
list — Terms 8.2 is still in force and `JASA_INGESTION_APPROVED=false`, so it is
not a candidate for approval at all.

A read-only query gives an operator the pending list from any environment once
real discovery has run: distinct `opportunity_sources.domain` where the source is
`run_private` and its publisher is not in the allowlist.

## 4. §3 — The read model gates itself

`getOpportunityDetail` calls `isOpportunityVisible` internally and returns `null`
rather than an object when the caller has no claim on the row
([domain.ts:316-328](../artifacts/api-server/src/lib/domain.ts#L316)).
A route that forgets its pre-check, a script, or a later function that reuses the
reader all get the same answer. Every content query is gated in SQL —
`accessibleSourceCondition(userId)` = `visibility = 'public' OR ownerRunLinkExists(userId)`
— so a hidden source's text is never read into memory to be filtered out
afterwards. Card prose is read from the accessible published source's own document
through the `description` evidence record, never from `opportunities.description`,
which is the text whichever fetch happened to create the row.

T12 is the case the brief called out: one card carrying both a public source and
a `run_private` source from another user's run, read through
`getOpportunityDetail` **without** any route pre-check — the stranger gets the
public source's attribution and prose, and never the private source's title, URL,
document, quote or evidence. The reuse tiers are covered end to end in H1–H4
(`quote_only` serves the stored quote, `link_only` serves attribution with
`evidence: []` in both list and detail, and hidden prose is not even matchable by
`q`). H6 keeps discovery metadata (`PRIVATE_QUERY_*`, `PROVIDER_SNIPPET_*`) out of
every body. The API contract did not change: `lib/api-spec/openapi.yaml`, the zod
module and the generated client are untouched by this stage, and H2/H8 assert the
contract still exposes no `verified`/`approved`/`officiallyVerified` boolean.

## 5. §4 — A published source keeps being checked after it was published

Two paths, one policy, one audit shape.

**On the next check of that source.** `evaluateSourcePublication` now consults
every operator-owned axis before it lets a published row stay published
(`policyObjection`, [publication.ts:94](../artifacts/api-server/src/lib/provenance/publication.ts#L94)).
A page-side failure (authority, cycle, publication date) only holds the row as
it is, so one bad retrieval cannot unpublish anything; a policy-side failure
(terms, reuse policy, publisher trust, an in-force revocation) does demote, and
that is how a later terms change reaches a source that was allowed when it was
first fetched.

This closed a real hole found by T14, not a hypothetical one. Before the change
the rule chain returned at the first failure, so a source whose terms were never
stated (`null`, correctly a hold) never reached the publisher-trust axis — an
operator withdrawing an approval left the card published. The unit guard
"every policy axis" ([publication.test.mjs:106](../artifacts/api-server/src/lib/provenance/publication.test.mjs#L106))
pins that exact case, and V9 was reworded to state the rule it protects: page
noise never revokes a published source *while the operator's own facts still
hold*.

**For sources nobody re-fetches.** `reevaluatePublishedSourcePolicies`
([terms-reevaluation.ts:101](../artifacts/api-server/src/lib/provenance/terms-reevaluation.ts#L101)),
`terms-reevaluation-v1`: selects every `public` source, recovers its recorded
`sourceKey` from the discovery event, re-reads the terms status from the Source
Registry definition, resolves publisher trust from the operator's current
environment, reads the revocation lock, and feeds the *unchanged* page-side facts
back into the same evaluator. `apply: false` is the default and the dry run
returns the full item list — `termsStatusNow` against `termsStatusRecorded`, the
trust decision, the rule that would fire — so an operator analyses before
touching history, exactly as the brief demands. With `apply: true` each demotion
goes through `revokeSourcePublication`, so the audit trail of a sweep is
indistinguishable from an operator clicking the same thing by hand: one
`publication_revoked` event per source, `initiatedBy` naming the sweep, a reason
that quotes the new registry statement and the trust verdict. T13 proves the dry
run changes nothing and the applied run does; T14 proves a withdrawn approval
demotes both of a card's sources and that an unstated fact alone demotes nothing;
T13's second pass over an already-clean set demotes nothing.

The sweep is a library entry point with no scheduled caller yet: no route, no
cron, no automatic run against historical rows. That is a deliberate consequence
of the same instruction that made it dry-run by default, and the delivery
mechanism is listed in §6.

## 6. §5 P1 — analysis only, with precise recommendations

Nothing in this section was implemented. Each item states what the code does
today, then the smallest change that would fix it without touching the
architecture P0.1/P0.2 established.

### 6.1 Full page text in `opportunities.description`

Today: `persist.ts:219` writes `page.textContent.slice(0, 1_200).trim()` — the
first 1,200 characters of the retrieved page, not a provider snippet and not a
summary — and it is put on the row only on the INSERT path
(`persist.ts:359-362`), reached only when identity resolution created a new
opportunity (`persist.ts:355`). **There is no UPDATE of `description` anywhere**:
the only `update(opportunitiesTable)` is `fact-projection.ts:666`, `description`
is not a projection `TARGET` (`fact-projection.ts:291-305`) and is deliberately
listed as unprojected (`fact-projection.ts:326-329`). Consequences: a re-fetch
that resolves to an existing opportunity never refreshes the text; a revocation
never clears it; the column is a snapshot of whichever fetch happened to create
the row. The same string is mirrored per source into
`evidence_records.field = "description"` (`persist.ts:295-307`, `:421-423`), and
that per-source copy — not the row — is what the read model serves
(`read-model.ts:145-149`, `domain.ts:243-247`).

Recommendation, in cost order:
1. Leave the column alone and keep the read path authoritative (status quo).
   Correct today, but `description` remains a stale, ungoverned value.
2. Stop writing page text into it (title or empty string), making
   `evidence_records` the only prose carrier. Cheapest true fix: it removes the
   "whichever fetch won" accident. It requires two guards, because `q` matches
   `opportunities.description` (`domain.ts:441-445`) and `cardDescription` uses it
   as the no-policy-vocabulary fallback (`domain.ts:243-247`); both must keep the
   SQL-side gating they have now.
3. If full page text per source is wanted, `source_documents` already stores it
   versioned — no new table or column is needed, only a read decision. Note the
   column is not "full" text today either: 1,200 characters is a truncation, so
   "store the full page" and "keep the current card size" are different
   decisions and should be stated separately.

### 6.2 Cycle detection by year

Today: `authority.ts:314-330` — a rolling/`always open`/`year-round` phrase on the
page yields `"undated"`; otherwise every `\b(19|20)\d{2}\b` in
`title + first 8,000 characters` (`persist.ts:236-237`) is collected and the state
is `current` if that set contains this UTC year or next year, else `unknown`. It
is a four-digit-number test, not a date test: no month or day is read, and a page
that mentions a year in any other sense — "founded 2027", a past cohort's
archive, a reference list — reads as current. `unknown` then blocks publication
with `cycle_not_established` (`publication.ts:169`). `page-metadata.ts` and
`official-page.ts` hold no cycle logic at all. And `source_documents.cycle_state`
is write-once: it is set at insert (`repository.ts:382`, `:499`) and backfilled
only while it is still empty (`repository.ts:287`), so a document first decided
`unknown` is never re-decided even when a later fetch would say `current`.
"Older edition" is a separate mechanism — `versions.ts:34`
`isStaleDocumentVersion`, used at `persist.ts:508-515` and to skip extraction at
`persist.ts:741`.

Recommendation:
1. Store the evidence, not just the verdict: a `cycle_evidence` jsonb on
   `source_documents` (which years, which field) so an operator can audit a
   `current` claim. This is additive and does not change the gate.
2. Derive the verdict from the facts the pipeline already extracts. `deadline` is
   a real extracted fact (`claims.ts`); a future deadline is stronger evidence
   than a bare year token, and using it makes `cycle` and `deadline` agree
   instead of competing.
3. Scope the write-once rule to a document *version* rather than to the row, so a
   newer fetch of the same URL can establish a cycle the first fetch missed.
4. Keep `undated` publishable only with a freshness bound (a rolling programme
   still needs `publishedAt`, which the policy already requires).
   Constraint reminder: this must not become a way to widen the gate — loosening
   `authority` or `cycle` to raise card count is forbidden by the brief, so the
   first step is evidence, not a lower bar.

### 6.3 `org:*` claims

Today: **there is no `org:*` namespace.** `FACT_KEYS` (`claims.ts:75-96`) carries
`organizer.name` and `organizer.website`; `isFactKey` additionally admits
`requirements.*` (`claims.ts:98-100`). The only literal `org:` in the source tree
is a port string in a test (`publisher-trust.test.mjs:97`). Extraction
(`claims.ts:527-655`) emits only `deadline`, `cost.amount_total`, `cost.is_free`,
`application.url` and `description`, so `organizer.*` is *silently unused* rather
than rejected — validation would accept it (`claims.ts:355` rejects only keys
outside the vocabulary). On the projection side, `organizer.website` maps to
`organizer_website` (`fact-projection.ts:294`) while `organizer.name` is
deliberately not projected (`fact-projection.ts:329`) because ingestion sets
`organizerName: page.domain` (`persist.ts:221`, `:268`) and the organizer name is
part of the duplicate-identity key.

Recommendation:
1. Do not add `org:*` — it would extend `FACT_KEYS`, which this stage forbids,
   and it duplicates keys that already exist.
2. If the goal is a trustworthy organizer name, fill `organizer.name` from the
   publisher-trust decision that is already computed: `evaluatePublisherTrust`
   normalizes the page's declared publisher and compares it to the approved
   entry's `organizerKey` (`publisher-trust.ts:110-122`). A name that matches an
   operator-approved record is a fact with provenance; a name read off the page
   alone is not. No new extraction system is required.
3. If the goal is organization-level grouping, it already exists: publisher
   groups under `PUBLISHER_POLICY_VERSION` (`independence.ts:1`). Use it instead
   of a claim key.
4. Whatever is chosen, keep `organizer.name` out of the identity-key path, or
   move identity matching to an explicit `organizer_key` column first. Projecting
   a claim into a dedupe key would let one page move an opportunity between
   identities — the precise reason it is unprojected today.

### 6.4 Per-site reuse policy

Today: reuse policy is a column on the source row
(`opportunity_sources.reuse_policy`, `notNull().default("quote_only")`,
`lib/db/src/schema/opportunity-ai.ts:188`). It is **not** a provider property:
`SourceDefinition` has no `reusePolicy` field (`sources/types.ts:14-25`), registry
entries carry only `termsStatus` (`sources/tavily.ts:28`, `sources/jasa.ts:27`,
`sources/official-page.ts:23`), `registry.ts:20` gates ingestion on terms alone,
and the `source_registry` table has no reuse column
(`opportunity-ai.ts:498-514`). The worker never sets it — `job-runner.ts` only
echoes the stored value at `:531` — so **every production row is `quote_only`**
and `persist.ts:556` (`input.provenance?.reusePolicy ?? source.reusePolicy`) just
carries the default forward. Two hosts reached through one provider key cannot
differ today; the only way a non-default value enters is a caller passing
`provenance.reusePolicy`, which today only the test fixtures do
(`test/discovery-fixtures.mjs:100`).

Recommendation:
1. Model it where trust already lives — per publisher host, decided by an
   operator, not per search provider. The cheapest consistent shape is a second
   list parsed by the same fail-closed routine as
   `APPROVED_PUBLISHER_DOMAINS` (`publisher-trust.ts:42-69`), e.g.
   `PUBLISHER_REUSE_POLICIES=example.org:excerpt,cur.org:link_only`, resolved at
   the same call site and passed into the `reusePolicy` argument the evaluator
   already takes. No schema change, no new table, and it keeps the invariant
   "the operator decides, the page does not".
2. A durable per-host record instead would need a migration (a column on
   `source_registry` or a new per-host table). That must be justified first and
   may be applied only to a verified disposable PostgreSQL, per the standing
   constraint.
3. Keep the direction of failure: `REUSE_POLICIES` is validated in the policy
   (`publication.ts:8`, `:96`, `:166`) and an out-of-vocabulary value is a
   policy-side objection that demotes rather than publishes. A per-host
   misconfiguration must continue to mean less display, not more.

### 6.5 Local test database and fixture-row cleanup

Measured in this stage, not theorized. Before the final sweep the disposable
database held residue from one interrupted T14 run — 1 opportunity, 2 sources, 2
documents, 3 claims, 9 `source_events` — plus 36 stranded `agent_runs` and 36
`users`. After a full pass of every suite from a clean database, 12 `agent_runs`
(`goal = 'Projection'`) and 12 matching `users` (`proj_*_user`) remained, while
all content tables were back to zero.

Two causes, both known exactly:
1. `fact-projection.integration.test.mjs` — its `fixture()` returns the singular
   `userId`/`runId` (`:166-170`) while that suite's own `cleanup()` reads the
   plural `runIds`/`userIds` (`:103`, `:123-128`, `:132-135`), so those two tables
   are never cleaned. The shared fixture helper does not have this problem:
   `test/discovery-fixtures.mjs` takes arrays and deletes runs and users.
   Fix: pass `runIds: [ctx.runId], userIds: [ctx.userId]`, or make `fixture()`
   return plural keys. One line, no test semantics touched.
2. Deletion order. `fact_claims.document_id` carries an `ON DELETE RESTRICT`
   foreign key, so a fixture that recorded claims outside the opportunities it
   names strands `source_documents` and every delete after it. This was hit and
   fixed in the shared helper during this stage: claims are now deleted by
   document id before the documents themselves
   (`test/discovery-fixtures.mjs:209-217`).

Recommendation:
1. Fix the singular/plural mismatch above; it is the only systematic leak left.
2. Add a residue guard to the existing `test-db-guard.mjs` rather than a new
   harness: after `test:db`, assert the app tables are empty, so leftover rows
   fail the CI gate instead of accumulating silently between runs.
3. Keep one documented manual sweep for the container-resident database — the
   single transaction of `delete` statements used in this stage (content tables
   first, then `agent_events`/`candidate_discoveries`/`research_candidates`/
   `research_jobs`/`agent_runs`, `users` last) is enough and needs no new tooling.
4. Never point any of this at a permanent database. The disposable database is
   the only target the standing constraints allow.

## 7. Real checks performed

All PostgreSQL numbers come from one final pass over a freshly swept disposable
database (`opportunityai-pg-test`, `postgres:16-alpine`, `127.0.0.1:55432`, DB
`opportunityai_test`), run through the guard that refuses anything that is not a
declared disposable database (`REQUIRE_DB_TESTS=1`, so a single skip fails the
gate).

| Check the brief asked for | Where it runs | Result |
| --- | --- | --- |
| Unit tests | 23 non-integration `*.test.mjs` files | 177 pass / 0 fail / 0 skip |
| PostgreSQL integration | 5 suites | 54 pass / 0 fail / 0 skip |
| HTTP integration | H1–H8 on a real TCP socket with the production router | 8 pass / 0 fail / 0 skip |
| Re-fetch / reprocessing | V9, T3, H8's replay of the same page | pass — a re-fetch neither revokes nor republishes |
| Revocation | T1 (non-destructive + audit fields), T2 (idempotent, audit cannot be rewritten), T3 (no auto-restore), T11 (legacy vocabulary), H7 (every endpoint) | pass |
| Terms change | T4 (next check), T13/T14 (sweep, dry and applied), publication unit axes | pass |
| Direct read-model access, no route pre-check | T12, provenance E | pass |
| Unknown publisher / publisher outside the allowlist | T6 (no approval at all), T7 (exact host), T8 (organizer binding), H8 (both over HTTP) | pass |
| No private content leak | H1–H4, H6, H7, H8 with `assertNoSecrets`, T12 | pass |
| Typecheck | `tsc -p tsconfig.json --noEmit` | clean |
| Build | `node ./build.mjs` | clean |
| CI | `.github/workflows/ci.yml` globs every `*.integration.test.mjs`; floors `MIN_UNIT_TESTS=161`, `MIN_DB_TESTS=56` are below the current 177 and 62 | no CI change needed; the new T/H tests are picked up automatically — **the workflow itself was not executed** (no push) |

## 8. Not run, stated plainly

- **Real Tavily smoke test through the pipeline: NOT RUN.** No `TAVILY_API_KEY`
  exists in this environment: the process environment has no `TAVILY_*` variable,
  the repository has no `.env` file (only `.env.example` with the value empty),
  and the shell profile does not define one. The key lives in Replit Secrets for
  that deployment, and reaching it would mean working against the deployed
  environment, which §7 of the brief forbids. Nothing was faked in its place: the
  pipeline was exercised with the fixture page path the adapters produce
  (`extractPagePublicationSignals` over real markup, then `persistSourcePage`),
  including the full worker job in V10, but no live HTTP call to a provider was
  made.
- **Real Clerk session and browser flow: NOT RUN.** No `CLERK_SECRET_KEY` /
  `CLERK_PUBLISHABLE_KEY` here, and a locally minted JWT cannot be verified
  without them. The HTTP suite therefore reaches the router through a test
  process that sets `req.auth` under the brand symbol `@clerk/express` checks;
  H5 runs the **shipped** `app.ts` with no shim at all and shows that the same
  `x-test-user-id` header buys nothing there — 401 on `/opportunities`, on a
  published card and on a private one, and `/healthz` reporting `degraded` rather
  than pretending. That is the closest measurement available without a Clerk
  instance; it is not a substitute for one.
- **JASA: nothing ingested, by rule.** Terms 8.2 remains in force;
  `JASA_INGESTION_APPROVED=false`, and the registry keeps the provider
  `enabled: false` with `termsStatus: "restricted"`, so the pipeline still throws
  `terms_restricted` before any publication question arises (V10).

## 9. Constraints compliance

- No architecture rewrite: revocation, trust, reevaluation and the read-model
  gate all live in the existing `src/lib/provenance/` modules and call the
  existing evaluator; `persistSourcePage` remains the only publication writer.
- No P2 component changed, no frontend change, no new extraction or
  reconciliation system, no `FACT_KEYS` addition.
- No migration applied to a permanent database. `0007` was written in the earlier
  part of this stage, justified as the audit-vocabulary widening quoted in §2,
  and applied only to the disposable `opportunityai_test`; `publicationRevocationVocabularyReady`
  keeps the code correct with or without it (T11).
- No PostgreSQL container was created, changed, stopped or deleted; the existing
  `opportunityai-pg-test` was used, and `/tmp/oa_pg_test_password` is intact and
  still the secret used to connect. `freellmapi-freellmapi-1` was not touched.
- No deployment, no commit, no push; Phase 3 was not started.
- Only the disposable database holds rows, and after the final run it holds none:
  the residue a previously interrupted run had left (1 opportunity, 2 sources, 2
  documents, 3 claims, 9 events, plus 36 stranded runs and users) was removed by
  explicit `delete` statements inside a transaction, which is the evidence behind
  the cleanup recommendation in §6.
