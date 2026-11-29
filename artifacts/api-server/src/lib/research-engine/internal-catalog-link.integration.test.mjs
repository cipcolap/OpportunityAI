import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const queue = await import("./queue.ts");
  const lifecycle = await import("./lifecycle.ts");
  const jobRunner = await import("./job-runner.ts");
  const persist = await import("./persist.ts");
  const registry = await import("../sources/registry.ts");
  const candidate = await import("../sources/candidate.ts");
  const errors = await import("./errors.ts");
  return { ...dbModule, ...queue, ...lifecycle, ...jobRunner, ...persist, ...registry, ...candidate, ...errors };
}

async function cleanup(m, fixture) {
  if (fixture.runId) {
    await m.db.delete(m.opportunityIdentityDecisionsTable).where(eq(m.opportunityIdentityDecisionsTable.runId, fixture.runId));
    await m.db.delete(m.agentRunsTable).where(eq(m.agentRunsTable.id, fixture.runId));
  }
  if (!fixture.opportunityId) return;
  const sourceRows = await m.db.select({ id: m.opportunitySourcesTable.id }).from(m.opportunitySourcesTable)
    .where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
  const documentRows = await m.db.select({ id: m.opportunitySourcesTable.documentId }).from(m.opportunitySourcesTable)
    .where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
  const sourceIds = sourceRows.map((row) => row.id);
  const documentIds = documentRows.map((row) => row.id).filter(Boolean);
  await m.db.delete(m.sourceEventsTable).where(inArray(m.sourceEventsTable.sourceId, sourceIds));
  await m.db.delete(m.evidenceRecordsTable).where(eq(m.evidenceRecordsTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, fixture.opportunityId));
  await m.db.delete(m.sourceDocumentsTable).where(inArray(m.sourceDocumentsTable.id, documentIds));
  if (fixture.userId) await m.db.delete(m.usersTable).where(eq(m.usersTable.id, fixture.userId));
}

async function claimJob(m, jobId) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const job = await m.claimNextJob(`internal-source-${randomUUID()}`);
    assert.ok(job, "the internal catalog fixture job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by an unrelated internal catalog fixture.");
  }
  throw new Error("Could not claim the internal catalog fixture job.");
}

async function createSourceJob(m, fixture) {
  await m.db.insert(m.usersTable).values({ id: fixture.userId });
  fixture.runId = await m.createResearchRun(fixture.userId, { goal: "Find an existing public catalog opportunity" });
  const [queuedPlan] = await m.db.select().from(m.researchJobsTable).where(and(
    eq(m.researchJobsTable.runId, fixture.runId), eq(m.researchJobsTable.kind, "plan"),
  ));
  assert.ok(queuedPlan);
  const plan = await claimJob(m, queuedPlan.id);
  assert.equal(await m.markJobCompleted(plan.id, plan.workerId), true);
  await m.enqueueJob({ runId: fixture.runId, kind: "source", sourceKey: "tavily" });
  const [queued] = await m.db.select().from(m.researchJobsTable).where(and(
    eq(m.researchJobsTable.runId, fixture.runId), eq(m.researchJobsTable.kind, "source"),
  ));
  assert.ok(queued);
  return claimJob(m, queued.id);
}

function internalCandidate(m, fixture) {
  const candidate = m.normalizeCandidate({
    title: fixture.title,
    url: `https://www.jasa.dev/opportunities?archive_id=${fixture.archiveId}`,
    snippet: "Existing public catalog record",
    domain: "www.jasa.dev",
    sourceKey: "jasa",
    rawMetadata: {
      internalCatalog: true,
      internalOpportunityId: fixture.opportunityId,
      internalSourceId: fixture.sourceId,
      provider: "internal_catalog",
      sourceKey: "jasa",
    },
  });
  assert.ok(candidate);
  return candidate;
}

async function seedOpportunity(m, fixture) {
  await m.db.insert(m.opportunitiesTable).values({
    id: fixture.opportunityId,
    slug: fixture.opportunityId,
    title: fixture.title,
    type: "summer_school",
    description: "Existing public description.",
    organizerName: "Example Foundation",
    officialUrl: `https://example.org/${fixture.archiveId}`,
    deadlineType: "unknown",
    eligibilityStatus: "unverified",
    availabilityStatus: "OPEN_NOW",
    provenanceStatus: "unverified",
  });
  await m.db.insert(m.opportunitySourcesTable).values({
    id: fixture.sourceId,
    opportunityId: fixture.opportunityId,
    url: `https://example.org/${fixture.archiveId}`,
    title: fixture.title,
    sourceType: "catalog",
    sourceRole: "discovery",
    authority: "third_party_unverified",
    reusePolicy: "excerpt",
    visibility: "public",
    isActive: true,
    retrievedAt: new Date("2026-11-28T00:00:00.000Z"),
  });
}

