import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;

// In CI REQUIRE_DB_TESTS=1 turns a rejected configuration into a suite failure
// instead of a silent skip.
enforceRequiredTestDatabase(guard, process.env);

async function loadModules() {
  if (!guard.ok) {
    throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  }
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const orm = await import("drizzle-orm");
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const queue = await import("./queue.ts");
  const lifecycle = await import("./lifecycle.ts");
  const persist = await import("./persist.ts");
  const runView = await import("./run-view.ts");
  const jobRunner = await import("./job-runner.ts");
  const errors = await import("./errors.ts");
  const candidate = await import("../sources/candidate.ts");
  return {
    ...dbModule,
    eq: orm.eq,
    inArray: orm.inArray,
    isNull: orm.isNull,
    ...queue,
    ...lifecycle,
    ...persist,
    ...runView,
    ...jobRunner,
    ...errors,
    ...candidate,
  };
}

async function cleanup(models, fixture) {
  const {
    db, inArray, eq, usersTable, agentRunsTable, evidenceRecordsTable, opportunityEligibilityTable,
    opportunitySourcesTable, opportunitiesTable, opportunityIdentityDecisionsTable,
    sourceDocumentsTable, factClaimsTable, researchJobsTable,
  } = models;
  if (fixture.notificationJobIds?.length) {
    await db.delete(researchJobsTable).where(inArray(researchJobsTable.id, fixture.notificationJobIds));
  }
  if (fixture.runId) {
    // An identity decision belongs to the run that decided it, and every foreign
    // key on it is `set null`, so deleting the run first would strand the row.
    await db.delete(opportunityIdentityDecisionsTable)
      .where(eq(opportunityIdentityDecisionsTable.runId, fixture.runId));
    await db.delete(agentRunsTable).where(eq(agentRunsTable.id, fixture.runId));
  }
  if (fixture.opportunityIds?.length) {
    // The provenance document outlives the source that points at it (`set null`),
    // and a claim restricts its document, so both go before the document does.
    const documentIds = db.select({ id: opportunitySourcesTable.documentId })
      .from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, fixture.opportunityIds));
    await db.delete(factClaimsTable).where(inArray(factClaimsTable.documentId, documentIds));
    await db.delete(sourceDocumentsTable).where(inArray(sourceDocumentsTable.id, documentIds));
    await db.delete(evidenceRecordsTable).where(inArray(evidenceRecordsTable.opportunityId, fixture.opportunityIds));
    await db.delete(opportunityEligibilityTable).where(inArray(opportunityEligibilityTable.opportunityId, fixture.opportunityIds));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.opportunityId, fixture.opportunityIds));
    await db.delete(opportunitiesTable).where(inArray(opportunitiesTable.id, fixture.opportunityIds));
  }
  if (fixture.userIds?.length) {
    await db.delete(usersTable).where(inArray(usersTable.id, fixture.userIds));
  }
}

function fixtureIds() {
  return randomUUID().slice(0, 8);
}

