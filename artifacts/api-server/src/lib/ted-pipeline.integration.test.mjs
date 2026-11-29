import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import {
  cleanupRun,
  makeRun,
  seedUser,
  setApprovedPageOwnership,
  setApprovedPublisherDomains,
} from "./test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

const OBSERVED_AT = new Date("2026-11-25T12:00:00.000Z");
const TED_HOST = "ted.europa.eu";
const TED_PUBLISHER = "Publications Office of the European Union";
const TED_APPROVAL = `${TED_HOST}=${TED_PUBLISHER}`;
const APPROVED_NUMBER = "686988-2026";
const OTHER_NUMBER = "689029-2026";
const APPROVED_URL = `https://${TED_HOST}/en/notice/-/detail/${APPROVED_NUMBER}`;
const OTHER_URL = `https://${TED_HOST}/en/notice/-/detail/${OTHER_NUMBER}`;

const APPROVED_NOTICE = {
  "notice-identifier": "5ec0b169-f48e-4c4f-a6b1-891f1b254adb",
  "publication-number": APPROVED_NUMBER,
  "publication-date": "2026-10-06+02:00",
  "title-proc": { eng: "FRANET - F-SE-26-T01 Provision of services related to data collection and research services on fundamental rights issues" },
  "deadline-receipt-tender-date-lot": ["2026-12-07+01:00"],
  "deadline-receipt-tender-time-lot": ["16:00:59+01:00"],
  "estimated-value-proc": "14330000",
  "estimated-value-cur-proc": "EUR",
  "buyer-name": { eng: ["European Union Agency for Fundamental Rights"] },
  links: { html: { ENG: APPROVED_URL } },
};

const OTHER_NOTICE = {
  "publication-number": OTHER_NUMBER,
  "publication-date": "2026-10-06+02:00",
  "title-proc": { nld: "Current Research Information System (CRIS) with repository function" },
  "deadline-receipt-tender-date-lot": ["2026-11-27Z"],
  "estimated-value-proc": "280000",
  "estimated-value-cur-proc": "EUR",
  "buyer-name": { nld: ["Universiteit Maastricht"] },
  links: { html: { ENG: OTHER_URL } },
};

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("./domain.ts"),
    import("./research-engine/job-runner.ts"),
    import("./research-engine/queue.ts"),
    import("./sources/ted.ts"),
    import("./sources/registry.ts"),
    import("./provenance/publication.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

async function insertDueTedJob(m, runId) {
  const id = randomUUID();
  await m.db.insert(m.researchJobsTable).values({
    id,
    runId,
    kind: "source",
    sourceKey: "ted",
    maxAttempts: 3,
    availableAt: new Date("2020-01-01T00:00:00.000Z"),
  });
  return id;
}

async function claimTedJob(m, runId, jobId) {
  const workerId = `ted_worker_${runId.slice(0, 8)}`;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const job = await m.claimNextJob(workerId);
    assert.ok(job, "the TED source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the TED fixture for another run.");
  }
  throw new Error("Could not claim the fixture's TED source job.");
}

function rowForUrl(rows, url) {
  const row = rows.find((candidate) => candidate.url === url);
  assert.ok(row, `the worker persisted ${url}`);
  return row;
}

function rowForCanonicalUrl(rows, url) {
  const row = rows.find((candidate) => candidate.canonicalUrl === url);
  assert.ok(row, `the worker persisted ${url}`);
  return row;
}

async function cleanupTedRun(m, runId, userId) {
  await cleanupRun(m, { runId, userIds: [userId] });
}

