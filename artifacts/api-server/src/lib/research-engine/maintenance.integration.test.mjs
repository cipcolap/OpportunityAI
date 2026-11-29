import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

function archiveRecord(suffix, overrides = {}) {
  return {
    id: `jasa-maintenance-${suffix}`,
    dedup_key: `maintenance-${suffix}`,
    original_title: `Maintenance Program ${suffix}`,
    standardized_title: `Maintenance Program ${suffix}`,
    description: "A deterministic maintenance fixture.",
    organizer: "Example Foundation",
    category: "Summer Schools & Educational Programs",
    opportunity_type: "summer_school",
    application_deadline: "2027-03-31",
    event_start_date: "2027-06-01",
    canonical_url: `https://example.org/maintenance-${suffix}`,
    jasa_reference_url: `https://t.me/s/jasa_project?archive=${suffix}`,
    application_status: "OPEN_NOW",
    jasa_published_at: "28.11.2026",
    last_verified_at: "2026-11-28T13:10:00+05:00",
    eligibility_requirements: "Undergraduate students.",
    kazakhstan_eligible: "Yes",
    ...overrides,
  };
}

function emptyReport() {
  return {
    total: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    rejected: 0,
    matchedExisting: 0,
    protectedOfficial: 0,
    publicSources: 0,
    privateSources: 0,
    unavailable: 0,
    recovered: 0,
    removalReconciliationSkipped: false,
    categories: {},
    statuses: {},
    rejections: [],
  };
}

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const orm = await import("drizzle-orm");
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const queue = await import("./queue.ts");
  const maintenance = await import("./maintenance.ts");
  const errors = await import("./errors.ts");
  return { ...dbModule, ...orm, ...queue, ...maintenance, ...errors };
}

async function claimSpecificJob(m, jobId) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const job = await m.claimNextJob(`maintenance-test-${randomUUID()}`);
    assert.ok(job, "the maintenance fixture job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by an unrelated maintenance fixture.");
  }
  throw new Error("Could not claim the maintenance fixture job.");
}

