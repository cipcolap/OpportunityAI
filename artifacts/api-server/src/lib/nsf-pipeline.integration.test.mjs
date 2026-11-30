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
const NSF_HOST = "www.nsf.gov";
const NSF_PUBLISHER = "NSF - U.S. National Science Foundation";
const OTHER_PUBLISHER = "Example Research Center";
const APPROVED_URL = "https://www.nsf.gov/funding/opportunities/grfp-nsf-graduate-research-fellowship-program/nsf26-526/solicitation";
const OTHER_URL = "https://www.nsf.gov/funding/opportunities/expeditions-expeditions-computing/nsf26-525/solicitation";

function feedItem(title, url) {
  return `<item><title>${title}</title><link>${url}</link><description>Official NSF program announcement.</description><guid>${url}</guid></item>`;
}

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>NSF</title>
  ${feedItem("NSF Graduate Research Fellowship Program (GRFP)", APPROVED_URL)}
  ${feedItem("Expeditions in Computing (Expeditions)", OTHER_URL)}
</channel></rss>`;

function pageFor(title, url, publisher = NSF_PUBLISHER) {
  const html = `<html><head>
    <link rel="canonical" href="${url}">
    <meta property="og:site_name" content="${publisher}">
    <meta property="og:url" content="${url}">
  </head><body>
    <h4 class="document-info__document-history-title">Document History</h4>
    <ul class="document-info__document-history">
      <li><span class="document-info_label">Posted: </span>August 25, 2026</li>
    </ul>
  </body></html>`;
  const publication = {
    host: NSF_HOST,
    publishedAt: new Date("2026-08-25T00:00:00.000Z"),
    publishedAtOrigin: "document_history",
    declaredPublisher: publisher,
    selfReferentialIdentity: true,
    selfCanonical: true,
    legalEntityDeclared: false,
  };
  return {
    finalUrl: url,
    title,
    domain: NSF_HOST,
    retrievedAt: OBSERVED_AT,
    textContent: `${title}. The 2027 cohort is open to applicants. Applications close on 30 September 2027. This program supports research and graduate education.`,
    links: [],
    publication,
    publishedAt: publication.publishedAt,
    publisherName: publisher,
    organizerName: publisher,
    structuredData: { "@type": "WebPage", name: title },
    pageKind: "program_page",
    httpStatus: 200,
    contentType: "text/html",
  };
}

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("./domain.ts"),
    import("./research-engine/job-runner.ts"),
    import("./research-engine/queue.ts"),
    import("./sources/nsf.ts"),
    import("./sources/registry.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

async function insertDueNsfJob(m, runId) {
  const id = randomUUID();
  await m.db.insert(m.researchJobsTable).values({
    id,
    runId,
    kind: "source",
    sourceKey: "nsf",
    maxAttempts: 3,
    availableAt: new Date("2020-01-01T00:00:00.000Z"),
  });
  return id;
}

async function claimNsfJob(m, runId, jobId) {
  const workerId = `nsf_worker_${runId.slice(0, 8)}`;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const job = await m.claimNextJob(workerId);
    assert.ok(job, "the NSF source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the NSF fixture for another run.");
  }
  throw new Error("Could not claim the fixture's NSF source job.");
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

async function cleanupNsfRun(m, runId, userId) {
  await cleanupRun(m, { runId, userIds: [userId] });
}

test("NSF1. official feed pages persist evidence and publish only the exact approved publisher", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "nsfowner", suffix);
  const strangerId = await seedUser(m, "nsfstranger", suffix);
  const runId = await makeRun(m, ownerId, "research graduate fellowships");
  const jobId = await insertDueNsfJob(m, runId);
  const restoreApproval = setApprovedPublisherDomains(`${NSF_HOST}=${NSF_PUBLISHER}`);
  const restoreOwnership = setApprovedPageOwnership(null);
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  try {
    assert.equal(m.getSourceDefinition("nsf").termsStatus, "allowed");
    assert.equal(m.getSourceDefinition("nsf").contentTermsStatus, "allowed");
    const adapter = new m.NsfAdapter({
      now: () => OBSERVED_AT,
      fetchFeed: async (url) => ({
        xml: FEED_XML,
        feedUrl: url,
        contentType: "application/rss+xml",
        httpStatus: 200,
      }),
      fetchPage: async (url) => pageFor(
        url === APPROVED_URL ? "NSF Graduate Research Fellowship Program (GRFP)" : "Expeditions in Computing (Expeditions)",
        url,
        url === APPROVED_URL ? NSF_PUBLISHER : OTHER_PUBLISHER,
      ),
    });
    const job = await claimNsfJob(m, runId, jobId);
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
    assert.equal(approvedCandidate.rawMetadata.retrievalMethod, "official_rss");
    assert.equal(approvedCandidate.rawMetadata.documentNumber, "NSF 26-526");

    const discoveries = await m.db.select().from(m.candidateDiscoveriesTable)
      .where(eq(m.candidateDiscoveriesTable.runId, runId));
    assert.equal(discoveries.length, 2);
    assert.ok(discoveries.every((row) => row.sourceKey === "nsf" && row.rawMetadata.retrievalMethod === "official_rss"));

    const opportunityIds = [...new Set(candidates.map((candidate) => candidate.opportunityId).filter(Boolean))];
    const documentIds = [...new Set(candidates.map((candidate) => candidate.documentId).filter(Boolean))];
    const sources = await m.db.select().from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.opportunityId, opportunityIds));
    assert.equal(sources.length, 2);
    const approvedSource = rowForUrl(sources, APPROVED_URL);
    const otherSource = rowForUrl(sources, OTHER_URL);
    assert.equal(approvedSource.visibility, "public");
    assert.equal(approvedSource.authority, "official_primary");
    assert.equal(otherSource.visibility, "run_private");
    assert.equal(otherSource.authority, "unknown");
    assert.equal(otherSource.authorityReason, "insufficient_signals");

    const links = await m.db.select().from(m.researchRunOpportunitiesTable)
      .where(eq(m.researchRunOpportunitiesTable.runId, runId));
    assert.equal(links.length, 2);
    assert.ok(links.every((row) => row.retrievalMethod === "official_rss" && row.sourceKey === "nsf"));

    const documents = await m.db.select().from(m.sourceDocumentsTable)
      .where(inArray(m.sourceDocumentsTable.id, documentIds));
    assert.equal(documents.length, 2);
    const approvedDocument = rowForCanonicalUrl(documents, APPROVED_URL);
    assert.equal(approvedDocument.pageKind, "program_page");
    assert.equal(approvedDocument.publisherName, NSF_PUBLISHER);
    assert.equal(approvedDocument.publishedAt.toISOString(), "2026-08-25T00:00:00.000Z");
    assert.equal(approvedDocument.cycleState, "current");
    assert.equal(approvedDocument.httpStatus, 200);
    assert.equal(approvedDocument.contentType, "text/html");

    const [visibilityEvent] = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, approvedSource.id),
      eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
    assert.equal(visibilityEvent.details.ruleId, "official_source_published");
    assert.equal(visibilityEvent.details.publisherTrust, "approved_publisher_domain");
    assert.equal(visibilityEvent.details.operatorOwnership.confirmed, false);

    const claims = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.documentId, approvedDocument.id));
    const deadline = claims.find((claim) => claim.factKey === "deadline");
    assert.ok(deadline);
    assert.equal(deadline.claimStatus, "stated");
    assert.equal(deadline.normalizedValue, "2027-09-30");
    assert.ok(claims.every((claim) => claim.extractionMethod === "deterministic_rule" && claim.extractionModel === null));

    const [opportunity] = await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, approvedSource.opportunityId));
    const [otherOpportunity] = await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, otherSource.opportunityId));
    assert.equal(opportunity.type, "fellowship");
    assert.equal(opportunity.organizerName, NSF_PUBLISHER);
    assert.equal(opportunity.deadline.toISOString(), "2027-09-30T18:59:59.999Z");
    assert.equal(otherOpportunity.deadline, null, "private facts cannot project onto a shared opportunity");

    const publicDetail = await m.getOpportunityDetail(strangerId, opportunity);
    assert.ok(publicDetail);
    assert.equal(publicDetail.type, "fellowship");
    assert.ok(publicDetail.evidence.some((item) => item.field === "deadline" && item.sourceUrl === APPROVED_URL));
    assert.equal(await m.getOpportunityDetail(strangerId, otherOpportunity), null);
    assert.ok(await m.getOpportunityDetail(ownerId, otherOpportunity));

    const publicCards = await m.listOpportunityViews(strangerId, { limit: 100 });
    assert.ok(publicCards.some((card) => card.id === approvedSource.opportunityId));
    assert.equal(publicCards.some((card) => card.id === otherSource.opportunityId), false);

    const persistedEvents = await m.db.select().from(m.agentEventsTable)
      .where(eq(m.agentEventsTable.runId, runId));
    assert.ok(persistedEvents.some((event) => event.kind === "source_completed" && event.status === "completed"));
    const candidateEvents = persistedEvents.filter((event) => event.kind === "candidate_persisted");
    assert.equal(candidateEvents.length, 2);
    assert.equal(candidateEvents.find((event) => event.metadata.url === APPROVED_URL).metadata.publicationRule,
      "official_source_published");
    assert.equal(candidateEvents.find((event) => event.metadata.url === OTHER_URL).metadata.publicationRule,
      "publisher_not_trusted");
  } finally {
    if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAiKey;
    restoreOwnership();
    restoreApproval();
    await cleanupNsfRun(m, runId, ownerId);
  }
});

test("NSF2. one fixed-catalog job processes more than the eight-candidate search budget", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "nsfcatalog", suffix);
  const runId = await makeRun(m, ownerId, "Find official NSF research programs");
  const jobId = await insertDueNsfJob(m, runId);
  const restoreApproval = setApprovedPublisherDomains(null);
  const restoreOwnership = setApprovedPageOwnership(null);
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const urls = Array.from({ length: 12 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return `https://www.nsf.gov/funding/opportunities/program-${number}/nsf27-5${number}/solicitation`;
  });
  const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>NSF</title>
    ${urls.map((url, index) => feedItem(`NSF Research Program ${String(index + 1).padStart(2, "0")}`, url)).join("\n")}
  </channel></rss>`;

  try {
    const adapter = new m.NsfAdapter({
      now: () => OBSERVED_AT,
      fetchFeed: async (url) => ({
        xml: url === "https://www.nsf.gov/rss/rss_www_funding_pgm_annc_inf.xml"
          ? xml
          : '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>NSF</title></channel></rss>',
        feedUrl: url,
        contentType: "application/rss+xml",
        httpStatus: 200,
      }),
      fetchPage: async (url) => pageFor(`NSF Research Program ${url.includes("program-") ? url.split("program-")[1].slice(0, 2) : ""}`, url),
    });
    const job = await claimNsfJob(m, runId, jobId);
    await m.executeSourceJob(job, undefined, { adapter });

    const [completedJob] = await m.db.select().from(m.researchJobsTable).where(eq(m.researchJobsTable.id, jobId));
    assert.equal(completedJob.status, "completed");
    assert.equal(completedJob.attempts, 1);
    assert.equal(completedJob.lastError, null);

    const candidates = await m.db.select().from(m.researchCandidatesTable).where(eq(m.researchCandidatesTable.runId, runId));
    assert.equal(candidates.length, 12);
    assert.ok(candidates.every((candidate) => candidate.status === "persisted"));
    assert.equal(new Set(candidates.map((candidate) => candidate.canonicalUrl)).size, 12);

    const discoveries = await m.db.select().from(m.candidateDiscoveriesTable).where(eq(m.candidateDiscoveriesTable.runId, runId));
    assert.equal(discoveries.length, 12);
    const opportunityIds = [...new Set(candidates.map((candidate) => candidate.opportunityId).filter(Boolean))];
    const documentIds = [...new Set(candidates.map((candidate) => candidate.documentId).filter(Boolean))];
    const documents = await m.db.select().from(m.sourceDocumentsTable).where(inArray(m.sourceDocumentsTable.id, documentIds));
    assert.equal(documents.length, 12);
    const sources = await m.db.select().from(m.opportunitySourcesTable).where(inArray(m.opportunitySourcesTable.opportunityId, opportunityIds));
    assert.equal(sources.length, 12);
    assert.ok(sources.every((source) => source.visibility === "run_private"));

    const events = await m.db.select().from(m.agentEventsTable).where(eq(m.agentEventsTable.runId, runId));
    assert.equal(events.filter((event) => event.kind === "candidate_persisted").length, 12);
  } finally {
    if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAiKey;
    restoreOwnership();
    restoreApproval();
    await cleanupNsfRun(m, runId, ownerId);
  }
});
