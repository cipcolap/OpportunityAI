import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { and, asc, eq, inArray } from "drizzle-orm";

register("./test/ts-extension-hooks.mjs", import.meta.url);

import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import { assertNoSecrets } from "./test/http-api.mjs";
import { declaringPageHtml } from "./test/publication-fixture.mjs";
import {
  NOW,
  cleanup,
  makeRun,
  seedUser,
  setApprovedPageOwnership,
  setApprovedPublisherAliases,
  setApprovedPublisherDomains,
} from "./test/discovery-fixtures.mjs";
import {
  ASPET,
  CWRU_ALIAS_LIST,
  CWRU_APPROVAL,
  CWRU_HOST,
  CWRU_ORGANIZER,
  CWRU_OWNERSHIP_LIST,
  CWRU_SURP_OWNERSHIP,
  LIVE_CANSUR_SITE_NAME,
  LIVE_CANSUR_URL,
  LIVE_SURP_PUBLISHED_AT,
  LIVE_SURP_PUBLISHED_AT_DECLARED,
  LIVE_SURP_SITE_NAME,
  LIVE_SURP_TITLE,
  LIVE_SURP_URL,
  caseProgramText,
  caseServedPageHtml,
} from "./test/case-western-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

/**
 * P0.5.3 §6 — the operator's ownership confirmation for one exact page, exercised
 * through the real worker path: `executeSourceJob` → the Official Page adapter →
 * publisher trust → operator ownership → authority → claims → projection → the
 * central publication policy → visibility → the read model a stranger gets.
 *
 * O1 replays the bytes the live SURP page served. O2–O5 take one matching field
 * away at a time — the page, the publisher, the host, the URL the fetch ended at —
 * and each refusal is asserted by its own rule id. O6 keeps CanSUR private with
 * the confirmation in force. O7 keeps the earlier approvals working on their own
 * page-proven basis. O8 breaks one non-ownership precondition at a time while the
 * confirmation still says yes. O9 withdraws the confirmation and follows the row
 * down, through the lock, and back up on an operator's re-approval. O10 re-fetches
 * the same bytes, O11 reads both pages as an unrelated user, and O12 changes the
 * edition and then takes the page down, asserting that nothing historical is lost.
 *
 * This file carries its own harness rather than importing the P0.5.2 one because
 * it has to model a redirect: `fetchReadablePage` reports the URL it *ended* at
 * and derives every signal from that URL, so the stub below does the same.
 */
async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("./domain.ts"),
    import("./research-engine/persist.ts"),
    import("./research-engine/job-runner.ts"),
    import("./research-engine/queue.ts"),
    import("./sources/candidate.ts"),
    import("./provenance/read-model.ts"),
    import("./provenance/repository.ts"),
    import("./provenance/operator-ownership.ts"),
    import("./provenance/authority.ts"),
    import("./provenance/revocation.ts"),
    import("./provenance/terms-reevaluation.ts"),
    import("./sources/page-metadata.ts"),
    import("./sources/official-page.ts"),
    import("./sources/registry.ts"),
    import("./sources/types.ts"),
    import("./research-source.ts"),
    import("./provenance/publication.ts"),
    import("./provenance/publisher-trust.ts"),
    import("./provenance/revocation-audit.ts"),
    import("./dedupe.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

/** The record the operator approved on 2026-11-04, unchanged by this phase. */
const AAMC_HOST = "students-residents.aamc.org";
const AAMC_ORGANIZER = "Association of American Medical Colleges";
const AAMC_APPROVAL = `${AAMC_HOST}=${AAMC_ORGANIZER}`;
/** The shipped allowlist, exactly as `.env.example` carries it: both records, neither widened. */
const SHIPPED_APPROVAL = `${AAMC_APPROVAL},${CWRU_APPROVAL}`;

/** Every fact the captured SURP page states, and no others: the complete expected claim set. */
const SURP_FACT_KEYS = [
  "deadline",
  "description",
  "eligibility.education",
  "eligibility.fields",
  "requirements.reference-letters",
  "requirements.transcripts",
];
const SURP_DEADLINE_QUOTE = "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027";

/**
 * The three operator records together. Each is set and restored separately, so a
 * test that withdraws the confirmation leaves the host allowlist and the alias
 * list exactly as they were — which is what §9 requires.
 */
function withOperatorRecords(input = {}) {
  const restoreApproval = setApprovedPublisherDomains(input.approval ?? SHIPPED_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(input.aliases ?? CWRU_ALIAS_LIST);
  const restoreOwnership = setApprovedPageOwnership(
    input.ownership === undefined ? CWRU_OWNERSHIP_LIST : input.ownership,
  );
  return () => {
    restoreOwnership();
    restoreAliases();
    restoreApproval();
  };
}

function searchCandidate(title, url, suffix) {
  return {
    title,
    url,
    snippet: `PROVIDER_SNIPPET_${suffix}`,
    domain: new URL(url).hostname,
    sourceKey: "official_web",
    query: `PRIVATE_QUERY_${suffix}`,
    rank: 1,
    rawMetadata: { retrievalMethod: "web_search" },
  };
}

function stubSearchAdapter(m, candidates) {
  const definition = m.getSourceDefinition("official_web");
  return {
    key: definition.key,
    definition,
    validateConfig: () => ({ ok: true }),
    getCapabilities: () => definition.capabilities,
    getHealth: () => ({ status: "healthy" }),
    search: async () => candidates,
    discover: async () => candidates,
    normalize: (raw) => (Array.isArray(raw) ? raw : []),
  };
}

/**
 * The page reader the worker uses, with only the network edge replaced. Markup
 * goes through the real metadata extractor and the signals are derived from the
 * final URL, so a fixture cannot smuggle in a signal the page would not declare
 * and a redirect cannot keep the approval of the page it started from.
 */
function stubPageAdapter(m, pages, fetched) {
  return new m.OfficialPageAdapter({
    fetchPage: async (url) => {
      const page = pages.get(url);
      assert.ok(page, `the stubbed reader was asked for an unknown URL: ${url}`);
      fetched.push(url);
      const finalUrl = page.finalUrl ?? url;
      const retrievedAt = page.retrievedAt ?? NOW;
      const publication = m.extractPagePublicationSignals({
        html: page.html,
        host: new URL(finalUrl).hostname,
        canonicalUrl: m.canonicalizeSourceUrl(finalUrl),
        now: retrievedAt,
      });
      return {
        finalUrl,
        title: page.title,
        domain: new URL(finalUrl).hostname,
        retrievedAt,
        textContent: page.text,
        links: page.links ?? [],
        publication,
        httpStatus: 200,
        contentType: "text/html",
      };
    },
  });
}

async function insertDueJob(m, runId) {
  const jobId = randomUUID();
  await m.db.insert(m.researchJobsTable).values({
    id: jobId,
    runId,
    kind: "source",
    sourceKey: "official_web",
    maxAttempts: 3,
    availableAt: new Date("2020-01-01T00:00:00Z"),
  });
  return jobId;
}

async function claimSpecificJob(m, workerId, jobId) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const job = await m.claimNextJob(workerId);
    assert.ok(job, "the claimed source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the ownership fixture for another run.");
  }
  throw new Error("Could not claim the fixture's own source job.");
}

/** One real source job, exactly as the worker loop runs it. */
async function runSourceJob(m, runId, candidates, pages, fetched) {
  const jobId = await insertDueJob(m, runId);
  const job = await claimSpecificJob(m, `cwrown_worker_${runId.slice(0, 8)}`, jobId);
  await m.executeSourceJob(job, undefined, {
    adapter: stubSearchAdapter(m, candidates),
    pageAdapter: stubPageAdapter(m, pages, fetched),
  });
  return jobId;
}

function surpUrl(suffix) {
  return `https://${CWRU_HOST}/${suffix}${new URL(LIVE_SURP_URL).pathname}`;
}

function cansurUrl(suffix) {
  return `https://${CWRU_HOST}/${suffix}${new URL(LIVE_CANSUR_URL).pathname}`;
}

function ownershipForSuffix(suffix) {
  return JSON.stringify([{ ...CWRU_SURP_OWNERSHIP, canonicalUrl: surpUrl(suffix) }]);
}

/** The captured bytes, rebound to a run-isolated URL so cleanup cannot touch a retained page. */
function capturedPage(m, key, url) {
  const file = key === "SURP" ? "case-edu-surp.html" : "case-edu-cansur.html";
  const liveUrl = key === "SURP" ? LIVE_SURP_URL : LIVE_CANSUR_URL;
  const html = readFileSync(new URL(`./test/fixtures/${file}`, import.meta.url), "utf8")
    .replaceAll(liveUrl, url);
  const read = m.extractReadablePage(html, key, url);
  return { url, title: read.title, text: read.textContent, links: read.links, html };
}

/**
 * A page shaped like the SURP page — same URL, same declared publisher, no
 * host-bound identity — with one condition changed. These construct what the live
 * page did not serve, so the mechanism is proved without claiming CWRU serves it.
 */