test("TED1. the structured adapter persists real notice evidence and publishes only the exact approved page", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "tedowner", suffix);
  const strangerId = await seedUser(m, "tedstranger", suffix);
  const runId = await makeRun(m, ownerId, "research procurement opportunities");
  const jobId = await insertDueTedJob(m, runId);
  const restoreApproval = setApprovedPublisherDomains(TED_APPROVAL);
  const restoreOwnership = setApprovedPageOwnership(JSON.stringify([{
    host: TED_HOST,
    canonicalUrl: APPROVED_URL,
    declaredPublisher: TED_PUBLISHER,
    canonicalOrganizer: TED_PUBLISHER,
    scope: "One exact TED notice used for the local authorized MVP demonstration.",
    rationale: "The official TED structured API identifies this exact notice and its contracting authority.",
    appliedAt: "2026-11-25T00:00:00Z",
    approvalSource: "Local operator authorization for the OpportunityAI MVP demonstration",
    policyVersion: "operator-ownership-v1",
  }]));
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  try {
    assert.equal(m.getSourceDefinition("ted").termsStatus, "allowed");
    assert.equal(m.getSourceDefinition("ted").contentTermsStatus, "allowed");
    const adapter = new m.TedAdapter({
      now: () => OBSERVED_AT,
      search: async () => ({
        notices: [APPROVED_NOTICE, OTHER_NOTICE],
        totalNoticeCount: 2,
        timedOut: false,
      }),
    });
    const job = await claimTedJob(m, runId, jobId);
    await m.executeSourceJob(job, undefined, { adapter });

    const [completedJob] = await m.db.select().from(m.researchJobsTable)
      .where(eq(m.researchJobsTable.id, jobId));
    assert.equal(completedJob.status, "completed");
    assert.equal(completedJob.attempts, 1);
    assert.equal(completedJob.lastError, null);

    const candidates = await m.db.select().from(m.researchCandidatesTable)
      .where(eq(m.researchCandidatesTable.runId, runId));
    assert.equal(candidates.length, 2);
    const approvedCandidate = rowForCanonicalUrl(candidates, APPROVED_URL);
    const otherCandidate = rowForCanonicalUrl(candidates, OTHER_URL);
    assert.equal(approvedCandidate.status, "persisted");
    assert.equal(otherCandidate.status, "persisted");
    assert.equal(approvedCandidate.rawMetadata.retrievalMethod, "official_api");
    assert.equal(approvedCandidate.rawMetadata.publicationNumber, APPROVED_NUMBER);
    assert.equal(approvedCandidate.rawMetadata.contractingAuthority, "European Union Agency for Fundamental Rights");
    assert.deepEqual(approvedCandidate.rawMetadata.deadlineDates, ["2026-12-07"]);

    const discoveries = await m.db.select().from(m.candidateDiscoveriesTable)
      .where(eq(m.candidateDiscoveriesTable.runId, runId));
    assert.equal(discoveries.length, 2);
    assert.ok(discoveries.every((row) => row.sourceKey === "ted" && row.rawMetadata.retrievalMethod === "official_api"));

    const opportunityIds = [...new Set(candidates.map((candidate) => candidate.opportunityId).filter(Boolean))];
    const documentIds = [...new Set(candidates.map((candidate) => candidate.documentId).filter(Boolean))];
    const sources = await m.db.select().from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.opportunityId, opportunityIds));
    assert.equal(sources.length, 2);
    const approvedSource = rowForUrl(sources, APPROVED_URL);
    const otherSource = rowForUrl(sources, OTHER_URL);
    assert.equal(approvedSource.visibility, "public");
    assert.equal(approvedSource.authority, "official_primary");
    assert.equal(approvedSource.authorityReason, "operator_confirmed_primary_page");
    assert.equal(approvedSource.reusePolicy, "quote_only");
    assert.equal(otherSource.visibility, "run_private");
    assert.equal(otherSource.authority, "unknown");
    assert.equal(otherSource.authorityReason, "insufficient_signals");

    const links = await m.db.select().from(m.researchRunOpportunitiesTable)
      .where(eq(m.researchRunOpportunitiesTable.runId, runId));
    assert.equal(links.length, 2);
    assert.ok(links.every((row) => row.retrievalMethod === "official_api" && row.sourceKey === "ted"));

    const documents = await m.db.select().from(m.sourceDocumentsTable)
      .where(inArray(m.sourceDocumentsTable.id, documentIds));
    assert.equal(documents.length, 2);
    const approvedDocument = rowForCanonicalUrl(documents, APPROVED_URL);
    const otherDocument = rowForCanonicalUrl(documents, OTHER_URL);
    assert.equal(approvedDocument.pageKind, "procurement_notice");
    assert.equal(otherDocument.pageKind, "procurement_notice");
    assert.equal(approvedDocument.publisherName, TED_PUBLISHER);
    assert.equal(approvedDocument.cycleState, "current");
    assert.equal(approvedDocument.publishedAt.toISOString(), "2026-10-06T00:00:00.000Z");
    assert.equal(approvedDocument.httpStatus, 200);
    assert.equal(approvedDocument.contentType, "application/json");
    assert.match(approvedDocument.textExcerpt, /Submission deadline: 2026-12-07/);
    assert.match(approvedDocument.textExcerpt, /Estimated procurement value: 14330000 EUR/);

    const [visibilityEvent] = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, approvedSource.id),
      eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
    assert.equal(visibilityEvent.details.ruleId, "official_source_published");
    assert.equal(visibilityEvent.details.termsStatus, "allowed");
    assert.equal(visibilityEvent.details.publisherTrust, "approved_publisher_domain");
    assert.equal(visibilityEvent.details.operatorOwnership.confirmed, true);
    assert.equal(visibilityEvent.details.operatorOwnership.ruleId, "operator_approved_publisher_alias");

    const claims = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.documentId, approvedDocument.id));
    assert.ok(claims.length > 0);
    assert.ok(claims.every((claim) => claim.extractionMethod === "deterministic_rule" && claim.extractionModel === null));
    const deadline = claims.find((claim) => claim.factKey === "deadline");
    assert.ok(deadline);
    assert.equal(deadline.claimStatus, "stated");
    assert.equal(deadline.normalizedValue, "2026-12-07");
    assert.equal(deadline.quote, "Submission deadline: 2026-12-07");
    assert.equal(claims.some((claim) => claim.factKey.startsWith("cost.")), false,
      "the procurement estimate is not an applicant cost");
    assert.equal(claims.some((claim) => /funding|stipend|scholarship/i.test(claim.valueText ?? "")), false);

    const approvedRow = await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, approvedSource.opportunityId));
    const otherRow = await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, otherSource.opportunityId));
    assert.equal(approvedRow.length, 1);
    assert.equal(otherRow.length, 1);
    const opportunity = approvedRow[0];
    assert.equal(opportunity.type, "procurement");
    assert.equal(opportunity.organizerName, "European Union Agency for Fundamental Rights");
    assert.equal(opportunity.deadline.toISOString(), "2026-12-07T23:59:59.999Z");
    assert.equal(opportunity.costAmount, null);
    assert.equal(opportunity.costCurrency, null);
    assert.equal(opportunity.isFree, null);
    assert.equal(otherRow[0].deadline, null, "a private notice cannot project its deadline onto a shared card");

    const publicDetail = await m.getOpportunityDetail(strangerId, opportunity);
    assert.ok(publicDetail);
    assert.equal(publicDetail.organizerName, "European Union Agency for Fundamental Rights",
      "the buyer is not replaced by the TED publisher");
    assert.equal(publicDetail.type, "procurement");
    assert.equal(publicDetail.deadline, "2026-12-07T23:59:59.999Z");
    assert.ok(publicDetail.evidence.some((item) => item.field === "deadline" && item.quote === "Submission deadline: 2026-12-07"));
    assert.ok(publicDetail.evidence.every((item) => item.value === item.quote),
      "quote_only evidence never exposes the wider stored value");
    assert.equal(await m.getOpportunityDetail(strangerId, otherRow[0]), null);
    assert.ok(await m.getOpportunityDetail(ownerId, otherRow[0]));

    const publicCards = await m.listOpportunityViews(strangerId, { limit: 100 });
    assert.ok(publicCards.some((card) => card.id === approvedSource.opportunityId));
    assert.equal(publicCards.some((card) => card.id === otherSource.opportunityId), false);

    const persistedEvents = await m.db.select().from(m.agentEventsTable)
      .where(eq(m.agentEventsTable.runId, runId));
    assert.ok(persistedEvents.some((event) => event.kind === "source_completed" && event.status === "completed"));
    const candidateEvents = persistedEvents.filter((event) => event.kind === "candidate_persisted");
    assert.equal(candidateEvents.length, 2);
    assert.ok(candidateEvents.every((event) => event.metadata.sourceKey === "ted"));
    assert.equal(candidateEvents.find((event) => event.metadata.url === APPROVED_URL).metadata.publicationRule,
      "official_source_published");
    assert.equal(candidateEvents.find((event) => event.metadata.url === OTHER_URL).metadata.publicationRule,
      "authority_not_official");
  } finally {
    if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAiKey;
    restoreOwnership();
    restoreApproval();
    await cleanupTedRun(m, runId, ownerId);
  }
});
