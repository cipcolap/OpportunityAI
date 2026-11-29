import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import {
  cleanupRun,
  makeRun,
  seedUser,
} from "./test/discovery-fixtures.mjs";
import { SSP_SOURCE, SspAdapter } from "./sources/ssp.ts";
import { SourceAdapterError } from "./sources/types.ts";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("./research-engine/job-runner.ts"),
    import("./research-engine/queue.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

async function claimSspJob(m, runId, jobId) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const job = await m.claimNextJob(`ssp_worker_${runId.slice(0, 8)}`);
    assert.ok(job, "the SSP source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the SSP fixture for another run.");
  }
  throw new Error("Could not claim the fixture's SSP source job.");
}

test("SSP1. a source job stops before network access until prior permission is documented", { skip }, async () => {
  assert.equal(SSP_SOURCE.enabled, false);
  assert.equal(SSP_SOURCE.termsStatus, "restricted");

  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "sspowner", suffix);
  const runId = await makeRun(m, ownerId, "Find summer research programs for high school students");
  const jobId = randomUUID();
  let networkCalls = 0;

  try {
    await m.db.insert(m.researchJobsTable).values({
      id: jobId,
      runId,
      kind: "source",
      sourceKey: "ssp",
      maxAttempts: 1,
      availableAt: new Date("2020-01-01T00:00:00.000Z"),
    });
    const adapter = new SspAdapter({
      fetchRobots: async () => {
        networkCalls += 1;
        throw new Error("SSP robots must not be fetched while ingestion is restricted");
      },
      fetchApi: async () => {
        networkCalls += 1;
        throw new Error("SSP API must not be fetched while ingestion is restricted");
      },
    });
    const job = await claimSspJob(m, runId, jobId);
    await assert.rejects(
      () => m.executeSourceJob(job, undefined, { adapter }),
      (error) => error instanceof SourceAdapterError && error.code === "terms_restricted",
    );

    assert.equal(networkCalls, 0);
    const candidates = await m.db.select().from(m.researchCandidatesTable).where(eq(m.researchCandidatesTable.runId, runId));
    assert.equal(candidates.length, 0);
    const events = await m.db.select().from(m.agentEventsTable).where(eq(m.agentEventsTable.runId, runId));
    assert.equal(events.some((event) => event.kind === "candidate_discovered"), false);
    assert.equal(events.some((event) => event.kind === "candidate_persisted"), false);
  } finally {
    await cleanupRun(m, { runId, userIds: [ownerId] });
  }
});