function surpShapedPage(input) {
  const url = input.url;
  const title = input.title ?? LIVE_SURP_TITLE;
  const text = input.text ?? caseProgramText(title, input.suffix);
  return {
    url,
    title,
    text,
    links: [],
    retrievedAt: input.retrievedAt,
    finalUrl: input.finalUrl,
    html: caseServedPageHtml({
      url,
      title,
      siteName: input.publisher ?? LIVE_SURP_SITE_NAME,
      publishedAt: input.publishedAt,
      hostBound: input.hostBound ?? false,
      text,
    }),
  };
}

async function sourceFor(m, url) {
  const [row] = await m.db.select().from(m.opportunitySourcesTable)
    .where(inArray(m.opportunitySourcesTable.url, [url]));
  return row;
}

async function sourcesFor(m, url) {
  return m.db.select().from(m.opportunitySourcesTable)
    .where(inArray(m.opportunitySourcesTable.url, [url]));
}

async function documentFor(m, url) {
  const [row] = await m.db.select().from(m.sourceDocumentsTable)
    .where(inArray(m.sourceDocumentsTable.canonicalUrl, [url]));
  return row;
}

async function documentsFor(m, url) {
  return m.db.select().from(m.sourceDocumentsTable)
    .where(inArray(m.sourceDocumentsTable.canonicalUrl, [url]));
}

async function documentById(m, id) {
  const [row] = await m.db.select().from(m.sourceDocumentsTable)
    .where(eq(m.sourceDocumentsTable.id, id));
  return row;
}

async function opportunityFor(m, id) {
  const [row] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, id));
  return row;
}

async function claimsFor(m, documentId) {
  return m.db.select().from(m.factClaimsTable).where(eq(m.factClaimsTable.documentId, documentId));
}

async function claimsOfOpportunity(m, opportunityId) {
  return m.db.select().from(m.factClaimsTable)
    .where(eq(m.factClaimsTable.opportunityId, opportunityId));
}

async function eventsOf(m, sourceId, eventType) {
  return m.db.select().from(m.sourceEventsTable)
    .where(and(
      eq(m.sourceEventsTable.sourceId, sourceId),
      eq(m.sourceEventsTable.eventType, eventType),
    ))
    .orderBy(asc(m.sourceEventsTable.occurredAt), asc(m.sourceEventsTable.createdAt), asc(m.sourceEventsTable.id));
}

async function eventTrail(m, sourceId) {
  return m.db.select().from(m.sourceEventsTable)
    .where(eq(m.sourceEventsTable.sourceId, sourceId))
    .orderBy(asc(m.sourceEventsTable.occurredAt), asc(m.sourceEventsTable.createdAt), asc(m.sourceEventsTable.id));
}

async function runEventFor(m, runId, url) {
  const events = await m.db.select().from(m.agentEventsTable)
    .where(and(eq(m.agentEventsTable.runId, runId), eq(m.agentEventsTable.kind, "candidate_persisted")));
  const event = events.find((row) => row.metadata?.url === url);
  assert.ok(event, `the run audit records a decision for ${url}`);
  return event;
}

/** The ownership decision the worker recorded when it stored this document. */
async function ownershipAuditFor(m, sourceId, documentId) {
  const events = await eventsOf(m, sourceId, "retrieved");
  const event = events.find((row) => row.documentId === documentId);
  assert.ok(event, "the retrieval is audited together with the ownership decision it consulted");
  return event.details.operatorOwnership;
}

async function requirementsOf(m, opportunityId) {
  return m.db.select().from(m.opportunityRequirementsTable)
    .where(eq(m.opportunityRequirementsTable.opportunityId, opportunityId));
}

async function eligibilityOf(m, opportunityId) {
  return m.db.select().from(m.opportunityEligibilityTable)
    .where(eq(m.opportunityEligibilityTable.opportunityId, opportunityId));
}

async function evidenceIdsOf(m, opportunityId) {
  const rows = await m.db.select({ id: m.evidenceRecordsTable.id })
    .from(m.evidenceRecordsTable)
    .where(eq(m.evidenceRecordsTable.opportunityId, opportunityId));
  return rows.map((row) => row.id).sort();
}

