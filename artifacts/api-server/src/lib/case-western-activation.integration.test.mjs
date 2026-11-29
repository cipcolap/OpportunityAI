import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

register("./test/ts-extension-hooks.mjs", import.meta.url);

import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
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
  LIVE_CANSUR_PUBLISHED_AT,
  LIVE_CANSUR_PUBLISHED_AT_DECLARED,
  LIVE_CANSUR_SITE_NAME,
  LIVE_CANSUR_TEXT,
  LIVE_CANSUR_TITLE,
  LIVE_CANSUR_URL,
  LIVE_SURP_PUBLISHED_AT,
  LIVE_SURP_PUBLISHED_AT_DECLARED,
  LIVE_SURP_SITE_NAME,
  LIVE_SURP_TEXT,
  LIVE_SURP_TITLE,
  LIVE_SURP_URL,
  caseProgramText,
  caseServedPageHtml,
} from "./test/case-western-fixtures.mjs";


const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

/**
 * P0.5 §1 — the operator approval for `case.edu`, exercised through the real
 * worker path rather than a standalone function: `executeSourceJob` → the
 * Official Page adapter → publisher trust → authority → claims → projection →
 * the central publication policy → visibility.
 *
 * Two kinds of page appear here and they are not the same evidence. C2, C3 and
 * C4 replay the metadata a live Case Western page actually served (recorded in
 * `docs/P0_5_CWRU_DISCOVERY_REPORT.md`) and assert that it stays private, with
 * the body text the pre-fix reader kept. C10 replays the same two pages as the
 * captured HTML through that now-fixed reader. C1, C5–C9 are fixtures that
 * construct the conditions a live page did not meet, so the mechanism itself is
 * proved without claiming the university serves them.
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
    import("./sources/page-metadata.ts"),
    import("./sources/official-page.ts"),
    import("./sources/registry.ts"),
    import("./sources/types.ts"),
    import("./research-source.ts"),
    import("./provenance/publication.ts"),
    import("./provenance/publisher-trust.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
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

function stubPageAdapter(m, pages, fetched) {
  return new m.OfficialPageAdapter({
    fetchPage: async (url) => {
      const page = pages.get(url);
      assert.ok(page, `the stubbed reader was asked for an unknown URL: ${url}`);
      fetched.push(url);
      const publication = m.extractPagePublicationSignals({
        html: page.html,
        host: new URL(url).hostname,
        canonicalUrl: m.canonicalizeSourceUrl(url),
        now: NOW,
      });
      return {
        finalUrl: url,
        title: page.title,
        domain: new URL(url).hostname,
        retrievedAt: NOW,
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
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the Case Western fixture for another run.");
  }
  throw new Error("Could not claim the fixture's own source job.");
}

/** One real source job, exactly as the worker loop runs it. */
async function runSourceJob(m, runId, candidates, pages, fetched, workerTag = "cwr") {
  const jobId = await insertDueJob(m, runId);
  const job = await claimSpecificJob(m, `${workerTag}_worker_${runId.slice(0, 8)}`, jobId);
  await m.executeSourceJob(job, undefined, {
    adapter: stubSearchAdapter(m, candidates),
    pageAdapter: stubPageAdapter(m, pages, fetched),
  });
  return jobId;
}

async function candidateRow(m, runId, url) {
  const [row] = await m.db.select().from(m.researchCandidatesTable)
    .where(and(eq(m.researchCandidatesTable.runId, runId), eq(m.researchCandidatesTable.canonicalUrl, url)));
  return row;
}

async function sourceFor(m, url) {
  const [row] = await m.db.select().from(m.opportunitySourcesTable)
    .where(inArray(m.opportunitySourcesTable.url, [url]));
  return row;
}

async function documentFor(m, url) {
  const [row] = await m.db.select().from(m.sourceDocumentsTable)
    .where(inArray(m.sourceDocumentsTable.canonicalUrl, [url]))
    .orderBy(desc(m.sourceDocumentsTable.createdAt))
    .limit(1);
  return row;
}

async function opportunityFor(m, id) {
  const [row] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, id));
  return row;
}