test("G. enqueue is idempotent and every job is claimed once", { skip }, async () => {
  const models = await loadModules();
  const { db, usersTable, createResearchRun, enqueueJob, listJobsForRun, claimNextJob } = models;
  const suffix = fixtureIds();
  const userId = `queue_owner_${suffix}`;
  const fixture = { userIds: [userId] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Queue idempotency ${suffix}` });

    await enqueueJob({ runId: fixture.runId, kind: "source", sourceKey: "tavily" });
    await enqueueJob({ runId: fixture.runId, kind: "source", sourceKey: "tavily" });
    const jobs = await listJobsForRun(fixture.runId);
    assert.equal(jobs.filter((job) => job.kind === "source").length, 1);
    assert.equal(jobs.length, 2);

    const [first, second] = await Promise.all([claimNextJob("worker-a"), claimNextJob("worker-b")]);
    assert.ok(first);
    assert.ok(second);
    assert.notEqual(first.id, second.id);
    assert.deepEqual(new Set([first.kind, second.kind]), new Set(["plan", "source"]));
    assert.equal(await claimNextJob("worker-c"), null);
  } finally {
    await cleanup(models, fixture);
  }
});

test("H. a retried job waits for its next available time and cannot be double-scheduled", { skip }, async () => {
  const models = await loadModules();
  const { db, eq, usersTable, researchJobsTable, createResearchRun, claimNextJob, scheduleJobRetry } = models;
  const suffix = fixtureIds();
  const userId = `queue_retry_${suffix}`;
  const fixture = { userIds: [userId] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Queue retry ${suffix}` });

    const job = await claimNextJob("worker-retry");
    assert.ok(job);
    const availableAt = new Date(Date.now() + 60 * 60_000);
    assert.equal(await scheduleJobRetry(job.id, job.workerId, availableAt, "The provider timed out."), true);
    assert.equal(await claimNextJob("worker-retry-2"), null);

    const [row] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, job.id));
    assert.equal(row.status, "queued");
    assert.equal(row.attempts, 1);
    assert.equal(row.lockedAt, null);
    assert.ok(row.availableAt.getTime() > Date.now());
    assert.equal(await scheduleJobRetry(job.id, job.workerId, availableAt, "again"), false);
  } finally {
    await cleanup(models, fixture);
  }
});