test("O1. the captured SURP page's host-bound identity and exact publisher alias publish one real opportunity", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const userId = await seedUser(m, "cwrown1", suffix);
  const strangerId = await seedUser(m, "cwrown1other", suffix);
  const runId = await makeRun(m, userId, "summer undergraduate research program");
  const fetched = [];
  const opportunityIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  const page = capturedPage(m, "SURP", LIVE_SURP_URL);

  try {
    await runSourceJob(m, runId, [searchCandidate(page.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, page]]), fetched);
    assert.deepEqual(fetched, [LIVE_SURP_URL], "the job visited the captured page and nothing else");

    const source = await sourceFor(m, LIVE_SURP_URL);
    assert.ok(source, "the worker persisted the page");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public",
      "§7 — official page, host-bound publisher identity, authority, claims, projection, publication");
    assert.equal(source.authority, "official_primary");
    assert.equal(source.authorityReason, "organizer_primary_page",
      "the captured page proves its publisher identity belongs to the serving host");
    assert.equal(source.domain, CWRU_HOST);
    assert.equal(source.reusePolicy, "quote_only", "permission to publish a card is not permission to copy the page");

    const runEvent = await runEventFor(m, runId, LIVE_SURP_URL);
    assert.equal(runEvent.metadata.publicationRule, "official_source_published");
    assert.equal(runEvent.metadata.publicationGranted, true);
    assert.equal(runEvent.metadata.publicationPolicy, m.PUBLICATION_POLICY_VERSION);
    assert.equal(runEvent.metadata.authorityRule, "organizer_primary_page");
    assert.equal(runEvent.metadata.visibility, "public");

    const grants = await eventsOf(m, source.id, "visibility_changed");
    assert.equal(grants.length, 1, "one audited grant");
    const grant = grants[0];
    assert.equal(grant.details.ruleId, "official_source_published");
    assert.equal(grant.details.publisherTrust, "approved_publisher_alias",
      "the publisher name is still answered by the alias record");
    assert.equal(grant.details.termsStatus, "allowed");
    assert.equal(grant.details.authorityRule, "organizer_primary_page");

    /** §2 — the audit keeps the basis, the scope, the applied date and the source of the permission. */
    const audit = grant.details.operatorOwnership;
    assert.equal(audit.ruleId, "operator_approved_publisher_alias");
    assert.equal(audit.policyVersion, "operator-ownership-v1");
    assert.equal(audit.confirmed, true);
    assert.equal(audit.host, CWRU_HOST);
    assert.equal(audit.canonicalUrl, LIVE_SURP_URL);
    assert.equal(audit.decidedAt, NOW.toISOString());
    assert.equal(audit.declaredPublisher, LIVE_SURP_SITE_NAME, "what the page declared");
    assert.equal(audit.record.declaredPublisher, LIVE_SURP_SITE_NAME, "and what the operator confirmed, kept separately");
    assert.equal(audit.record.canonicalOrganizer, CWRU_ORGANIZER);
    assert.equal(audit.record.scope, CWRU_SURP_OWNERSHIP.scope);
    assert.equal(audit.record.rationale, CWRU_SURP_OWNERSHIP.rationale);
    assert.equal(audit.record.appliedAt, "2026-11-06T00:00:00.000Z");
    assert.equal(audit.record.approvalSource, CWRU_SURP_OWNERSHIP.approvalSource);
    assert.equal(audit.record.policyVersion, "operator-ownership-v1");

    const document = await documentFor(m, LIVE_SURP_URL);
    assert.deepEqual(await ownershipAuditFor(m, source.id, document.id), audit,
      "the retrieval event carries the same decision");
    const roles = await eventsOf(m, source.id, "role_assigned");
    assert.ok(roles.length >= 1, "the tier change is audited");
    assert.deepEqual(roles[roles.length - 1].details.operatorOwnership, audit,
      "and so is the role assignment that rested on it");

    /**
     * §2 — the page's own identity signal is authoritative here. The configured
     * confirmation is still consulted and audited separately, but it is not the
     * basis of this grant because the page already proves host-bound ownership.
     */
    const signals = m.extractPagePublicationSignals({
      html: page.html, host: CWRU_HOST, canonicalUrl: LIVE_SURP_URL, now: NOW,
    });
    assert.equal(signals.selfReferentialIdentity, true,
      "the captured page binds its declared publisher identity to case.edu");
    assert.equal(signals.selfCanonical, true);
    assert.equal(signals.declaredPublisher, LIVE_SURP_SITE_NAME);
    const trust = m.resolvePublisherTrust({ host: CWRU_HOST, declaredPublisher: LIVE_SURP_SITE_NAME });
    const ownership = m.deriveOwnershipSignals(signals, trust, m.resolveOperatorOwnership({
      host: CWRU_HOST, canonicalUrl: LIVE_SURP_URL, declaredPublisher: LIVE_SURP_SITE_NAME, trust,
    }));
    assert.equal(ownership.operatorConfirmedOwnership, false,
      "page-proven ownership takes precedence over the configured exact-page confirmation");
    assert.equal(ownership.organizerDomainAllowlist, true);
    assert.equal(ownership.selfDeclaredPublisherIdentity, false);
    assert.equal(document.publisherName, LIVE_SURP_SITE_NAME, "the declared publisher is stored unchanged");
    assert.equal(document.pageKind, "program_page");
    assert.equal(document.cycleState, "current");
    assert.equal(document.publishedAt.toISOString(), LIVE_SURP_PUBLISHED_AT.toISOString());

    /** §3 — the facts are the page's own, each with its quote and its locator. */
    const claims = await claimsFor(m, document.id);
    assert.deepEqual(claims.map((claim) => claim.factKey).sort(), [...SURP_FACT_KEYS].sort(),
      "exactly the facts this page states: nothing inferred, nothing left unclaimed");
    for (const claim of claims) {
      assert.equal(claim.claimStatus, "stated",
        "§2 — page-proven ownership is not a verification of the page's facts");
      assert.equal(claim.extractionMethod, "deterministic_rule");
      assert.equal(claim.extractionModel, null, "no model filled a gap the page left");
      assert.ok(claim.quote, `${claim.factKey} keeps its quote`);
      assert.equal(document.textExcerpt.slice(claim.locator.charStart, claim.locator.charEnd), claim.quote,
        `${claim.factKey}: the locator points at the exact characters the quote was taken from`);
    }
    const deadline = claims.find((claim) => claim.factKey === "deadline");
    assert.equal(deadline.normalizedValue, "2027-01-15");
    assert.equal(deadline.originalValue, "Jan. 15th, 2027");
    assert.equal(deadline.quote, SURP_DEADLINE_QUOTE);
    assert.equal(claims.find((claim) => claim.factKey === "eligibility.education").normalizedValue,
      "rising juniors and seniors");
    assert.equal(claims.find((claim) => claim.factKey === "eligibility.fields").normalizedValue,
      "biomedical sciences");
    assert.equal(claims.find((claim) => claim.factKey === "requirements.reference-letters").normalizedValue,
      "Two reference letters");
    assert.equal(claims.find((claim) => claim.factKey === "requirements.transcripts").normalizedValue,
      "Transcripts");

    /** §3 — the programme dates and the sponsor are on the page and stay unknown: no fact key carries them. */
    assert.match(page.text, /The program begins May 24th, 2027 and ends July 31th, 2027/);
    assert.ok(page.html.includes(ASPET), "ASPET is named on the page as its sponsor");
    assert.equal(claims.filter((claim) => claim.normalizedValue === ASPET).length, 0,
      "and the sponsor is never claimed as the organizer, nor as any other fact");

    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.title, LIVE_SURP_TITLE);
    assert.equal(opportunity.officialUrl, LIVE_SURP_URL);
    assert.equal(opportunity.deadline.toISOString(), "2027-01-15T23:59:59.999Z",
      "§4 — the deadline is January 15, 2027, and it is its own fact, not the programme dates");
    assert.equal(opportunity.deadlineType, "exact");
    assert.equal(opportunity.availabilityStatus, "open");
    assert.deepEqual(opportunity.fields, ["biomedical sciences"]);
    assert.deepEqual(opportunity.countries, [],
      "§3 — the page states no citizenship rule, so nothing says international students may apply");
    assert.equal(opportunity.costAmount, null, "the stipend is money paid out, so no cost is invented");
    assert.equal(opportunity.costCurrency, null);
    assert.equal(opportunity.isFree, null);
    assert.equal(opportunity.organizerWebsite, null);
    assert.equal(opportunity.organizerName, CWRU_HOST,
      "§4 — the stored identity key is still the host: the display name is a read-model decision, never a re-key");
    assert.equal(opportunity.provenanceStatus, "official_supported");
    assert.equal(opportunity.eligibilityStatus, "verified",
      "every eligibility fact is explicitly stated by an official-tier source for the current cycle; "
      + "the page's host-bound identity answered ownership and the page's own quotes answered the facts");
    assert.deepEqual(Object.keys(opportunity).filter((key) => /sponsor|startDate|endDate|programDates/i.test(key)), [],
      "§3 — the contract has no programme-date or sponsor field, so those stay unknown rather than invented");

    const requirements = await requirementsOf(m, opportunity.id);
    assert.deepEqual(requirements.map((row) => row.label).sort(), ["reference letters", "transcripts"],
      "§3 — the two requirements the page states, as separate facts from the deadline");
    assert.equal(requirements.find((row) => row.label === "reference letters").description, "Two reference letters");
    assert.equal(requirements.find((row) => row.label === "transcripts").description, "Transcripts");
    assert.ok(requirements.every((row) => row.isMandatory === false),
      "stating a requirement does not state that it is mandatory");
    const education = (await eligibilityOf(m, opportunity.id)).find((row) => row.criterion === "education");
    assert.equal(education.explanation, "rising juniors and seniors");
    assert.equal(education.status, "unknown", "whether this reader meets the criterion is never the pipeline's judgement");

    /** §4 — what an unrelated reader gets, through the shipped read model. */
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true);
    const view = await m.getOpportunityView(strangerId, opportunity);
    assert.equal(view.organizerName, CWRU_ORGANIZER,
      "§4 — the card names the university the operator confirmed, not the hostname it was served from");
    assert.equal(view.deadline, "2027-01-15T23:59:59.999Z");
    const detail = await m.getOpportunityDetail(strangerId, opportunity);
    assert.ok(detail, "the detail read model opens for a published source");
    assert.equal(detail.organizerName, CWRU_ORGANIZER);
    assert.deepEqual(detail.sources.map((row) => row.url), [LIVE_SURP_URL]);
    const deadlineEvidence = detail.evidence.find((row) => row.field === "deadline");
    assert.ok(deadlineEvidence, "§4 — the deadline reaches the reader with its evidence");
    assert.equal(deadlineEvidence.quote, SURP_DEADLINE_QUOTE);
    assert.equal(deadlineEvidence.sourceUrl, LIVE_SURP_URL);
    assert.equal(deadlineEvidence.evidenceStatus, "source_supported");
    const descriptionEvidence = detail.evidence.find((row) => row.field === "description");
    assert.ok(descriptionEvidence?.quote, "the card prose is the source's own quote");
    assert.equal(view.description, descriptionEvidence.quote,
      "`quote_only` gives a reader one verbatim quote, never the page");
    assert.ok(detail.evidence.every((row) => row.sourceUrl === LIVE_SURP_URL));
    assertNoSecrets(JSON.stringify(detail), suffix, "the published detail body");
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [LIVE_SURP_URL],
    });
  }
});