async function visibilityEvent(m, sourceId) {
  const [row] = await m.db.select().from(m.sourceEventsTable)
    .where(and(
      eq(m.sourceEventsTable.sourceId, sourceId),
      eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
  return row;
}

async function persistedRunEvents(m, runId) {
  return m.db.select().from(m.agentEventsTable)
    .where(and(eq(m.agentEventsTable.runId, runId), eq(m.agentEventsTable.kind, "candidate_persisted")));
}

async function heldDecision(m, runId, url) {
  const events = await persistedRunEvents(m, runId);
  const runEvent = events.find((row) => row.metadata?.url === url);
  assert.ok(runEvent, "the run audit records the decision");
  const trust = m.resolvePublisherTrust({
    host: runEvent.metadata.domain,
    declaredPublisher: (await documentFor(m, url)).publisherName,
  });
  return { runEvent, trust };
}

async function claimsFor(m, documentId) {
  return m.db.select().from(m.factClaimsTable).where(eq(m.factClaimsTable.documentId, documentId));
}

test("C1. the approved Case Western host publishes through the worker as the university's own page", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrown", suffix);
  const strangerId = await seedUser(m, "cwrstranger", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${CWRU_HOST}/${suffix}/summer-undergraduate-research-program`;
  const title = `Summer Undergraduate Research Program ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text: caseProgramText(title, suffix),
        html: caseServedPageHtml({
          url,
          title,
          siteName: CWRU_ORGANIZER,
          publishedAt: "2026-10-20T09:00:00-04:00",
          hostBound: true,
          text: caseProgramText(title, suffix),
        }),
      }],
    ]), fetched);

    const candidate = await candidateRow(m, runId, url);
    assert.equal(candidate.status, "persisted");
    const source = await sourceFor(m, url);
    assert.ok(source, "the worker persisted the source");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public",
      "the operator record, the organizer the page binds, a declared date and a current cycle");
    assert.equal(source.authority, "official_primary");
    assert.equal(source.authorityReason, "organizer_primary_page");
    assert.equal(source.reusePolicy, "quote_only", "permission to publish a card is not permission to copy the page");

    const event = await visibilityEvent(m, source.id);
    assert.equal(event.details.ruleId, "official_source_published");
    assert.equal(event.details.publisherTrust, "approved_publisher_domain",
      "the operator's record decided, not anything the page said about itself");
    assert.equal(event.details.termsStatus, "allowed");

    const document = await documentFor(m, url);
    assert.equal(document.publisherName, CWRU_ORGANIZER);
    assert.equal(document.cycleState, "current");
    assert.equal(new Date(document.publishedAt).getUTCFullYear(), 2026,
      "the date the page declared for itself, not the retrieval date");

    const claims = await claimsFor(m, document.id);
    for (const claim of claims) {
      assert.equal(claim.extractionMethod, "deterministic_rule");
      assert.equal(claim.extractionModel, null, "no model filled a gap the page left");
    }
    const deadline = claims.find((claim) => claim.factKey === "deadline");
    assert.ok(deadline, "the closing date the page states is kept as a claim with its quote");
    assert.equal(deadline.claimStatus, "stated");
    assert.equal(deadline.normalizedValue, `${NOW.getUTCFullYear() + 1}-01-15`);
    assert.match(deadline.quote, /^Applications close on January 15, \d{4}\.$/);

    /**
     * P0.5.2 §6 — the page pays the student; it never charges the student. The
     * shipped pattern used to match any currency amount, so this sentence filed
     * the organizer's stipend as an applicant's cost and a published card showed
     * $5,000 the applicant never owes. A funding sentence now states no cost, and
     * `costAmount` keeps its unknown representation.
     */
    assert.equal(claims.filter((claim) => claim.factKey.startsWith("cost.")).length, 0,
      "a stipend is not a cost, and no other sentence on this page names a fee");
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.deadline?.toISOString().slice(0, 10),
      `${NOW.getUTCFullYear() + 1}-01-15`, "a stated deadline on a published official page projects onto the card");
    assert.equal(opportunity.organizerWebsite, null,
      "nothing states the organizer's site as a fact, so nothing is projected");
    assert.deepEqual(opportunity.countries, [], "the page states no citizenship rule, so eligibility stays empty");
    assert.equal(opportunity.eligibilityStatus, "unknown", "and unverified");
    assert.equal(opportunity.costAmount, null, "so the card shows no amount at all");
    assert.equal(opportunity.costCurrency, null, "and no currency for an amount that was never stated");
    assert.equal(opportunity.isFree, null, "and no sentence said the program is free, so that stays unknown");

    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true);
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("C2. the live SURP page naming its department stays private on the organizer binding", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrsite", suffix);
  const strangerId = await seedUser(m, "cwrsiteother", suffix);
  const runId = await makeRun(m, userId, "summer undergraduate research");
  const url = `https://${CWRU_HOST}/${suffix}/medicine/pharmacology/summer-undergraduate-research-program`;
  const title = LIVE_SURP_TITLE;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(null);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text: LIVE_SURP_TEXT,
        html: caseServedPageHtml({
          url,
          title,
          siteName: LIVE_SURP_SITE_NAME,
          publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
          hostBound: true,
          text: "<p>Skip to main content</p>",
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the page is stored for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    assert.equal(source.authority, "unknown");

    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(runEvent.metadata.publicationGranted, false);
    assert.equal(trust.ruleId, "approved_publisher_organizer_mismatch",
      "the breadcrumb names a department, and the approval answers for one organization");
    assert.equal(trust.state, "ambiguous");

    const document = await documentFor(m, url);
    assert.equal(document.publishedAt.toISOString(), LIVE_SURP_PUBLISHED_AT.toISOString(),
      "the date it declares is read correctly, so the hold is not a missing signal");
    assert.equal(document.cycleState, "unknown", "and the body it served states no program year");

    const claims = await claimsFor(m, document.id);
    assert.equal(claims.filter((claim) => claim.factKey === "deadline").length, 0,
      "no deadline is invented for a page whose prose the reader never received");
    assert.equal(claims.filter((claim) => claim.factKey.startsWith("cost.")).length, 0);
    assert.equal(claims.filter((claim) => claim.factKey.startsWith("eligibility.")).length, 0);
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.deadline, null);
    assert.equal(opportunity.costAmount, null);
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreAliases();
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("C3. the Case Comprehensive Cancer Center is not automatically the approved organizer", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrcancer", suffix);
  const strangerId = await seedUser(m, "cwrcancerother", suffix);
  const runId = await makeRun(m, userId, "cancer summer research");
  const url = `https://${CWRU_HOST}/${suffix}/cancer/training-education/cansur`;
  const title = LIVE_CANSUR_TITLE;
  const text = LIVE_CANSUR_TEXT;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(CWRU_ALIAS_LIST);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text,
        html: caseServedPageHtml({
          url,
          title,
          siteName: LIVE_CANSUR_SITE_NAME,
          publishedAt: LIVE_CANSUR_PUBLISHED_AT_DECLARED,
          hostBound: true,
          text: `<p>${text}</p>`,
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the center's own page is still stored for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private",
      "a multi-partner center is not the approved organization until an operator says so");
    assert.notEqual(source.authority, "official_primary");

    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(trust.ruleId, "approved_publisher_organizer_mismatch",
      "the Pharmacology alias is on the environment and does not reach this page: it names a "
      + "different publisher, and one approved unit's record is not the university's blanket consent");
    assert.equal(trust.alias, null, "and no alias was matched, so none is reported");

    const document = await documentFor(m, url);
    assert.equal(document.publishedAt.toISOString(), LIVE_CANSUR_PUBLISHED_AT.toISOString(),
      "the date the center declares for itself is read and stored, so the hold is not a missing signal");
    assert.equal(document.publisherKey, "publisher:case comprehensive cancer center school of medicine case western reserve university",
      "the center is grouped as its own publisher, never folded into the university's");
    const claims = await claimsFor(m, document.id);
    assert.equal(claims.filter((claim) => claim.factKey.startsWith("cost.")).length, 0,
      "P0.5.2 §6 — the $5,000 this page states is money the program pays out, so it is no longer "
      + "filed as a cost the applicant pays in, and nothing on the page names a fee");
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.costAmount, null, "a private source projects nothing onto a shared card");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreAliases();
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("C4. an unapproved Case subdomain, including the application portal, gains nothing", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwresub", suffix);
  const strangerId = await seedUser(m, "cwresubother", suffix);
  const runId = await makeRun(m, userId, "summer research application");
  const portalUrl = `https://med-ed.case.edu/${suffix}/apply/surp`;
  const portalTitle = `SURP Application Portal ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(CWRU_ALIAS_LIST);

  try {
    await runSourceJob(m, runId, [searchCandidate(portalTitle, portalUrl, suffix)], new Map([
      [portalUrl, {
        title: portalTitle,
        text: caseProgramText(portalTitle, suffix),
        // The portal declares the same university, with the same metadata a
        // trusted page would carry: the host alone decides.
        html: caseServedPageHtml({
          url: portalUrl,
          title: portalTitle,
          siteName: CWRU_ORGANIZER,
          publishedAt: "2026-10-20T09:00:00-04:00",
          hostBound: true,
          text: caseProgramText(portalTitle, suffix),
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, portalUrl);
    assert.ok(source, "the run keeps what it fetched");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    const { runEvent, trust } = await heldDecision(m, runId, portalUrl);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(trust.ruleId, "no_approved_publisher_record",
      "`case.edu` being approved says nothing about `med-ed.case.edu`, and the Pharmacology alias "
      + "names the exact host too, so a subdomain gains nothing from either record");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreAliases();
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [portalUrl] });
  }
});

test("C5. www.case.edu answers to the same operator record, and that is the whole exception", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrwww", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://www.case.edu/${suffix}/summer-undergraduate-research-program`;
  const title = `Summer Undergraduate Research Program www ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text: caseProgramText(title, suffix),
        html: caseServedPageHtml({
          url,
          title,
          siteName: CWRU_ORGANIZER,
          publishedAt: "2026-10-20T09:00:00-04:00",
          hostBound: true,
          text: caseProgramText(title, suffix),
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source);
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public",
      "the normalization strips one leading `www.` before matching, so this is the approved site");
    assert.equal(m.resolvePublisherTrust({ host: "www.case.edu", declaredPublisher: CWRU_ORGANIZER }).entry.host, CWRU_HOST);

    const subdomain = await sourceFor(m, `https://med-ed.case.edu/${suffix}/apply/surp`);
    assert.equal(subdomain, undefined, "and no other subdomain was fetched or approved by that record");
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("C6. page metadata naming the approved organizer never establishes ownership by itself", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrselfbound", suffix);
  const strangerId = await seedUser(m, "cwrselfother", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${CWRU_HOST}/${suffix}/unbound-program-page`;
  const title = `Unbound Case Program Page ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text: caseProgramText(title, suffix),
        html: caseServedPageHtml({
          url,
          title,
          siteName: CWRU_ORGANIZER,
          publishedAt: "2026-10-20T09:00:00-04:00",
          // The organization identifies itself as a different institution, so
          // nothing on the page binds this publisher to this host.
          hostBound: false,
          text: caseProgramText(title, suffix),
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the fetched page is kept for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(m.resolvePublisherTrust({ host: CWRU_HOST, declaredPublisher: CWRU_ORGANIZER }).trusted, true,
      "the operator's record is satisfied by the host and the declared organizer");
    assert.equal(source.visibility, "run_private",
      "and the page is still held: metadata alone is not ownership");
    assert.equal(source.authority, "unknown");
    assert.equal(source.authorityReason, "insufficient_signals");

    const { runEvent } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "authority_not_official",
      "the failure is the ownership signal, reported after the operator's facts passed");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("C7. a re-fetch of the approved page creates no duplicate", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrdedupe", suffix);
  const strangerId = await seedUser(m, "cwrdedupeother", suffix);
  const firstRunId = await makeRun(m, userId, "summer research programme");
  const secondRunId = await makeRun(m, userId, "summer research programme again");
  const url = `https://${CWRU_HOST}/${suffix}/repeated-program-page`;
  const title = `Repeated Case Program Page ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);

  const pages = new Map([[url, {
    title,
    text: caseProgramText(title, suffix),
    html: caseServedPageHtml({
      url,
      title,
      siteName: CWRU_ORGANIZER,
      publishedAt: "2026-10-20T09:00:00-04:00",
      hostBound: true,
      text: caseProgramText(title, suffix),
    }),
  }]]);

  try {
    await runSourceJob(m, firstRunId, [searchCandidate(title, url, suffix)], pages, fetched, "cwrfirst");
    const first = await sourceFor(m, url);
    assert.ok(first, "the first fetch created the record");
    assert.equal(first.visibility, "public");
    opportunityIds.push(first.opportunityId);

    await runSourceJob(m, secondRunId, [searchCandidate(title, url, suffix)], pages, fetched, "cwrsecond");

    const sources = await m.db.select().from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.url, [url]));
    assert.equal(sources.length, 1, "the second fetch attached to the same source rather than creating another");
    assert.equal(sources[0].opportunityId, first.opportunityId);
    const [sourceCount] = await m.db.select({ value: sql`count(*)::int` }).from(m.opportunitySourcesTable);
    const documents = await m.db.select().from(m.sourceDocumentsTable)
      .where(inArray(m.sourceDocumentsTable.canonicalUrl, [url]));
    assert.equal(documents.length, 1, "and the identical page is stored once");
    assert.ok(sourceCount.value >= 1);

    const opportunities = await m.db.select().from(m.opportunitiesTable)
      .where(inArray(m.opportunitiesTable.id, [first.opportunityId]));
    assert.equal(opportunities.length, 1);
    assert.equal(opportunities[0].title, title, "a re-fetch does not rename the card");
    assert.equal(await m.isOpportunityVisible(strangerId, first.opportunityId), true);
  } finally {
    restoreApproval();
    await cleanup(m, {
      opportunityIds,
      runIds: [firstRunId, secondRunId],
      userIds: [userId, strangerId],
      documentUrls: [url],
    });
  }
});

test("C8. a page stating no publication date is held, and its deadline is never used as one", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrnodate", suffix);
  const strangerId = await seedUser(m, "cwrnodateother", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${CWRU_HOST}/${suffix}/undated-program-page`;
  const title = `Undated Case Program Page ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text: caseProgramText(title, suffix),
        html: caseServedPageHtml({
          url,
          title,
          siteName: CWRU_ORGANIZER,
          publishedAt: null,
          hostBound: true,
          text: caseProgramText(title, suffix),
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the run keeps its own fetch");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    assert.equal(source.authority, "unknown",
      "ownership and cycle are proved, yet no official tier is granted to a page that declares no date");
    assert.equal(source.authorityReason, "publication_not_recorded");

    const document = await documentFor(m, url);
    assert.equal(document.publishedAt, null, "not the retrieval date, and not the application deadline");
    const { runEvent } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "authority_not_official",
      "the tier the page could not earn is the fact the chain reports");
    assert.equal(runEvent.metadata.publicationGranted, false);
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("C9. a sponsor named on the approved host is refused by the same organizer binding", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrsponsor", suffix);
  const strangerId = await seedUser(m, "cwrsponsorother", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${CWRU_HOST}/${suffix}/aspet-sponsored-program`;
  const title = `ASPET Sponsored Summer Research ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, {
        title,
        text: caseProgramText(title, suffix),
        html: caseServedPageHtml({
          url,
          title,
          siteName: ASPET,
          jsonLdName: ASPET,
          publishedAt: "2026-10-20T09:00:00-04:00",
          hostBound: true,
          text: caseProgramText(title, suffix),
        }),
      }],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the sponsored page is stored for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private",
      "a program Case hosts and a sponsor pays for is not the sponsor's own publication");
    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(trust.ruleId, "approved_publisher_organizer_mismatch");
    const document = await documentFor(m, url);
    assert.equal(document.publisherName, ASPET, "the sponsor is recorded as the page's publisher, not the organizer");
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.organizerName, CWRU_HOST,
      "the card's organizer field carries the host it was fetched from, never the sponsor");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

/**
 * P0.5.1 §4, rewritten for P0.5.2 — the two live pages replayed as the bytes the
 * publisher served, through the same worker path the live check used. C2 and C3
 * replay what the reader kept *before* the class-token fix; this one lets the
 * shipped reader work on the captured HTML, so the assertions are about what the
 * pipeline can honestly say about a real page today: the prose arrives, the
 * cycle, the deadline, the eligibility rules and the requirement list are read
 * out of it, the page is classified as what it is, and the organizer binding is
 * the only thing still holding the page private.
 *
 * `claims` is the complete set the deterministic extractor is expected to state
 * about each page, so a fact appearing or disappearing is a test failure rather
 * than a silent drift in what the catalog claims to know.
 */
const CAPTURED_PAGES = [
  {
    key: "SURP",
    file: "case-edu-surp.html",
    url: LIVE_SURP_URL,
    siteName: LIVE_SURP_SITE_NAME,
    publisherKey: "publisher:pharmacology school of medicine case western reserve university",
    publishedAt: LIVE_SURP_PUBLISHED_AT,
    cycleState: "current",
    deadline: { original: "Jan. 15th, 2027", normalized: "2027-01-15" },
    claims: {
      "eligibility.education": "rising juniors and seniors",
      "eligibility.fields": "biomedical sciences",
      "requirements.reference-letters": "Two reference letters",
      "requirements.transcripts": "Transcripts",
      deadline: "2027-01-15",
      description: "For nearly 40 years, the Department of Pharmacology has sponsored a Summer Undergraduate Research Program (SURP) designed to introduce college students to basic laboratory research.",
    },
  },
  {
    key: "CanSUR",
    file: "case-edu-cansur.html",
    url: LIVE_CANSUR_URL,
    siteName: LIVE_CANSUR_SITE_NAME,
    publisherKey: "publisher:case comprehensive cancer center school of medicine case western reserve university",
    publishedAt: LIVE_CANSUR_PUBLISHED_AT,
    cycleState: "current",
    deadline: { original: "January 15, 2027", normalized: "2027-01-15" },
    claims: {
      "eligibility.education": "undergraduate students",
      "requirements.citizenship": "U.S. citizens, or Permanent residents",
      "requirements.transcripts": "A copy of your transcripts",
      "requirements.reference-letters": "two references",
      "requirements.preferred-mentors": "ranked list of top five preferred mentors",
      "requirements.essay-questions": "Responses to three application essay questions",
      deadline: "2027-01-15",
      description: "Launch Your Future in Cancer Research",
    },
  },
];

function capturedPage(m, entry, suffix) {
  const url = `https://${CWRU_HOST}/${suffix}${new URL(entry.url).pathname}`;
  const sourceHtml = readFileSync(new URL(`./test/fixtures/${entry.file}`, import.meta.url), "utf8");
  const html = sourceHtml.replaceAll(entry.url, url);
  const read = m.extractReadablePage(html, entry.key, url);
  return { ...entry, url, html, title: read.title, text: read.textContent, links: read.links };
}

test("C10. the bytes the two live Case pages serve now reach the pipeline intact, and the organizer binding is all that still holds them", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwrlivereplay", suffix);
  const strangerId = await seedUser(m, "cwrlivereplayother", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(null);

  const readable = CAPTURED_PAGES.map((entry) => capturedPage(m, entry, suffix));

  try {
    await runSourceJob(
      m,
      runId,
      readable.map((page) => searchCandidate(page.title, page.url, suffix)),
      new Map(readable.map((page) => [page.url, page])),
      fetched,
    );

    assert.deepEqual(fetched.sort(), readable.map((page) => page.url).sort(),
      "the job visited the two approved pages and nothing else");

    for (const page of readable) {
      const source = await sourceFor(m, page.url);
      assert.ok(source, `${page.key} is stored for the run that fetched it`);
      opportunityIds.push(source.opportunityId);

      const document = await documentFor(m, page.url);
      assert.equal(document.contentLength, Buffer.byteLength(page.text, "utf8"),
        `${page.key}: what the reader extracted is byte-for-byte what the document stored`);
      assert.equal(document.publisherName, page.siteName,
        `${page.key}: the page's own breadcrumb is stored as its declared publisher, unchanged`);
      assert.equal(document.publisherKey, page.publisherKey,
        `${page.key}: the declared publisher groups on its own name, never on the university's`);
      assert.equal(document.publishedAt.toISOString(), page.publishedAt.toISOString(),
        `${page.key}: the date the page declares is the date recorded`);
      assert.equal(document.pageKind, "program_page",
        `${page.key}: P0.5.2 §4 — this page describes a program, and naming the portal it sends students to `
        + "no longer reclassifies it as one");
      assert.equal(document.cycleState, page.cycleState,
        `${page.key}: P0.5.2 §5 — the cycle is read from the program year the page itself names`);

      const { runEvent, trust } = await heldDecision(m, runId, page.url);
      assert.equal(trust.ruleId, "approved_publisher_organizer_mismatch",
        `${page.key}: with only the host record in force, a unit of the approved university is not the approved organizer`);
      assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted",
        `${page.key}: the first objection publication-v2 reaches is the publisher, not the prose`);
      assert.equal(source.visibility, "run_private");
      assert.equal(source.authority, "unknown");

      const claims = await claimsFor(m, document.id);
      assert.deepEqual(claims.map((claim) => claim.factKey).sort(), Object.keys(page.claims).sort(),
        `${page.key}: the facts on record are exactly the facts this page states — nothing inferred to fill a gap, `
        + "nothing the page said left unclaimed");
      for (const claim of claims) {
        assert.equal(claim.extractionMethod, "deterministic_rule", `${page.key}/${claim.factKey}`);
        assert.equal(claim.extractionModel, null, `${page.key}/${claim.factKey}: no model filled anything in`);
        assert.equal(claim.claimStatus, "stated", `${page.key}/${claim.factKey}`);
        assert.equal(page.claims[claim.factKey], claim.normalizedValue,
          `${page.key}/${claim.factKey}: the value the catalog would show is the value the page states`);
        assert.equal(document.textExcerpt.slice(claim.locator.charStart, claim.locator.charEnd), claim.quote,
          `${page.key}/${claim.factKey}: the locator points at the exact characters the quote was taken from`);
      }
      assert.equal(claims.filter((claim) => claim.factKey.startsWith("cost.")).length, 0,
        `${page.key}: P0.5.2 §6 — the $5,000 stipend is money the program pays out, so it states no cost `
        + "the applicant pays in, and no fee is claimed for a fee the page never names");
      assert.equal(claims.filter((claim) => claim.factKey === "eligibility.countries").length, 0,
        `${page.key}: §3 — a citizenship rule stated as a requirement is never guessed into an international-eligibility claim`);

      const opportunity = await opportunityFor(m, source.opportunityId);
      assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false,
        `${page.key}: an unrelated reader is not shown a page the operator never approved`);
      assert.equal(opportunity.organizerName, CWRU_HOST,
        `${page.key}: §7 — the card names the fetched host, because the contract has no field that separates `
        + "the organizer, the host and the sponsor; recorded as the limitation this phase documents, not re-keys");
      assert.equal(opportunity.deadline, null, `${page.key}: a private source projects no deadline, claim or all`);
      assert.equal(opportunity.costAmount, null, `${page.key}: a private source projects no cost`);
    }

    const surp = readable.find((page) => page.key === "SURP");
    const cansur = readable.find((page) => page.key === "CanSUR");

    assert.ok(surp.text.length > 1_400,
      "SURP's prose arrives: the department's own description, the window and the deadline sentence are all there");
    assert.match(surp.text, /Application Deadline Jan\.\s+15th, 2027/);
    assert.match(surp.text, /Applications will be accepted Nov\.\s+1st, 2026 - Jan\.\s+15th, 2027/);
    const surpDocument = await documentFor(m, surp.url);
    const surpClaims = await claimsFor(m, surpDocument.id);
    assert.equal(surpDocument.cycleState, "current",
      "and the cycle SURP states — 2027 — is read, which the pre-fix shell could not");
    const surpDeadline = surpClaims.find((claim) => claim.factKey === "deadline");
    assert.ok(surpDeadline,
      "P0.5.2 §2 — the period inside the abbreviation `Jan.` no longer ends the sentence, so the closing "
      + "date the department states is finally on the record");
    assert.equal(surpDeadline.normalizedValue, "2027-01-15");
    assert.equal(surpDeadline.originalValue, "Jan. 15th, 2027",
      "the abbreviation and the ordinal are kept exactly as the page wrote them");
    assert.equal(surpDeadline.quote, "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027",
      "and the deadline taken from an acceptance window is the day it closes, never the day it opens");
    assert.equal(surpClaims.filter((claim) => claim.normalizedValue === "2026-11-01").length, 0,
      "the day applications open states no deadline, so it becomes no claim");

    assert.ok(cansur.text.length > 7_000,
      "CanSUR's prose arrives, including its eligibility rule and its stipend");
    assert.match(cansur.text, /U\.S\. citizens, or\s+Permanent residents/);
    const cansurDocument = await documentFor(m, cansur.url);
    assert.equal(cansurDocument.cycleState, "current",
      "P0.5.2 §5 — `contributing to ongoing cancer studies` is a duty in a list, not a schedule; the cycle "
      + "now comes from the 2027 edition the page names, not from one word of research prose");
    const cansurClaims = await claimsFor(m, cansurDocument.id);
    const cansurDeadline = cansurClaims.find((claim) => claim.factKey === "deadline");
    assert.ok(cansurDeadline, "and the phrasing this page uses — `open until` — is read too");
    assert.equal(cansurDeadline.normalizedValue, "2027-01-15",
      "so its closing date is as claimable as SURP's now is");
    assert.equal(cansurDeadline.quote, "Applications for 2027 are open until January 15, 2027.");
    const citizenship = cansurClaims.find((claim) => claim.factKey === "requirements.citizenship");
    assert.equal(citizenship.normalizedValue, "U.S. citizens, or Permanent residents",
      "P0.5.2 §3 — the rule the center states is kept as its own requirement, in its own words");
    assert.match(citizenship.quote, /U\.S\. citizens, or\nPermanent residents/,
      "and the quote spans the line break the page actually has");
    assert.equal(cansurClaims.filter((claim) => claim.factKey === "eligibility.countries").length, 0,
      "and the citizenship rule is kept as the requirement it states, never widened into a country claim");
  } finally {
    restoreAliases();
    restoreApproval();
    await cleanup(m, {
      opportunityIds,
      runIds: [runId],
      userIds: [userId, strangerId],
      documentUrls: readable.map((page) => page.url),
    });
  }
});

/**
 * P0.5.2 §1 + §9 — the operator's one exact alias, exercised through the same
 * worker path the live check uses. The alias answers the publisher objection;
 * the captured page's host-bound identity then supplies official authority
 * without any exact-page operator confirmation.
 */
test("C11. the exact SURP alias answers the publisher hold, and page-proven identity publishes without confirmation", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "cwralias", suffix);
  const strangerId = await seedUser(m, "cwraliasother", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const page = capturedPage(m, CAPTURED_PAGES.find((entry) => entry.key === "SURP"), suffix);
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(CWRU_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(CWRU_ALIAS_LIST);
  const restoreOwnership = setApprovedPageOwnership(null);

  try {
    await runSourceJob(m, runId, [searchCandidate(page.title, page.url, suffix)],
      new Map([[page.url, page]]), fetched);

    const source = await sourceFor(m, page.url);
    assert.ok(source, "the aliased page is stored for the run that fetched it");
    opportunityIds.push(source.opportunityId);

    const { runEvent, trust } = await heldDecision(m, runId, page.url);
    assert.equal(trust.trusted, true, "the declared publisher is the one the operator named");
    assert.equal(trust.ruleId, "approved_publisher_alias");
    assert.equal(trust.state, "verified");
    assert.equal(trust.alias.canonicalOrganizer, CWRU_ORGANIZER,
      "and the alias resolves to the organizer the host record already names, which is the only reason it applies");
    assert.equal(runEvent.metadata.publicationRule, "official_source_published",
      "C10 runs the same bytes against the host record alone and reaches `publisher_not_trusted`; this one "
      + "trusts the aliased publisher and reaches publication through the page-proven authority rule");
    assert.equal(runEvent.metadata.authority, "official_primary");
    assert.equal(runEvent.metadata.authorityRule, "organizer_primary_page",
      "the page binds its declared publisher identity to the host it was served from");
    assert.equal(runEvent.metadata.publicationGranted, true,
      "the alias answers publisher trust, while the page itself supplies the ownership signal");

    assert.equal(source.visibility, "public");
    assert.equal(source.authority, "official_primary");
    assert.equal(source.authorityReason, "organizer_primary_page");

    const document = await documentFor(m, page.url);
    assert.equal(document.pageKind, "program_page");
    assert.equal(document.cycleState, "current");
    const claims = await claimsFor(m, document.id);
    assert.equal(claims.length, Object.keys(page.claims).length,
      "the public source keeps every fact it states, with its quote and its locator");
    const opportunity = await opportunityFor(m, source.opportunityId);
    assert.equal(opportunity.deadline.toISOString(), "2027-01-15T23:59:59.999Z",
      "and the officially supported deadline reaches the shared card");
    assert.equal(opportunity.costAmount, null);
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true,
      "so an unrelated reader can see the published card");
  } finally {
    restoreOwnership();
    restoreAliases();
    restoreApproval();
    await cleanup(m, {
      opportunityIds,
      runIds: [runId],
      userIds: [userId, strangerId],
      documentUrls: [page.url],
    });
  }
});