function fixtureIds() {
  const suffix = randomUUID().slice(0, 8);
  return {
    suffix,
    userId: `internal-user-${suffix}`,
    opportunityId: `internal-opportunity-${suffix}`,
    sourceId: `internal-source-${suffix}`,
    archiveId: `jasa-internal-${suffix}`,
    title: `Internal Catalog Program ${suffix}`,
  };
}

test("internal catalog discovery links a public record without fetching or creating evidence", { skip }, async () => {
  const m = await loadModules();
  const fixture = fixtureIds();
  let fetchCalls = 0;
  try {
    await seedOpportunity(m, fixture);
    const job = await createSourceJob(m, fixture);
    const candidate = internalCandidate(m, fixture);
    const definition = m.getSourceDefinition("tavily");
    const adapter = {
      key: definition.key,
      definition,
      validateConfig: () => ({ ok: true }),
      getCapabilities: () => definition.capabilities,
      getHealth: () => ({ status: "healthy" }),
      search: async () => [candidate],
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("Internal catalog records must not be fetched.");
      },
    };

    await m.executeSourceJob(job, undefined, { adapter });

    assert.equal(fetchCalls, 0);
    const [link] = await m.db.select().from(m.researchRunOpportunitiesTable).where(and(
      eq(m.researchRunOpportunitiesTable.runId, fixture.runId),
      eq(m.researchRunOpportunitiesTable.opportunityId, fixture.opportunityId),
      eq(m.researchRunOpportunitiesTable.sourceId, fixture.sourceId),
    ));
    assert.equal(link.retrievalMethod, "internal_catalog");
    const [stored] = await m.db.select().from(m.researchCandidatesTable).where(and(
      eq(m.researchCandidatesTable.runId, fixture.runId), eq(m.researchCandidatesTable.canonicalUrl, candidate.canonicalUrl),
    ));
    assert.equal(stored.status, "persisted");
    assert.equal(stored.sourceKey, "tavily");
    assert.equal(stored.dedupeDecision, "exact_duplicate");
    const [evidence] = await m.db.select({ count: sql`count(*)::int` }).from(m.evidenceRecordsTable)
      .where(eq(m.evidenceRecordsTable.opportunityId, fixture.opportunityId));
    const [sources] = await m.db.select({ count: sql`count(*)::int` }).from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
    assert.equal(evidence.count, 0);
    assert.equal(sources.count, 1);
    const [completed] = await m.db.select().from(m.researchJobsTable).where(eq(m.researchJobsTable.id, job.id));
    assert.equal(completed.status, "completed");
  } finally {
    await cleanup(m, fixture);
  }
});

test("internal linking rejects private, inactive, mismatched, and stale-lease records and stays idempotent", { skip }, async () => {
  const m = await loadModules();
  const fixture = fixtureIds();
  try {
    await seedOpportunity(m, fixture);
    const job = await createSourceJob(m, fixture);
    const candidate = internalCandidate(m, fixture);
    const lease = { jobId: job.id, workerId: job.workerId };
    const input = {
      runId: fixture.runId,
      candidate,
      opportunityId: fixture.opportunityId,
      sourceId: fixture.sourceId,
      lease,
    };

    assert.equal(await m.linkExistingOpportunity({ ...input, sourceId: "missing-source" }), null);
    await m.db.update(m.opportunitySourcesTable).set({ visibility: "run_private" })
      .where(eq(m.opportunitySourcesTable.id, fixture.sourceId));
    assert.equal(await m.linkExistingOpportunity(input), null);
    await m.db.update(m.opportunitySourcesTable).set({ visibility: "public", isActive: false })
      .where(eq(m.opportunitySourcesTable.id, fixture.sourceId));
    assert.equal(await m.linkExistingOpportunity(input), null);
    await m.db.update(m.opportunitySourcesTable).set({ isActive: true })
      .where(eq(m.opportunitySourcesTable.id, fixture.sourceId));
    await assert.rejects(
      m.linkExistingOpportunity({ ...input, lease: { ...lease, workerId: "stale-worker" } }),
      m.JobLeaseLostError,
    );

    const first = await m.linkExistingOpportunity(input);
    const second = await m.linkExistingOpportunity(input);
    assert.ok(first);
    assert.ok(second);
    assert.equal(first.link.id, second.link.id);
    const links = await m.db.select().from(m.researchRunOpportunitiesTable).where(and(
      eq(m.researchRunOpportunitiesTable.runId, fixture.runId),
      eq(m.researchRunOpportunitiesTable.opportunityId, fixture.opportunityId),
      eq(m.researchRunOpportunitiesTable.sourceId, fixture.sourceId),
    ));
    assert.equal(links.length, 1);
  } finally {
    await cleanup(m, fixture);
  }
});