test("O2. another page on the same host, declaring the same publisher, gets nothing from the confirmation", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrown2", suffix);
  const strangerId = await seedUser(m, "cwrown2other", suffix);
  const runId = await makeRun(m, userId, "summer undergraduate research program");
  const url = `https://${CWRU_HOST}/medicine/pharmacology/education-training/${suffix}/graduate-program`;
  const page = surpShapedPage({
    url, suffix, publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
  });
  const fetched = [];
  const opportunityIds = [];
  const restore = withOperatorRecords();

  try {
    await runSourceJob(m, runId, [searchCandidate(page.title, url, suffix)], new Map([[url, page]]), fetched);
    const source = await sourceFor(m, url);
    assert.ok(source);
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private",
      "§6.2 — the approval is one page, not the Department of Pharmacology's publications");
    assert.equal(source.authority, "unknown");
    assert.equal(source.authorityReason, "insufficient_signals");

    const runEvent = await runEventFor(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "authority_not_official");
    assert.equal(runEvent.metadata.publicationGranted, false);

    const trust = m.resolvePublisherTrust({ host: CWRU_HOST, declaredPublisher: LIVE_SURP_SITE_NAME });
    assert.equal(trust.trusted, true, "the alias still answers for the publisher name on this host");
    assert.equal(trust.ruleId, "approved_publisher_alias");
    const document = await documentFor(m, url);
    const audit = await ownershipAuditFor(m, source.id, document.id);
    assert.equal(audit.confirmed, false, "but ownership is a different question, and this page was never confirmed");
    assert.equal(audit.ruleId, "operator_ownership_url_mismatch");
    assert.equal(audit.canonicalUrl, url);
    assert.equal(audit.record, null, "no record reached this page, so none is quoted as its basis");

    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.deadline, null, "a private source projects no fact onto a shared card");
    assert.equal((await m.getOpportunityView(strangerId, opportunity)).organizerName, CWRU_HOST,
      "§4 — and no display name: only a confirmed, published page may supply one");
  } finally {
    restore();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("O3. the same page declaring any other publisher gets nothing, even one the host record trusts", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const userId = await seedUser(m, "cwrown3", suffix);
  const strangerId = await seedUser(m, "cwrown3other", suffix);
  const fetched = [];
  const opportunityIds = [];
  const runIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });

  /**
   * Two editions of the same URL, each declaring a different publisher. The first
   * is a name no operator record carries; the second is the university's own name,
   * which the host record trusts on its own — and the confirmation still refuses
   * it, because it names one exact publisher string.
   */
  const variants = [
    {
      publisher: LIVE_CANSUR_SITE_NAME,
      publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
      retrievedAt: NOW,
      trustRule: "approved_publisher_organizer_mismatch",
      trusted: false,
      publicationRule: "publisher_not_trusted",
    },
    {
      publisher: CWRU_ORGANIZER,
      publishedAt: "2026-10-27T16:35:55-04:00",
      retrievedAt: new Date(NOW.getTime() + 1_000),
      trustRule: "approved_publisher_domain",
      trusted: true,
      publicationRule: "authority_not_official",
    },
  ];

  try {
    for (const variant of variants) {
      const runId = await makeRun(m, userId, "summer undergraduate research program");
      runIds.push(runId);
      const page = surpShapedPage({
        url: LIVE_SURP_URL,
        suffix: `${suffix}_${runIds.length}`,
        publisher: variant.publisher,
        publishedAt: variant.publishedAt,
        retrievedAt: variant.retrievedAt,
      });
      await runSourceJob(m, runId, [searchCandidate(page.title, LIVE_SURP_URL, suffix)],
        new Map([[LIVE_SURP_URL, page]]), fetched);

      const runEvent = await runEventFor(m, runId, LIVE_SURP_URL);
      assert.equal(runEvent.metadata.publicationRule, variant.publicationRule,
        `§6.3 — ${variant.publisher}: the page stays private`);
      assert.equal(runEvent.metadata.publicationGranted, false);
      assert.equal(runEvent.metadata.visibility, "run_private");

      const source = await sourceFor(m, LIVE_SURP_URL);
      opportunityIds.push(source.opportunityId);
      assert.equal(source.visibility, "run_private");
      const trust = m.resolvePublisherTrust({ host: CWRU_HOST, declaredPublisher: variant.publisher });
      assert.equal(trust.ruleId, variant.trustRule);
      assert.equal(trust.trusted, variant.trusted);

      const document = await documentById(m, runEvent.metadata.documentId);
      assert.equal(document.publisherName, variant.publisher, "the page's own declaration is what was stored");
      const audit = await ownershipAuditFor(m, source.id, document.id);
      assert.equal(audit.confirmed, false);
      assert.equal(audit.ruleId, "operator_ownership_publisher_mismatch",
        "the record names this page, but not this publisher string");
      assert.equal(audit.declaredPublisher, variant.publisher);
      assert.equal(audit.record.canonicalOrganizer, CWRU_ORGANIZER,
        "the consulted record is still quoted, so the refusal is accountable");
      assert.equal(audit.record.declaredPublisher, LIVE_SURP_SITE_NAME);
    }

    assert.equal(await m.isOpportunityVisible(strangerId, opportunityIds[0]), false);
    const opportunity = await opportunityFor(m, opportunityIds[0]);
    assert.equal(opportunity.deadline, null);
    assert.equal((await m.getOpportunityView(strangerId, opportunity)).organizerName, CWRU_HOST);
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds, userIds: [userId, strangerId], documentUrls: [LIVE_SURP_URL],
    });
  }
});

test("O4. the same publisher and path on any other host gets nothing", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrown4", suffix);
  const strangerId = await seedUser(m, "cwrown4other", suffix);
  const runId = await makeRun(m, userId, "summer undergraduate research program");
  const path = "/medicine/pharmacology/education-training/summer-undergraduate-research-program";
  const hosts = ["example.org", "medicine.case.edu"];
  const pages = hosts.map((host) => surpShapedPage({
    url: `https://${host}${path}`, suffix, publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
  }));
  const fetched = [];
  const opportunityIds = [];
  const restore = withOperatorRecords();

  try {
    await runSourceJob(m, runId,
      pages.map((page) => searchCandidate(page.title, page.url, suffix)),
      new Map(pages.map((page) => [page.url, page])), fetched);
    assert.deepEqual(fetched.slice().sort(), pages.map((page) => page.url).sort());

    for (const page of pages) {
      const host = new URL(page.url).hostname;
      const source = await sourceFor(m, page.url);
      assert.ok(source, `${host} is stored for the run that fetched it`);
      opportunityIds.push(source.opportunityId);
      assert.equal(source.visibility, "run_private", `§6.4 — ${host} is not the approved host`);
      assert.equal(source.authority, "unknown");

      const runEvent = await runEventFor(m, runId, page.url);
      assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted",
        "an unapproved host is refused before ownership is even the question");
      const document = await documentFor(m, page.url);
      const audit = await ownershipAuditFor(m, source.id, document.id);
      assert.equal(audit.confirmed, false);
      assert.equal(audit.ruleId, "operator_ownership_host_mismatch",
        "§2 — no suffix matching: a subdomain of the approved host is a different host");
      assert.equal(audit.host, host);
      assert.equal(audit.record, null);
      assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
      assert.equal((await opportunityFor(m, source.opportunityId)).deadline, null);
    }
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [userId, strangerId],
      documentUrls: pages.map((page) => page.url),
    });
  }
});

test("O5. redirects leave exact confirmation behind, while same-page www identity can still publish", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const userId = await seedUser(m, "cwrown5", suffix);
  const strangerId = await seedUser(m, "cwrown5other", suffix);
  const captured = capturedPage(m, "SURP", LIVE_SURP_URL);
  const path = `/${suffix}/medicine/pharmacology/education-training/summer-undergraduate-research-program`;
  const redirects = [
    { finalUrl: `https://${CWRU_HOST}/${suffix}/medicine/pharmacology/education-training`, rule: "operator_ownership_url_mismatch", publicationRule: "authority_not_official", selfCanonical: false, publishes: false },
    { finalUrl: `https://www.${CWRU_HOST}${path}`, rule: "operator_ownership_url_mismatch", publicationRule: "official_source_published", selfCanonical: true, publishes: true },
    { finalUrl: `https://example.org${path}`, rule: "operator_ownership_host_mismatch", publicationRule: "publisher_not_trusted", selfCanonical: false, publishes: false },
  ];
  const fetched = [];
  const opportunityIds = [];
  const runIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });

  try {
    for (const redirect of redirects) {
      const runId = await makeRun(m, userId, "summer undergraduate research program");
      runIds.push(runId);
      // The confirmed URL is requested and the captured bytes are served, but the
      // fetch ends somewhere else — which is what `fetchReadablePage` reports.
      await runSourceJob(m, runId, [searchCandidate(captured.title, LIVE_SURP_URL, suffix)], new Map([
        [LIVE_SURP_URL, { ...captured, finalUrl: redirect.finalUrl }],
      ]), fetched);

      const source = await sourceFor(m, redirect.finalUrl);
      assert.ok(source, `the source is stored at the URL the fetch ended at: ${redirect.finalUrl}`);
      opportunityIds.push(source.opportunityId);
      assert.equal(source.url, redirect.finalUrl);
      assert.equal(source.visibility, redirect.publishes ? "public" : "run_private",
        redirect.publishes
          ? "the same page on normalized www.case.edu still proves host-bound ownership"
          : `§6.5 — ${redirect.finalUrl} is not the confirmed page and supplies no publishable identity`);
      assert.equal(source.authority, redirect.publishes ? "official_primary" : "unknown");
      if (redirect.publishes) {
        assert.equal(source.authorityReason, "organizer_primary_page");
      }

      const runEvent = await runEventFor(m, runId, LIVE_SURP_URL);
      assert.equal(runEvent.metadata.publicationRule, redirect.publicationRule);
      assert.equal(runEvent.metadata.publicationGranted, redirect.publishes);
      assert.equal(runEvent.metadata.authority, redirect.publishes ? "official_primary" : "unknown");
      if (redirect.publishes) {
        assert.equal(runEvent.metadata.authorityRule, "organizer_primary_page");
        assert.equal(runEvent.metadata.visibility, "public");
      }

      const document = await documentFor(m, redirect.finalUrl);
      const audit = await ownershipAuditFor(m, source.id, document.id);
      assert.equal(audit.confirmed, false);
      assert.equal(audit.ruleId, redirect.rule,
        "§2 — the exact-page confirmation compares the URL literally: `www.` is not folded away and a parent path is not the page");
      assert.equal(audit.canonicalUrl, redirect.finalUrl);

      const signals = m.extractPagePublicationSignals({
        html: captured.html,
        host: new URL(redirect.finalUrl).hostname,
        canonicalUrl: m.canonicalizeSourceUrl(redirect.finalUrl),
        now: NOW,
      });
      assert.equal(signals.selfCanonical, redirect.selfCanonical,
        "the page's own canonical signal folds `www.` and a trailing slash, while the confirmation above compared the URL literally and refused it");
      assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), redirect.publishes);
      const opportunity = await opportunityFor(m, source.opportunityId);
      assert.equal(
        opportunity.deadline?.toISOString() ?? null,
        redirect.publishes ? "2027-01-15T23:59:59.999Z" : null,
      );
    }

    assert.deepEqual(fetched, redirects.map(() => LIVE_SURP_URL), "each run requested the confirmed URL");
    assert.equal(await sourceFor(m, LIVE_SURP_URL), undefined,
      "and each redirect is stored only at the URL the fetch actually ended at");
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds, userIds: [userId, strangerId],
      documentUrls: redirects.map((redirect) => redirect.finalUrl),
    });
  }
});