test("I. stale worker locks are recovered and exhausted jobs fail", { skip }, async () => {
  const models = await loadModules();
  const { db, eq, usersTable, researchJobsTable, createResearchRun, claimNextJob, reapStaleJobs } = models;
  const suffix = fixtureIds();
  const userId = `queue_stale_${suffix}`;
  const fixture = { userIds: [userId] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Queue stale ${suffix}` });

    const job = await claimNextJob("worker-crashed");
    assert.ok(job);
    await db.update(researchJobsTable).set({ lockedAt: new Date(Date.now() - 10 * 60_000) }).where(eq(researchJobsTable.id, job.id));

    const affected = await reapStaleJobs(60_000);
    assert.ok(affected.includes(fixture.runId));
    const [recovered] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, job.id));
    assert.equal(recovered.status, "queued");
    assert.equal(recovered.lockedAt, null);

    await db.update(researchJobsTable)
      .set({ lockedAt: new Date(Date.now() - 10 * 60_000), attempts: recovered.maxAttempts, status: "processing" })
      .where(eq(researchJobsTable.id, job.id));
    await reapStaleJobs(60_000);
    const [failed] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, job.id));
    assert.equal(failed.status, "failed");
    assert.ok(failed.lastError);
  } finally {
    await cleanup(models, fixture);
  }
});

test("J. cancelling a run is owner-scoped, idempotent, and stops queued work", { skip }, async () => {
  const models = await loadModules();
  const { db, inArray, usersTable, researchJobsTable, createResearchRun, cancelResearchRun, buildResearchRunView, listResearchRunSummaries } = models;
  const suffix = fixtureIds();
  const owner = `queue_owner_${suffix}`;
  const stranger = `queue_stranger_${suffix}`;
  const fixture = { userIds: [owner, stranger] };
  try {
    await db.insert(usersTable).values([{ id: owner }, { id: stranger }]);
    fixture.runId = await createResearchRun(owner, { goal: `Queue cancel ${suffix}` });

    assert.equal(await cancelResearchRun(stranger, fixture.runId), null);
    assert.equal(await buildResearchRunView(stranger, fixture.runId), null);

    const cancelled = await cancelResearchRun(owner, fixture.runId);
    assert.equal(cancelled.status, "cancelled");
    assert.ok(cancelled.cancelledAt);
    const jobs = await db.select().from(researchJobsTable).where(inArray(researchJobsTable.runId, [fixture.runId]));
    assert.equal(jobs.every((job) => job.status === "cancelled"), true);

    const again = await cancelResearchRun(owner, fixture.runId);
    assert.equal(again.status, "cancelled");

    const ownerHistory = await listResearchRunSummaries(owner, 10);
    assert.equal(ownerHistory.some((run) => run.id === fixture.runId), true);
    const strangerHistory = await listResearchRunSummaries(stranger, 10);
    assert.equal(strangerHistory.some((run) => run.id === fixture.runId), false);
  } finally {
    await cleanup(models, fixture);
  }
});

test("K. page persistence is idempotent and keeps uncertain editions separate", { skip }, async () => {
  const models = await loadModules();
  const {
    db, eq, inArray, usersTable, evidenceRecordsTable, opportunitySourcesTable, opportunitiesTable,
    createResearchRun, persistSourcePage, normalizeCandidate,
  } = models;
  const suffix = fixtureIds();
  const userId = `queue_persist_${suffix}`;
  const fixture = { userIds: [userId], opportunityIds: [] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Persist ${suffix}` });

    const candidate = normalizeCandidate({
      title: "Climate Fellowship",
      url: "https://example.org/fellowship",
      snippet: "A source-backed fellowship page.",
      domain: "example.org",
      sourceKey: "tavily",
      rawMetadata: {},
    });
    assert.ok(candidate);
    const page = {
      finalUrl: "https://example.org/fellowship",
      title: "Climate Fellowship",
      domain: "example.org",
      retrievedAt: new Date(),
      textContent: "Applications are open for the climate fellowship.",
      links: [],
    };
    const first = await persistSourcePage({ runId: fixture.runId, candidate, page, classification: "discovery" });
    const second = await persistSourcePage({ runId: fixture.runId, candidate, page, classification: "discovery" });
    fixture.opportunityIds.push(first.opportunity.id);

    assert.equal(first.duplicateLevel, "distinct");
    assert.equal(second.duplicateLevel, "exact_duplicate");
    assert.equal(first.opportunity.id, second.opportunity.id);
    assert.equal(first.source.id, second.source.id);
    assert.equal(first.link.id, second.link.id);

    const evidence = await db.select().from(evidenceRecordsTable).where(eq(evidenceRecordsTable.opportunityId, first.opportunity.id));
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].sourceId, first.source.id);

    const nextEdition = await persistSourcePage({
      runId: fixture.runId,
      candidate,
      page: { ...page, finalUrl: "https://example.org/fellowship-2028", retrievedAt: new Date() },
      classification: "discovery",
    });
    fixture.opportunityIds.push(nextEdition.opportunity.id);
    assert.equal(nextEdition.duplicateLevel, "probable_duplicate");
    assert.notEqual(nextEdition.opportunity.id, first.opportunity.id);

    const allOpportunities = await db.select().from(opportunitiesTable).where(inArray(opportunitiesTable.id, fixture.opportunityIds));
    assert.equal(allOpportunities.length, 2);
    const sources = await db.select().from(opportunitySourcesTable).where(inArray(opportunitySourcesTable.opportunityId, fixture.opportunityIds));
    assert.equal(sources.length, 2);
  } finally {
    await cleanup(models, fixture);
  }
});