async function cleanup(m, fixture) {
  if (fixture.jobIds.length) {
    await m.db.delete(m.sourceSyncAuditsTable).where(inArray(m.sourceSyncAuditsTable.jobId, fixture.jobIds));
    await m.db.delete(m.researchJobsTable).where(inArray(m.researchJobsTable.id, fixture.jobIds));
  }
  if (!fixture.opportunityId) return;
  const sourceRows = await m.db.select({ id: m.opportunitySourcesTable.id }).from(m.opportunitySourcesTable)
    .where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
  const documentRows = await m.db.select({ id: m.opportunitySourcesTable.documentId }).from(m.opportunitySourcesTable)
    .where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
  const sourceIds = sourceRows.map((row) => row.id);
  const documentIds = documentRows.map((row) => row.id).filter(Boolean);
  await m.db.delete(m.researchRunOpportunitiesTable).where(eq(m.researchRunOpportunitiesTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.sourceEventsTable).where(inArray(m.sourceEventsTable.sourceId, sourceIds));
  await m.db.delete(m.evidenceRecordsTable).where(eq(m.evidenceRecordsTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.opportunityRequirementsTable).where(eq(m.opportunityRequirementsTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.opportunityEligibilityTable).where(eq(m.opportunityEligibilityTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.opportunityIdentityDecisionsTable).where(or(
    eq(m.opportunityIdentityDecisionsTable.createdOpportunityId, fixture.opportunityId),
    eq(m.opportunityIdentityDecisionsTable.matchedOpportunityId, fixture.opportunityId),
  ));
  await m.db.delete(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.opportunityId, fixture.opportunityId));
  await m.db.delete(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, fixture.opportunityId));
  await m.db.delete(m.sourceDocumentsTable).where(inArray(m.sourceDocumentsTable.id, documentIds));
}

test("maintenance enqueue is unique, owner-guarded, and release resets its audit", { skip }, async () => {
  const m = await loadModules();
  const sourceKey = `maintenance-test-${randomUUID()}`;
  const fixture = { jobIds: [] };
  try {
    const jobId = await m.enqueueMaintenanceJob({ sourceKey, triggerKind: "manual", availableAt: new Date(Date.now() - 60_000) });
    assert.ok(jobId);
    fixture.jobIds.push(jobId);
    assert.equal(await m.enqueueMaintenanceJob({ sourceKey, triggerKind: "schedule" }), null);

    const [audit] = await m.db.select().from(m.sourceSyncAuditsTable).where(eq(m.sourceSyncAuditsTable.jobId, jobId));
    assert.equal(audit.status, "scheduled");
    assert.equal(audit.triggerKind, "manual");

    const job = await claimSpecificJob(m, jobId);
    assert.equal(job.kind, "maintenance");
    assert.equal(job.runId, null);
    assert.equal(await m.heartbeatJob(job.id, "another-worker"), false);
    assert.equal(await m.heartbeatJob(job.id, job.workerId), true);
    await assert.rejects(
      m.completeMaintenanceJob({ ...job, workerId: "another-worker" }, emptyReport(), "fixture-hash", new Date()),
      m.JobLeaseLostError,
    );

    assert.equal(await m.releaseJobLease(job.id, job.workerId, "Fixture worker stopped."), true);
    const [releasedAudit] = await m.db.select().from(m.sourceSyncAuditsTable).where(eq(m.sourceSyncAuditsTable.jobId, jobId));
    assert.equal(releasedAudit.status, "scheduled");
    assert.equal(releasedAudit.startedAt, null);
    assert.equal(releasedAudit.finishedAt, null);
    assert.match(releasedAudit.error, /Fixture worker stopped/);
  } finally {
    await cleanup(m, fixture);
  }
});

test("stale maintenance locks recover or fail with a durable audit outcome", { skip }, async () => {
  const m = await loadModules();
  const sourceKey = `maintenance-stale-${randomUUID()}`;
  const fixture = { jobIds: [] };
  try {
    const jobId = await m.enqueueMaintenanceJob({ sourceKey, maxAttempts: 1, availableAt: new Date(Date.now() - 60_000) });
    assert.ok(jobId);
    fixture.jobIds.push(jobId);
    const job = await claimSpecificJob(m, jobId);
    await m.db.update(m.researchJobsTable).set({ lockedAt: new Date(Date.now() - 600_000) })
      .where(eq(m.researchJobsTable.id, job.id));

    await m.reapStaleJobs(60_000);
    const [failed] = await m.db.select().from(m.researchJobsTable).where(eq(m.researchJobsTable.id, job.id));
    const [audit] = await m.db.select().from(m.sourceSyncAuditsTable).where(eq(m.sourceSyncAuditsTable.jobId, job.id));
    assert.equal(failed.status, "failed");
    assert.equal(audit.status, "failed");
    assert.ok(audit.finishedAt);
    assert.match(audit.error, /lock expired/);
  } finally {
    await cleanup(m, fixture);
  }
});

test("scheduled JASA maintenance imports, updates, expires, and recovers archive records", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix);
  const opportunityId = `jasa:${fixture.id}`;
  const sourceId = `jasa:source:${fixture.id}`;
  const directory = await mkdtemp(join(tmpdir(), "oa-jasa-maintenance-"));
  const archivePath = join(directory, "jasa_opportunities.json");
  const state = { jobIds: [], opportunityId };
  const previousEnv = {
    JASA_ARCHIVE_PATH: process.env.JASA_ARCHIVE_PATH,
    JASA_INGESTION_APPROVED: process.env.JASA_INGESTION_APPROVED,
    JASA_DISPLAY_APPROVED: process.env.JASA_DISPLAY_APPROVED,
    JASA_SYNC_ENABLED: process.env.JASA_SYNC_ENABLED,
  };
  const [before] = await m.db.select({ count: sql`count(*)::int` }).from(m.opportunitySourcesTable)
    .where(and(like(m.opportunitySourcesTable.id, "jasa:source:%"), eq(m.opportunitySourcesTable.isActive, true)));

  async function runSync(record) {
    await writeFile(archivePath, JSON.stringify([record]));
    const jobId = await m.enqueueMaintenanceJob({ sourceKey: "jasa", triggerKind: "manual", availableAt: new Date(Date.now() - 60_000) });
    assert.ok(jobId, "no other JASA maintenance job should be active");
    state.jobIds.push(jobId);
    const job = await claimSpecificJob(m, jobId);
    await m.executeMaintenanceJob(job, undefined, { reconcileRemovals: false });
    const [audit] = await m.db.select().from(m.sourceSyncAuditsTable).where(eq(m.sourceSyncAuditsTable.jobId, jobId));
    const [row] = await m.db.select().from(m.researchJobsTable).where(eq(m.researchJobsTable.id, jobId));
    assert.equal(row.status, "completed");
    assert.equal(audit.status, "completed");
    return audit;
  }

  try {
    process.env.JASA_ARCHIVE_PATH = archivePath;
    process.env.JASA_INGESTION_APPROVED = "true";
    process.env.JASA_DISPLAY_APPROVED = "true";
    process.env.JASA_SYNC_ENABLED = "true";

    const firstAudit = await runSync(fixture);
    assert.equal(firstAudit.inserted, 1);
    assert.equal(firstAudit.total, 1);
    assert.equal(firstAudit.publicSources, 1);
    assert.equal(firstAudit.metadata.contentHash.length, 64);
    let [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    let [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(opportunity.availabilityStatus, "OPEN_NOW");
    assert.equal(source.visibility, "public");

    const changedAudit = await runSync({
      ...fixture,
      description: "The archive description changed during synchronization.",
      last_verified_at: "2026-11-28T14:10:00+05:00",
    });
    assert.equal(changedAudit.updated, 1);
    const changes = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, sourceId), eq(m.sourceEventsTable.eventType, "content_changed"),
    ));
    assert.ok(changes.length > 0);

    const expiredAudit = await runSync({
      ...fixture,
      application_deadline: "2020-01-01",
      last_verified_at: "2026-11-28T15:10:00+05:00",
    });
    assert.equal(expiredAudit.privateSources, 1);
    [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(opportunity.availabilityStatus, "EXPIRED");
    assert.equal(source.visibility, "run_private");
    const [expirationVisibility] = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, sourceId), eq(m.sourceEventsTable.eventType, "visibility_changed"),
    )).orderBy(desc(m.sourceEventsTable.occurredAt)).limit(1);
    assert.equal(expirationVisibility.details.publicationAction, "suspended");
    assert.equal(expirationVisibility.details.ruleId, "restricted_by_caller");

    const recoveredAudit = await runSync({
      ...fixture,
      last_verified_at: "2026-11-28T16:10:00+05:00",
    });
    const [latestVisibility] = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, sourceId), eq(m.sourceEventsTable.eventType, "visibility_changed"),
    )).orderBy(desc(m.sourceEventsTable.occurredAt)).limit(1);
    [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(recoveredAudit.publicSources, 1, JSON.stringify({
      deadline: opportunity.deadline?.toISOString(), status: opportunity.availabilityStatus,
      visibility: source.visibility, event: latestVisibility?.details, metadata: recoveredAudit.metadata,
    }));
    assert.equal(opportunity.availabilityStatus, "OPEN_NOW");
    assert.equal(source.visibility, "public");
    assert.equal(latestVisibility.details.publicationAction, "granted");
    assert.equal(latestVisibility.details.visibilityBefore, "run_private");
    assert.equal(latestVisibility.details.visibilityAfter, "public");

    const [after] = await m.db.select({ count: sql`count(*)::int` }).from(m.opportunitySourcesTable)
      .where(and(like(m.opportunitySourcesTable.id, "jasa:source:%"), eq(m.opportunitySourcesTable.isActive, true)));
    assert.equal(after.count, before.count + 1, "a fixture archive must not reconcile unrelated JASA records");
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
    await cleanup(m, state);
  }
});