test("O6. CanSUR stays private with the confirmation in force, and its authority is unchanged", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const LIVE_CANSUR_URL = cansurUrl(suffix);
  const userId = await seedUser(m, "cwrown6", suffix);
  const strangerId = await seedUser(m, "cwrown6other", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const surp = capturedPage(m, "SURP", LIVE_SURP_URL);
  const cansur = capturedPage(m, "CanSUR", LIVE_CANSUR_URL);
  const fetched = [];
  const opportunityIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });

  try {
    await runSourceJob(m, runId,
      [surp, cansur].map((page) => searchCandidate(page.title, page.url, suffix)),
      new Map([surp, cansur].map((page) => [page.url, page])), fetched);

    const entries = m.readOperatorOwnershipEntries(process.env);
    assert.equal(entries.length, 1, "§5 — the configuration carries exactly one confirmation");
    assert.equal(entries[0].canonicalUrl, LIVE_SURP_URL, "and it is SURP's page, never CanSUR's");
    assert.equal(entries[0].host, CWRU_HOST);

    const cansurSource = await sourceFor(m, LIVE_CANSUR_URL);
    assert.ok(cansurSource);
    opportunityIds.push(cansurSource.opportunityId);
    assert.equal(cansurSource.visibility, "run_private", "§6.6 — CanSUR is not published");
    assert.equal(cansurSource.authority, "unknown", "and its authority is not raised");
    const cansurEvent = await runEventFor(m, runId, LIVE_CANSUR_URL);
    assert.equal(cansurEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(cansurEvent.metadata.publicationGranted, false);
    const cansurTrust = m.resolvePublisherTrust({
      host: CWRU_HOST, declaredPublisher: LIVE_CANSUR_SITE_NAME,
    });
    assert.equal(cansurTrust.ruleId, "approved_publisher_organizer_mismatch",
      "a multi-institution center is not the university the host record names");
    assert.equal(cansurTrust.trusted, false);
    const cansurDocument = await documentFor(m, LIVE_CANSUR_URL);
    assert.equal(cansurDocument.publisherName, LIVE_CANSUR_SITE_NAME);
    const cansurAudit = await ownershipAuditFor(m, cansurSource.id, cansurDocument.id);
    assert.equal(cansurAudit.confirmed, false);
    assert.equal(cansurAudit.ruleId, "operator_ownership_url_mismatch");
    assert.equal(await m.isOpportunityVisible(strangerId, cansurSource.opportunityId), false);
    const cansurOpportunity = await opportunityFor(m, cansurSource.opportunityId);
    assert.equal(cansurOpportunity.deadline, null);
    assert.equal(cansurOpportunity.costAmount, null);
    assert.equal((await claimsFor(m, cansurDocument.id)).length, 8,
      "a private source still keeps every fact it states, with its quote and its locator");

    const surpSource = await sourceFor(m, LIVE_SURP_URL);
    opportunityIds.push(surpSource.opportunityId);
    assert.equal(surpSource.visibility, "public",
      "the same job, the same host, the same allowlist: SURP's page-proven identity is published");
    assert.equal(surpSource.authorityReason, "organizer_primary_page");
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [userId, strangerId],
      documentUrls: [LIVE_SURP_URL, LIVE_CANSUR_URL],
    });
  }
});

test("O7. the earlier approvals keep publishing on their own page-proven basis", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrown7", suffix);
  const strangerId = await seedUser(m, "cwrown7other", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const aamcUrl = `https://${AAMC_HOST}/${suffix}/summer-undergraduate-research-program`;
  const caseUrl = `https://${CWRU_HOST}/${suffix}/summer-undergraduate-research-program`;
  const aamcTitle = `Summer Undergraduate Research Program ${suffix}`;
  const caseTitle = `Summer Undergraduate Research Program case ${suffix}`;
  const pages = [
    {
      url: aamcUrl,
      title: aamcTitle,
      text: caseProgramText(aamcTitle, suffix),
      host: AAMC_HOST,
      html: declaringPageHtml({
        url: aamcUrl,
        publisher: AAMC_ORGANIZER,
        publishedAt: "2026-10-20T09:00:00-04:00",
        title: aamcTitle,
        text: caseProgramText(aamcTitle, suffix),
      }),
    },
    {
      url: caseUrl,
      title: caseTitle,
      text: caseProgramText(caseTitle, suffix),
      host: CWRU_HOST,
      html: caseServedPageHtml({
        url: caseUrl,
        title: caseTitle,
        siteName: CWRU_ORGANIZER,
        publishedAt: "2026-10-20T09:00:00-04:00",
        hostBound: true,
        text: caseProgramText(caseTitle, suffix),
      }),
    },
  ];
  const fetched = [];
  const opportunityIds = [];
  const restore = withOperatorRecords();

  try {
    await runSourceJob(m, runId,
      pages.map((page) => searchCandidate(page.title, page.url, suffix)),
      new Map(pages.map((page) => [page.url, page])), fetched);

    for (const page of pages) {
      const source = await sourceFor(m, page.url);
      assert.ok(source, `${page.host} is stored`);
      opportunityIds.push(source.opportunityId);
      assert.equal(source.visibility, "public", `§6.7 — ${page.host} still publishes on its own approval`);
      assert.equal(source.authority, "official_primary");
      assert.equal(source.authorityReason, "organizer_primary_page",
        "a page that binds its own identity keeps the page-proven rule, never the operator-confirmation one");

      const runEvent = await runEventFor(m, runId, page.url);
      assert.equal(runEvent.metadata.publicationRule, "official_source_published");
      assert.equal(runEvent.metadata.publicationGranted, true);
      const grants = await eventsOf(m, source.id, "visibility_changed");
      assert.equal(grants.length, 1);
      assert.equal(grants[0].details.publisherTrust, "approved_publisher_domain");

      const document = await documentFor(m, page.url);
      const audit = await ownershipAuditFor(m, source.id, document.id);
      assert.equal(audit.confirmed, false, "the confirmation was consulted and answered for neither of these pages");
      assert.equal(audit.ruleId, page.host === AAMC_HOST
        ? "operator_ownership_host_mismatch"
        : "operator_ownership_url_mismatch");
      assert.equal(audit.record, null);

      const opportunity = await opportunityFor(m, source.opportunityId);
      assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true);
      assert.equal((await m.getOpportunityView(strangerId, opportunity)).organizerName, page.host,
        "§4 — and the display override reaches only the confirmed page, so these cards still name their host");
    }
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [userId, strangerId],
      documentUrls: [aamcUrl, caseUrl],
    });
  }
});