test("L. only the lease owner can renew, and a heartbeat keeps an expired-looking job alive", { skip }, async () => {
  const models = await loadModules();
  const { db, eq, usersTable, researchJobsTable, createResearchRun, claimNextJob, heartbeatJob, reapStaleJobs } = models;
  const suffix = fixtureIds();
  const userId = `queue_heartbeat_${suffix}`;
  const fixture = { userIds: [userId] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Heartbeat ${suffix}` });

    const job = await claimNextJob("worker-owner");
    assert.ok(job);
    assert.equal(job.workerId, "worker-owner");
    assert.equal(await heartbeatJob(job.id, "worker-stranger"), false);
    assert.equal(await heartbeatJob(job.id, job.workerId), true);

    const staleAt = new Date(Date.now() - 10 * 60_000);
    await db.update(researchJobsTable).set({ lockedAt: staleAt }).where(eq(researchJobsTable.id, job.id));
    assert.equal(await heartbeatJob(job.id, job.workerId), true);

    const [refreshed] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, job.id));
    assert.ok(refreshed.lockedAt.getTime() > staleAt.getTime(), "heartbeat must refresh locked_at");
    const affected = await reapStaleJobs(60_000);
    assert.equal(affected.includes(fixture.runId), false, "a renewed lease must not be reaped");
  } finally {
    await cleanup(models, fixture);
  }
});

test("M. a stale worker cannot renew, complete, fail, retry, cancel, or release another worker's job", { skip }, async () => {
  const models = await loadModules();
  const {
    db, eq, usersTable, researchJobsTable, createResearchRun, claimNextJob, heartbeatJob,
    markJobCompleted, markJobFailed, markJobCancelled, scheduleJobRetry, releaseJobLease,
  } = models;
  const suffix = fixtureIds();
  const userId = `queue_stale_owner_${suffix}`;
  const fixture = { userIds: [userId] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Stale owner ${suffix}` });
    const job = await claimNextJob("worker-old");
    assert.ok(job);

    await db.update(researchJobsTable).set({ lockedBy: "worker-new" }).where(eq(researchJobsTable.id, job.id));
    assert.equal(await heartbeatJob(job.id, "worker-old"), false);
    assert.equal(await markJobCompleted(job.id, "worker-old"), false);
    assert.equal(await markJobFailed(job.id, "worker-old", "stale failure"), false);
    assert.equal(await scheduleJobRetry(job.id, "worker-old", new Date(), "stale retry"), false);
    assert.equal(await markJobCancelled(job.id, "worker-old"), false);
    assert.equal(await releaseJobLease(job.id, "worker-old"), false);

    const [stillOwned] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, job.id));
    assert.equal(stillOwned.status, "processing");
    assert.equal(stillOwned.lockedBy, "worker-new");
    assert.equal(await heartbeatJob(job.id, "worker-new"), true);
    assert.equal(await markJobCompleted(job.id, "worker-new"), true);
  } finally {
    await cleanup(models, fixture);
  }
});

test("N. a released lease is claimable by exactly one other worker", { skip }, async () => {
  const models = await loadModules();
  const { db, eq, usersTable, researchJobsTable, createResearchRun, claimNextJob, releaseJobLease } = models;
  const suffix = fixtureIds();
  const userId = `queue_release_${suffix}`;
  const fixture = { userIds: [userId] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Release ${suffix}` });
    const job = await claimNextJob("worker-shutdown");
    assert.ok(job);

    assert.equal(await releaseJobLease(job.id, job.workerId, "Worker shutdown interrupted this job."), true);
    const [row] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, job.id));
    assert.equal(row.status, "queued");
    assert.equal(row.lockedAt, null);
    assert.equal(row.lockedBy, null);

    const results = await Promise.all([claimNextJob("worker-next"), claimNextJob("worker-extra")]);
    const claims = results.filter((claimed) => claimed !== null);
    assert.equal(claims.length, 1, "a released job must be claimed exactly once");
    assert.equal(claims[0].id, job.id);
    assert.ok(["worker-next", "worker-extra"].includes(claims[0].workerId));
  } finally {
    await cleanup(models, fixture);
  }
});

test("O. cancellation aborts persistence and stops new candidates after the run is terminal", { skip }, async () => {
  const models = await loadModules();
  const {
    db, eq, usersTable, researchJobsTable, researchRunOpportunitiesTable, createResearchRun,
    enqueueJob, claimNextJob, cancelResearchRun, persistSourcePage, ensureCandidate,
    normalizeCandidate, RunNotWritableError,
  } = models;
  const suffix = fixtureIds();
  const userId = `queue_cancel_race_${suffix}`;
  const fixture = { userIds: [userId], opportunityIds: [] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Cancel race ${suffix}` });
    assert.ok(await claimNextJob("worker-race"));
    await enqueueJob({ runId: fixture.runId, kind: "source", sourceKey: "tavily" });
    const sourceJob = await claimNextJob("worker-race");
    assert.ok(sourceJob);
    assert.equal(sourceJob.kind, "source");
    const lease = { jobId: sourceJob.id, workerId: sourceJob.workerId };

    const candidate = normalizeCandidate({
      title: `Cancellation Fellowship ${suffix}`,
      url: `https://cancel-${suffix}.example.org/fellowship`,
      snippet: "A page persisted before cancellation.",
      domain: `cancel-${suffix}.example.org`,
      sourceKey: "tavily",
      rawMetadata: {},
    });
    assert.ok(candidate);
    const page = {
      finalUrl: candidate.url,
      title: candidate.title,
      domain: candidate.domain,
      retrievedAt: new Date(),
      textContent: "Applications are open for this fellowship.",
      links: [],
    };

    const before = await persistSourcePage({ runId: fixture.runId, candidate, page, classification: "discovery", lease });
    fixture.opportunityIds.push(before.opportunity.id);

    const cancelled = await cancelResearchRun(userId, fixture.runId);
    assert.equal(cancelled.status, "cancelled");
    const [jobAfterCancel] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, sourceJob.id));
    assert.equal(jobAfterCancel.status, "cancelled");
    assert.equal(jobAfterCancel.lockedBy, null);

    const links = await db.select().from(researchRunOpportunitiesTable).where(eq(researchRunOpportunitiesTable.runId, fixture.runId));
    assert.equal(links.length, 1, "results persisted before cancellation must be preserved");

    await assert.rejects(
      () => persistSourcePage({
        runId: fixture.runId,
        candidate: { ...candidate, canonicalUrl: `${candidate.canonicalUrl}-after-cancel`, url: `${candidate.url}-after-cancel` },
        page: { ...page, finalUrl: `${page.finalUrl}-after-cancel` },
        classification: "discovery",
        lease,
      }),
      (error) => error instanceof RunNotWritableError,
    );

    await assert.rejects(
      () => ensureCandidate(fixture.runId, candidate, lease),
      (error) => error instanceof RunNotWritableError,
    );
  } finally {
    await cleanup(models, fixture);
  }
});