test("O8. the confirmation answers ownership only: every other precondition still blocks publication", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const userId = await seedUser(m, "cwrown8", suffix);
  const strangerId = await seedUser(m, "cwrown8other", suffix);
  const fetched = [];
  const opportunityIds = [];
  const runIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });

  /** Prose that states a program and a closing day, but no program year at all. */
  const noYearText = [
    `${LIVE_SURP_TITLE} supports undergraduates for a 10-week period during the summer.`,
    "Applications close on January 15.",
    "Students receive a $5,000 stipend for the program, and housing allowances are available for select appointees.",
    "The department has run this program for nearly forty years with partner institutions across the region.".repeat(4),
  ].join(" ");

  const variants = [
    {
      label: "no declared publication date",
      candidateTitle: LIVE_SURP_TITLE,
      page: { suffix: `${suffix}a`, publishedAt: undefined, retrievedAt: NOW },
      authorityRule: "publication_not_recorded",
    },
    {
      label: "no current or upcoming program year",
      candidateTitle: LIVE_SURP_TITLE,
      page: {
        suffix: `${suffix}b`,
        text: noYearText,
        publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
        retrievedAt: new Date(NOW.getTime() + 1_000),
      },
      authorityRule: "insufficient_signals",
    },
    {
      label: "a candidate the page is not about",
      candidateTitle: "Cleveland weather forecast for the weekend",
      page: {
        suffix: `${suffix}c`,
        publishedAt: "2026-10-28T16:35:55-04:00",
        retrievedAt: new Date(NOW.getTime() + 2_000),
      },
      authorityRule: "insufficient_signals",
    },
  ];

  try {
    for (const variant of variants) {
      const runId = await makeRun(m, userId, "summer undergraduate research program");
      runIds.push(runId);
      const page = surpShapedPage({ ...variant.page, url: LIVE_SURP_URL });
      await runSourceJob(m, runId, [searchCandidate(variant.candidateTitle, LIVE_SURP_URL, suffix)],
        new Map([[LIVE_SURP_URL, page]]), fetched);

      const runEvent = await runEventFor(m, runId, LIVE_SURP_URL);
      assert.equal(runEvent.metadata.publicationGranted, false, `§6.8 — ${variant.label}: no grant`);
      assert.equal(runEvent.metadata.visibility, "run_private");
      assert.equal(runEvent.metadata.authority, "unknown");
      assert.equal(runEvent.metadata.authorityRule, variant.authorityRule,
        "the blocking rule is the page's own missing precondition, named exactly");
      assert.equal(runEvent.metadata.publicationRule, "authority_not_official",
        "a page-side failure holds the row private; it is not a policy withdrawal");

      const source = await sourceFor(m, LIVE_SURP_URL);
      opportunityIds.push(source.opportunityId);
      assert.equal(source.visibility, "run_private");
      const document = await documentById(m, runEvent.metadata.documentId);
      const audit = await ownershipAuditFor(m, source.id, document.id);
      assert.equal(audit.confirmed, true,
        `§2 — ${variant.label}: ownership was still confirmed, which is all the operator ever answered for`);
      assert.equal(audit.ruleId, "operator_approved_publisher_alias");
      assert.equal(audit.record.scope, CWRU_SURP_OWNERSHIP.scope);
      assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
      assert.equal((await opportunityFor(m, source.opportunityId)).deadline, null);
    }

    /** §2 — fact-level support is a separate gate, and the confirmation never opens it. */
    const unsupported = m.evaluateFactAuthority({
      authority: "official_primary", factKey: "deadline", factExplicitlySupported: false, currentCycle: true,
    });
    assert.equal(unsupported.ruleId, "fact_not_supported");
    assert.equal(unsupported.authority, "unknown");
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds, userIds: [userId, strangerId], documentUrls: [LIVE_SURP_URL],
    });
  }
});

test("O9. withdrawing the confirmation takes the publication down, and only an operator re-approval restores it", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const userId = await seedUser(m, "cwrown9", suffix);
  const strangerId = await seedUser(m, "cwrown9other", suffix);
  const captured = capturedPage(m, "SURP", LIVE_SURP_URL);
  // Revocation must rest on the operator confirmation, so this fixture keeps the
  // captured SURP prose and claims while removing the live page's host-bound identity.
  const page = surpShapedPage({
    url: LIVE_SURP_URL,
    suffix,
    title: captured.title,
    text: captured.text,
    publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
  });
  const fetched = [];
  const opportunityIds = [];
  const runIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  /** The operator's configuration with the confirmation removed and the other two records untouched. */
  const withdrawnEnv = {
    APPROVED_PUBLISHER_DOMAINS: SHIPPED_APPROVAL,
    APPROVED_PUBLISHER_ALIASES: CWRU_ALIAS_LIST,
  };

  const fetchAgain = async (goal) => {
    const runId = await makeRun(m, userId, goal);
    runIds.push(runId);
    await runSourceJob(m, runId, [searchCandidate(page.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, page]]), fetched);
    return runEventFor(m, runId, LIVE_SURP_URL);
  };

  try {
    const firstRun = await makeRun(m, userId, "summer undergraduate research program");
    runIds.push(firstRun);
    await runSourceJob(m, firstRun, [searchCandidate(page.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, page]]), fetched);
    const source = await sourceFor(m, LIVE_SURP_URL);
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public");
    assert.equal(source.authorityReason, "operator_confirmed_primary_page",
      "the revocation fixture depends on exact-page confirmation, not page-proven identity");
    const document = await documentFor(m, LIVE_SURP_URL);
    const claimsBefore = await claimsFor(m, document.id);
    assert.equal(claimsBefore.length, SURP_FACT_KEYS.length);
    const trailBefore = await eventTrail(m, source.id);
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true);

    /** A dry analysis finds the withdrawn confirmation and writes nothing at all. */
    const dry = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [source.id], env: withdrawnEnv,
    });
    const item = dry.items.find((row) => row.sourceId === source.id);
    assert.ok(item, "the published row is scanned without re-fetching the page");
    assert.equal(dry.applied, false);
    assert.equal(item.demotes, true);
    assert.equal(item.decision.ruleId, "operator_ownership_withdrawn",
      "§6.9 — the basis the grant rested on is operator state, so its withdrawal is a policy objection");
    assert.equal(item.publisherTrust.trusted, true,
      "the host approval and the alias are untouched: only the confirmation was withdrawn");
    assert.equal((await sourceFor(m, LIVE_SURP_URL)).visibility, "public", "a dry run leaves the row published");
    assert.deepEqual((await eventTrail(m, source.id)).map((row) => row.id), trailBefore.map((row) => row.id),
      "and records nothing");

    const applied = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [source.id], apply: true, env: withdrawnEnv,
    });
    const appliedItem = applied.items.find((row) => row.sourceId === source.id);
    assert.ok(appliedItem, "the target source is included in the scoped reevaluation");
    assert.equal(appliedItem.demotes, true,
      "the sweep takes down the row that depended on the confirmation");
    assert.equal(applied.demoted.some((row) => row.sourceId === source.id), true,
      "and records its audited takedown");
    const taken = await sourceFor(m, LIVE_SURP_URL);
    assert.equal(taken.visibility, "run_private");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false,
      "the card leaves the shared catalog");
    assert.equal(await m.getOpportunityDetail(strangerId, await opportunityFor(m, source.opportunityId)), null);
    assert.equal((await opportunityFor(m, source.opportunityId)).deadline, null,
      "and the facts it alone supported are cleared from the card");
    const revocations = await eventsOf(m, source.id, "publication_revoked");
    assert.equal(revocations.length, 1, "one audited takedown");
    assert.equal(revocations[0].details.ruleId, "operator_ownership_withdrawn");
    assert.equal(revocations[0].details.initiatedBy, m.PUBLICATION_POLICY_INITIATOR);
    assert.equal(revocations[0].details.publicationAction, "revoked");
    assert.equal(revocations[0].details.visibilityBefore, "public");
    assert.equal(revocations[0].details.visibilityAfter, "run_private");
    assert.match(revocations[0].details.reason, /operator confirmation this page's ownership rested on/i);
    assert.equal((await claimsFor(m, document.id)).length, claimsBefore.length,
      "the claims are kept: a takedown is not a deletion");

    /** A re-fetch under the withdrawn configuration cannot republish it either. */
    const restoreOwnership = setApprovedPageOwnership(null);
    let refetched;
    try {
      refetched = await fetchAgain("summer undergraduate research program");
    } finally {
      restoreOwnership();
    }
    assert.equal(refetched.metadata.publicationRule, "revocation_in_force",
      "the applied sweep's durable revocation blocks the later ingestion path");
    assert.equal(refetched.metadata.visibility, "run_private");
    assert.equal(refetched.metadata.authority, "unknown");
    const roles = await eventsOf(m, source.id, "role_assigned");
    const lastRole = roles[roles.length - 1];
    assert.equal(lastRole.details.operatorOwnership.confirmed, false);
    assert.equal(lastRole.details.operatorOwnership.ruleId, "operator_ownership_not_configured");
    assert.equal((await sourceFor(m, LIVE_SURP_URL)).visibility, "run_private");

    /** Restoring the confirmation does not lift the revocation it caused. */
    const locked = await fetchAgain("summer undergraduate research program");
    assert.equal(locked.metadata.publicationRule, "revocation_in_force");
    assert.equal(locked.metadata.authorityRule, "operator_confirmed_primary_page",
      "the page earns its tier again, and is still refused: a recorded revocation outranks every page fact");
    assert.equal(locked.metadata.visibility, "run_private");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);

    const reapproved = await m.reapproveSourcePublication(m.db, {
      sourceId: source.id,
      initiatedBy: "operator:p0_5_3",
      reason: "The operator re-confirmed the SURP page after reviewing the withdrawal.",
    });
    assert.equal(reapproved.changed, true);
    assert.equal((await sourceFor(m, LIVE_SURP_URL)).visibility, "run_private",
      "a re-approval publishes nothing by itself; the policy has to be passed again");
    const reapprovals = await eventsOf(m, source.id, "publication_reapproved");
    assert.equal(reapprovals.length, 1);
    assert.equal(reapprovals[0].details.initiatedBy, "operator:p0_5_3");

    const restored = await fetchAgain("summer undergraduate research program");
    assert.equal(restored.metadata.publicationRule, "official_source_published");
    assert.equal(restored.metadata.publicationGranted, true);
    assert.equal((await sourceFor(m, LIVE_SURP_URL)).visibility, "public");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true);
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.deadline.toISOString(), "2027-01-15T23:59:59.999Z");
    assert.equal((await m.getOpportunityView(strangerId, opportunity)).organizerName, CWRU_ORGANIZER);

    const trail = await eventTrail(m, source.id);
    for (const event of trailBefore) {
      assert.ok(trail.some((row) => row.id === event.id), "every earlier event is still on the trail");
    }
    assert.deepEqual(
      (await m.db.select({ type: m.sourceEventsTable.eventType }).from(m.sourceEventsTable)
        .where(and(
          eq(m.sourceEventsTable.sourceId, source.id),
          inArray(m.sourceEventsTable.eventType, ["visibility_changed", "publication_revoked", "publication_reapproved"]),
        ))
        // `occurredAt` is the time the event answers for — every re-fetch of an
        // unchanged page reuses its retrieval time — so the episode reads in the
        // order the events were recorded.
        .orderBy(asc(m.sourceEventsTable.createdAt), asc(m.sourceEventsTable.id)))
        .map((row) => row.type),
      ["visibility_changed", "publication_revoked", "publication_reapproved", "visibility_changed"],
      "grant, takedown, re-approval, grant: one readable trail for the whole episode",
    );
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds, userIds: [userId, strangerId], documentUrls: [LIVE_SURP_URL],
    });
  }
});

test("O10. re-fetching the same bytes creates no duplicate and loses no audit history", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const ownerId = await seedUser(m, "cwrown10", suffix);
  const otherId = await seedUser(m, "cwrown10second", suffix);
  const strangerId = await seedUser(m, "cwrown10other", suffix);
  const page = capturedPage(m, "SURP", LIVE_SURP_URL);
  const fetched = [];
  const opportunityIds = [];
  const runIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });

  try {
    const firstRun = await makeRun(m, ownerId, "summer undergraduate research program");
    runIds.push(firstRun);
    await runSourceJob(m, firstRun, [searchCandidate(page.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, page]]), fetched);
    const source = await sourceFor(m, LIVE_SURP_URL);
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public");
    const document = await documentFor(m, LIVE_SURP_URL);
    const claimsBefore = await claimsFor(m, document.id);
    const evidenceBefore = await evidenceIdsOf(m, source.opportunityId);
    const trailBefore = await eventTrail(m, source.id);
    const grantBefore = (await eventsOf(m, source.id, "visibility_changed")).length;
    assert.equal(grantBefore, 1);

    /** A second user's run fetches the identical bytes. */
    const secondRun = await makeRun(m, otherId, "summer undergraduate research program");
    runIds.push(secondRun);
    await runSourceJob(m, secondRun, [searchCandidate(page.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, page]]), fetched);
    const secondEvent = await runEventFor(m, secondRun, LIVE_SURP_URL);
    assert.equal(secondEvent.metadata.duplicateLevel, "exact_duplicate",
      "§6.10 — the same identity is linked, not copied");
    assert.equal(secondEvent.metadata.opportunityId, source.opportunityId);
    assert.equal(secondEvent.metadata.publicationRule, "official_source_published");
    assert.equal(secondEvent.metadata.publicationGranted, false,
      "the row was already published, so this fetch is not a second grant");

    const [identity] = await m.db.select().from(m.opportunityIdentityDecisionsTable)
      .where(eq(m.opportunityIdentityDecisionsTable.runId, secondRun));
    assert.equal(identity.decision, "linked_exact_identity");
    assert.equal(identity.matchedOpportunityId, source.opportunityId);
    assert.equal(identity.createdOpportunityId, null);
    assert.equal(identity.normalizedOrganizer, m.normalizeIdentity(CWRU_HOST),
      "the identity key is still the host, so the merge decision is unchanged by the display name");

    assert.equal((await sourcesFor(m, LIVE_SURP_URL)).length, 1, "one source row");
    assert.equal((await documentsFor(m, LIVE_SURP_URL)).length, 1, "one document: identical bytes are the same edition");
    assert.equal((await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, source.opportunityId))).length, 1);
    const after = await sourceFor(m, LIVE_SURP_URL);
    assert.equal(after.visibility, "public");
    assert.equal(after.documentId, document.id);
    assert.equal(after.authorityReason, "organizer_primary_page");

    const trailAfter = await eventTrail(m, source.id);
    for (const event of trailBefore) {
      const kept = trailAfter.find((row) => row.id === event.id);
      assert.ok(kept, `the earlier ${event.eventType} event survives the re-fetch`);
      assert.deepEqual(kept.details, event.details, "and its details are not rewritten");
    }
    assert.equal((await eventsOf(m, source.id, "visibility_changed")).length, grantBefore,
      "exactly one grant, so no duplicate publication was audited");
    assert.equal((await eventsOf(m, source.id, "retrieved")).length, 1,
      "an exact re-fetch of the current edition is a confirmation, not a new retrieval");
    assert.deepEqual(await evidenceIdsOf(m, source.opportunityId), evidenceBefore, "the evidence rows are the same rows");

    const claimsAfter = await claimsFor(m, document.id);
    assert.deepEqual(claimsAfter.map((claim) => claim.id).sort(), claimsBefore.map((claim) => claim.id).sort(),
      "no claim was duplicated");
    for (const claim of claimsAfter) {
      assert.equal(claim.supersededAt, null, "and none was superseded by an identical statement");
      assert.equal(claim.claimStatus, "stated");
      assert.ok(claim.lastConfirmedAt, "the re-fetch confirms the claim instead of replacing it");
    }
    assert.equal((await opportunityFor(m, source.opportunityId)).deadline.toISOString(), "2027-01-15T23:59:59.999Z");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true);
    assert.equal((await m.getOpportunityView(strangerId, await opportunityFor(m, source.opportunityId))).organizerName,
      CWRU_ORGANIZER);
    assert.equal(await m.isOpportunityVisible(otherId, source.opportunityId), true);
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds, userIds: [ownerId, otherId, strangerId], documentUrls: [LIVE_SURP_URL],
    });
  }
});

test("O11. a private source's claims never reach the public card, and the public card shows only its own quote", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const LIVE_CANSUR_URL = cansurUrl(suffix);
  const ownerId = await seedUser(m, "cwrown11", suffix);
  const strangerId = await seedUser(m, "cwrown11other", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const surp = capturedPage(m, "SURP", LIVE_SURP_URL);
  const cansur = capturedPage(m, "CanSUR", LIVE_CANSUR_URL);
  const fetched = [];
  const opportunityIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });

  try {
    await runSourceJob(m, runId,
      [surp, cansur].map((page) => searchCandidate(page.title, page.url, suffix)),
      new Map([surp, cansur].map((page) => [page.url, page])), fetched);
    const surpSource = await sourceFor(m, LIVE_SURP_URL);
    const cansurSource = await sourceFor(m, LIVE_CANSUR_URL);
    opportunityIds.push(surpSource.opportunityId, cansurSource.opportunityId);
    assert.equal(surpSource.visibility, "public");
    assert.equal(cansurSource.visibility, "run_private");

    const surpRow = await opportunityFor(m, surpSource.opportunityId);
    const cansurRow = await opportunityFor(m, cansurSource.opportunityId);
    assert.equal(await m.isOpportunityVisible(strangerId, cansurSource.opportunityId), false);
    assert.equal(await m.getOpportunityDetail(strangerId, cansurRow), null,
      "§6.11 — the detail read model gates itself, so a private card cannot be read directly");

    const detail = await m.getOpportunityDetail(strangerId, surpRow);
    assert.ok(detail);
    const body = JSON.stringify(detail);
    assertNoSecrets(body, suffix, "the published detail body");
    assert.equal(body.includes(LIVE_CANSUR_URL), false, "the private page's URL is not in the public card");
    assert.equal(body.includes("CanSUR"), false, "nor its program name");
    assert.equal(body.includes("Launch Your Future in Cancer Research"), false, "nor its description");
    assert.equal(body.includes("U.S. citizens, or Permanent residents"), false,
      "nor the citizenship rule only the private page states");
    assert.ok(detail.evidence.every((row) => row.sourceUrl === LIVE_SURP_URL));
    assert.deepEqual(detail.sources.map((row) => row.url), [LIVE_SURP_URL]);
    assert.equal(detail.eligibility.some((row) => /citizens/i.test(row.criterion)), false);

    /** The card carries one quote, not the page: prose late in the document never reaches it. */
    const surpDocument = await documentFor(m, LIVE_SURP_URL);
    const lateSentence = "Transcripts must be";
    assert.ok(surpDocument.textExcerpt.indexOf(lateSentence) > 480,
      "the stored excerpt keeps prose well past the card's limit");
    assert.ok(surpDocument.textExcerpt.length <= m.DOCUMENT_EXCERPT_LIMIT,
      "and the excerpt is bounded, not an archive of everything the reader may not see");
    const view = await m.getOpportunityView(strangerId, surpRow);
    assert.equal(view.description.includes(lateSentence), false,
      "`quote_only` gives the reader the source's own quote, never the rest of the page");
    assert.ok(view.description.length <= 480);
    assert.equal(view.description, detail.evidence.find((row) => row.field === "description").quote);
    assert.equal(view.organizerName, CWRU_ORGANIZER);

    /** The list and search surfaces answer for the same policy. */
    const listed = await m.listOpportunityViews(strangerId, { limit: 50 });
    const listedIds = listed.map((row) => row.id);
    assert.ok(listedIds.includes(surpRow.id), "the published card is in the shared catalog");
    assert.equal(listedIds.includes(cansurRow.id), false, "the private one is not");
    const searched = await m.listOpportunityViews(strangerId, { q: "cansur", limit: 50 });
    assert.equal(searched.some((row) => row.id === cansurRow.id), false,
      "and searching its name does not surface a card the reader may not see");
    assertNoSecrets(JSON.stringify(listed), suffix, "the stranger's list body");

    /** The run owner still reads their own private discovery: the difference is visibility, not extraction. */
    const ownerDetail = await m.getOpportunityDetail(ownerId, cansurRow);
    assert.ok(ownerDetail, "the owner's own run keeps its private source readable");
    assert.ok(ownerDetail.evidence.some((row) => row.sourceUrl === LIVE_CANSUR_URL));
    const cansurDocument = await documentFor(m, LIVE_CANSUR_URL);
    assert.equal((await claimsFor(m, cansurDocument.id)).length, 8,
      "every fact the private page states is still on record, with its quote and its locator");
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId],
      documentUrls: [LIVE_SURP_URL, LIVE_CANSUR_URL],
    });
  }
});