test("P. a stale worker cannot persist even while another worker owns the job", { skip }, async () => {
  const models = await loadModules();
  const {
    db, eq, usersTable, researchJobsTable, createResearchRun, enqueueJob, claimNextJob,
    persistSourcePage, normalizeCandidate, JobLeaseLostError,
  } = models;
  const suffix = fixtureIds();
  const userId = `queue_lease_persist_${suffix}`;
  const fixture = { userIds: [userId], opportunityIds: [] };
  try {
    await db.insert(usersTable).values({ id: userId });
    fixture.runId = await createResearchRun(userId, { goal: `Lease persist ${suffix}` });
    assert.ok(await claimNextJob("worker-a"));
    await enqueueJob({ runId: fixture.runId, kind: "source", sourceKey: "tavily" });
    const job = await claimNextJob("worker-a");
    assert.ok(job);
    await db.update(researchJobsTable).set({ lockedBy: "worker-b" }).where(eq(researchJobsTable.id, job.id));

    const candidate = normalizeCandidate({
      title: `Lease Fellowship ${suffix}`,
      url: `https://lease-${suffix}.example.org/fellowship`,
      snippet: "A page from a stale worker.",
      domain: `lease-${suffix}.example.org`,
      sourceKey: "tavily",
      rawMetadata: {},
    });
    assert.ok(candidate);
    await assert.rejects(
      () => persistSourcePage({
        runId: fixture.runId,
        candidate,
        page: {
          finalUrl: candidate.url,
          title: candidate.title,
          domain: candidate.domain,
          retrievedAt: new Date(),
          textContent: "This page must not be persisted by a stale worker.",
          links: [],
        },
        classification: "discovery",
        lease: { jobId: job.id, workerId: "worker-a" },
      }),
      (error) => error instanceof JobLeaseLostError,
    );
  } finally {
    await cleanup(models, fixture);
  }
});