test("O12. a changed edition and a takedown keep every historical claim, quote and locator", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const LIVE_SURP_URL = surpUrl(suffix);
  const ownerId = await seedUser(m, "cwrown12", suffix);
  const strangerId = await seedUser(m, "cwrown12other", suffix);
  const captured = capturedPage(m, "SURP", LIVE_SURP_URL);
  const fetched = [];
  const opportunityIds = [];
  const runIds = [];
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  const withdrawnEnv = {
    APPROVED_PUBLISHER_DOMAINS: SHIPPED_APPROVAL,
    APPROVED_PUBLISHER_ALIASES: CWRU_ALIAS_LIST,
  };

  /** The same page a week later, with the closing day moved: a new edition, not a new fact key. */
  const revisedText = captured.text.replaceAll("Jan. 15th, 2027", "Jan. 22nd, 2027");
  const revised = {
    url: LIVE_SURP_URL,
    title: captured.title,
    text: revisedText,
    links: captured.links,
    retrievedAt: new Date(NOW.getTime() + 1_000),
    html: caseServedPageHtml({
      url: LIVE_SURP_URL,
      title: captured.title,
      siteName: LIVE_SURP_SITE_NAME,
      publishedAt: "2026-11-02T09:00:00-05:00",
      hostBound: false,
      text: revisedText,
    }),
  };

  try {
    const firstRun = await makeRun(m, ownerId, "summer undergraduate research program");
    runIds.push(firstRun);
    await runSourceJob(m, firstRun, [searchCandidate(captured.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, captured]]), fetched);
    const source = await sourceFor(m, LIVE_SURP_URL);
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public");
    assert.equal(source.authorityReason, "organizer_primary_page",
      "the first captured edition publishes on its host-bound identity");
    const firstDocument = await documentFor(m, LIVE_SURP_URL);
    const firstClaims = await claimsFor(m, firstDocument.id);
    assert.equal(firstClaims.length, SURP_FACT_KEYS.length);
    const firstDeadline = firstClaims.find((claim) => claim.factKey === "deadline");
    const firstEvidence = await evidenceIdsOf(m, source.opportunityId);
    const trailBefore = await eventTrail(m, source.id);

    const secondRun = await makeRun(m, ownerId, "summer undergraduate research program");
    runIds.push(secondRun);
    await runSourceJob(m, secondRun, [searchCandidate(revised.title, LIVE_SURP_URL, suffix)],
      new Map([[LIVE_SURP_URL, revised]]), fetched);
    const secondEvent = await runEventFor(m, secondRun, LIVE_SURP_URL);
    assert.equal(secondEvent.metadata.publicationRule, "official_source_published");
    assert.equal(secondEvent.metadata.claimsSuperseded, SURP_FACT_KEYS.length,
      "a new edition retires the prior current claim for each fact it states again");
    const secondDocument = await documentById(m, secondEvent.metadata.documentId);
    assert.notEqual(secondDocument.id, firstDocument.id);
    assert.equal((await documentsFor(m, LIVE_SURP_URL)).length, 2, "both editions are kept");
    assert.equal((await sourcesFor(m, LIVE_SURP_URL)).length, 1, "and they belong to one source");
    const revisedSource = await sourceFor(m, LIVE_SURP_URL);
    assert.equal(revisedSource.visibility, "public");
    assert.equal(revisedSource.authorityReason, "operator_confirmed_primary_page",
      "the revised fixture has no host-bound identity, so its publication now rests on exact-page confirmation");

    const history = await claimsOfOpportunity(m, source.opportunityId);
    assert.equal(history.length, SURP_FACT_KEYS.length * 2, "§6.12 — nothing historical is deleted");
    const kept = history.find((claim) => claim.id === firstDeadline.id);
    assert.ok(kept, "the first deadline claim is still on record");
    assert.equal(kept.quote, SURP_DEADLINE_QUOTE);
    assert.equal(kept.normalizedValue, "2027-01-15");
    assert.equal(kept.originalValue, "Jan. 15th, 2027");
    assert.equal(kept.documentId, firstDocument.id);
    assert.equal(firstDocument.textExcerpt.slice(kept.locator.charStart, kept.locator.charEnd), kept.quote,
      "and its locator still points at the exact characters of the edition it came from");
    assert.ok(kept.supersededAt, "it is retired, not rewritten");
    assert.ok(kept.supersededByClaimId);
    const current = history.find((claim) => claim.id === kept.supersededByClaimId);
    assert.equal(current.documentId, secondDocument.id);
    assert.equal(current.normalizedValue, "2027-01-22");
    assert.equal(current.supersededAt, null);
    assert.equal(current.claimStatus, "stated");
    const supersededEvents = await eventsOf(m, source.id, "claim_superseded");
    assert.equal(supersededEvents.length, 1);
    assert.equal(supersededEvents[0].details.count, SURP_FACT_KEYS.length);
    assert.ok(supersededEvents[0].details.claimIds.includes(firstDeadline.id));
    assert.deepEqual(await evidenceIdsOf(m, source.opportunityId), firstEvidence,
      "the evidence rows are the same rows, now linked to the current claim");
    assert.equal((await opportunityFor(m, source.opportunityId)).deadline.toISOString(), "2027-01-22T23:59:59.999Z",
      "the card shows the current edition's date, and only that one");
    const publicDetail = await m.getOpportunityDetail(strangerId, await opportunityFor(m, source.opportunityId));
    assert.equal(publicDetail.evidence.filter((row) => row.field === "deadline").length, 1);
    assert.equal(publicDetail.evidence.find((row) => row.field === "deadline").quote,
      "Applications will be accepted Nov. 1st, 2026 - Jan. 22nd, 2027");

    /** Taking the page down keeps the whole history: both editions, every claim, every event. */
    const applied = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [source.id], apply: true, env: withdrawnEnv,
    });
    const appliedItem = applied.items.find((row) => row.sourceId === source.id);
    assert.ok(appliedItem, "the target source is included in the scoped reevaluation");
    assert.equal(appliedItem.demotes, true);
    assert.equal(applied.demoted.some((row) => row.sourceId === source.id), true);
    assert.equal((await sourceFor(m, LIVE_SURP_URL)).visibility, "run_private");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
    assert.equal((await opportunityFor(m, source.opportunityId)).deadline, null);
    assert.equal((await claimsOfOpportunity(m, source.opportunityId)).length, history.length);
    assert.equal((await documentsFor(m, LIVE_SURP_URL)).length, 2);
    assert.deepEqual(await evidenceIdsOf(m, source.opportunityId), firstEvidence);
    const trailAfter = await eventTrail(m, source.id);
    for (const event of trailBefore) {
      const keptEvent = trailAfter.find((row) => row.id === event.id);
      assert.ok(keptEvent, `the earlier ${event.eventType} event survives the takedown`);
      assert.deepEqual(keptEvent.details, event.details);
    }
    const ownerDetail = await m.getOpportunityDetail(ownerId, await opportunityFor(m, source.opportunityId));
    assert.ok(ownerDetail, "the owner still reads their own run's private source");
    assert.ok(ownerDetail.evidence.some((row) => row.quote === SURP_DEADLINE_QUOTE
      || row.quote === "Applications will be accepted Nov. 1st, 2026 - Jan. 22nd, 2027"),
    "and the quotes are still there to read");
  } finally {
    restore();
    await cleanup(m, {
      opportunityIds, runIds, userIds: [ownerId, strangerId], documentUrls: [LIVE_SURP_URL],
    });
  }
});