test("Q. notification jobs are idempotent, pull future work earlier, and are claimed once", { skip }, async () => {
  const models = await loadModules();
  const { db, eq, isNull, researchJobsTable, enqueueNotificationJob, claimNextJob, heartbeatJob, markJobCompleted } = models;
  const fixture = { notificationJobIds: [] };
  try {
    const future = new Date(Date.now() + 60 * 60_000);
    const firstId = await enqueueNotificationJob({ availableAt: future });
    assert.ok(firstId);
    fixture.notificationJobIds.push(firstId);
    assert.equal(await enqueueNotificationJob({ availableAt: future }), firstId);
    assert.equal(await claimNextJob("worker-future", "notification"), null);

    assert.equal(await enqueueNotificationJob({ availableAt: new Date(0) }), firstId);
    const [queued] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, firstId));
    assert.equal(queued.kind, "notification");
    assert.equal(queued.runId, null);
    assert.equal(queued.status, "queued");
    assert.ok(queued.availableAt.getTime() <= Date.now());

    const claims = (await Promise.all([
      claimNextJob("worker-a", "notification"),
      claimNextJob("worker-b", "notification"),
    ])).filter((job) => job?.kind === "notification");
    assert.equal(claims.length, 1);
    const [job] = claims;
    assert.equal(job.id, firstId);
    assert.equal(job.runId, null);
    assert.equal(await heartbeatJob(job.id, "worker-stranger"), false);
    assert.equal(await heartbeatJob(job.id, job.workerId), true);
    assert.equal(await markJobCompleted(job.id, "worker-stranger"), false);
    assert.equal(await markJobCompleted(job.id, job.workerId), true);
    const [completed] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, firstId));
    assert.equal(completed.status, "completed");
    assert.equal(completed.lockedAt, null);
    assert.equal(completed.lockedBy, null);

    const rows = await db.select().from(researchJobsTable).where(
      eq(researchJobsTable.sourceKey, "notifications"),
      eq(researchJobsTable.kind, "notification"),
      isNull(researchJobsTable.runId),
    );
    assert.equal(rows.length, 1);
  } finally {
    await cleanup(models, fixture);
  }
});

test("R. stale notification leases recover and exhausted attempts fail", { skip }, async () => {
  const models = await loadModules();
  const { db, eq, researchJobsTable, enqueueNotificationJob, claimNextJob, reapStaleJobs, markJobCompleted } = models;
  const fixture = { notificationJobIds: [] };
  try {
    const jobId = await enqueueNotificationJob({ availableAt: new Date(0) });
    assert.ok(jobId);
    fixture.notificationJobIds.push(jobId);
    const job = await claimNextJob("worker-crashed", "notification");
    assert.equal(job?.id, jobId);
    assert.equal(job.kind, "notification");
    await db.update(researchJobsTable).set({ lockedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(researchJobsTable.id, jobId));
    await reapStaleJobs(60_000);
    const [recovered] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, jobId));
    assert.equal(recovered.status, "queued");
    assert.equal(recovered.lockedAt, null);
    assert.equal(recovered.lockedBy, null);

    const replacement = await claimNextJob("worker-replacement", "notification");
    assert.equal(replacement?.id, jobId);
    assert.equal(await markJobCompleted(jobId, job.workerId), false);
    assert.equal(await markJobCompleted(jobId, replacement.workerId), true);
    await db.delete(researchJobsTable).where(eq(researchJobsTable.id, jobId));

    const exhaustedId = await enqueueNotificationJob({ availableAt: new Date(0), maxAttempts: 1 });
    assert.ok(exhaustedId);
    fixture.notificationJobIds.push(exhaustedId);
    const exhausted = await claimNextJob("worker-exhausted", "notification");
    assert.equal(exhausted?.id, exhaustedId);
    await db.update(researchJobsTable)
      .set({ lockedAt: new Date(Date.now() - 10 * 60_000), attempts: exhausted.maxAttempts, status: "processing" })
      .where(eq(researchJobsTable.id, exhaustedId));
    await reapStaleJobs(60_000);
    const [failed] = await db.select().from(researchJobsTable).where(eq(researchJobsTable.id, exhaustedId));
    assert.equal(failed.status, "failed");
    assert.equal(failed.lockedAt, null);
    assert.equal(failed.lockedBy, null);
    assert.ok(failed.lastError);
  } finally {
    await cleanup(models, fixture);
  }
});
