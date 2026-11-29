import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { agentRunsTable, researchCandidatesTable, researchJobsTable, researchRunOpportunitiesTable, db } from "@workspace/db";
import { addRunEvent, RUN_EVENT_KINDS } from "./events.ts";
import { cancelUnfinishedJobsForRun, countSourceJobs, enqueueJob } from "./queue.ts";
import {
  decideRunStatus,
  isTerminalRunStatus,
  maxActiveRunsPerUser,
  summarizeErrors,
  type RunStatus,
} from "./policy.ts";

export class ActiveRunLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActiveRunLimitError";
  }
}

export type RunCounters = {
  totalSources: number;
  activeSources: number;
  completedSources: number;
  failedSources: number;
  discoveredCandidates: number;
  persistedOpportunities: number;
  failedCandidates: number;
  errorSummary: string | null;
};

const FAILED_CANDIDATE_STATUSES = ["fetch_failed", "persist_failed"];

export async function createResearchRun(
  userId: string,
  input: { goal: string; types?: string[]; countries?: string[] },
): Promise<string> {
  const limit = maxActiveRunsPerUser();
  const runId = randomUUID();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
    const activeRows = await tx.execute(sql`
      SELECT count(*)::int AS count FROM agent_runs
      WHERE user_id = ${userId} AND status IN ('queued', 'running')
    `);
    const active = activeRows.rows[0]?.count;
    if (typeof active === "number" && active >= limit) {
      throw new ActiveRunLimitError(`You already have ${limit} active research runs. Wait for one to finish or cancel it.`);
    }
    const now = new Date();
    await tx.insert(agentRunsTable).values({
      id: runId,
      userId,
      goal: input.goal,
      status: "queued",
      providerStatus: "starting",
      queuedAt: now,
      filters: { types: input.types ?? [], countries: input.countries ?? [] },
    });
    await tx.insert(researchJobsTable).values({
      id: randomUUID(),
      runId,
      kind: "plan",
      sourceKey: "",
      maxAttempts: 3,
    });
    await tx.execute(sql`
      INSERT INTO agent_events (id, run_id, kind, message, status, metadata, created_at, updated_at)
      VALUES (
        ${randomUUID()}, ${runId}, ${RUN_EVENT_KINDS.created},
        ${"Research run queued. It will start as soon as a worker is available."},
        ${"completed"}, ${JSON.stringify({ goal: input.goal, types: input.types ?? [], countries: input.countries ?? [] })}::jsonb,
        now(), now()
      )
    `);
    return runId;
  });
}

export async function markRunRunning(runId: string): Promise<void> {
  const rows = await db
    .update(agentRunsTable)
    .set({ status: "running", providerStatus: "available", startedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(agentRunsTable.id, runId), eq(agentRunsTable.status, "queued")))
    .returning({ id: agentRunsTable.id });
  if (rows.length) {
    await addRunEvent(runId, RUN_EVENT_KINDS.started, "Research started. Sources are being processed independently.", "running");
  }
}

export async function isRunCancelled(runId: string): Promise<boolean> {
  const [run] = await db
    .select({ status: agentRunsTable.status })
    .from(agentRunsTable)
    .where(eq(agentRunsTable.id, runId))
    .limit(1);
  return run?.status === "cancelled";
}

export async function recomputeRunCounters(runId: string): Promise<RunCounters> {
  const jobs = await countSourceJobs(runId);
  const [candidateAgg] = await db
    .select({
      discovered: sql<number>`count(*)::int`,
      failed: sql<number>`count(*) FILTER (WHERE ${researchCandidatesTable.status} IN ('fetch_failed', 'persist_failed'))::int`,
    })
    .from(researchCandidatesTable)
    .where(eq(researchCandidatesTable.runId, runId));
  const [linkAgg] = await db
    .select({ persisted: sql<number>`count(DISTINCT ${researchRunOpportunitiesTable.opportunityId})::int` })
    .from(researchRunOpportunitiesTable)
    .where(eq(researchRunOpportunitiesTable.runId, runId));
  const errorRows = await db
    .select({ lastError: researchJobsTable.lastError })
    .from(researchJobsTable)
    .where(and(eq(researchJobsTable.runId, runId), isNotNull(researchJobsTable.lastError)))
    .limit(5);
  const errorSummary = summarizeErrors(
    errorRows.map((row) => row.lastError ?? "").filter(Boolean),
  );

  const counters: RunCounters = {
    totalSources: jobs.totalSources,
    activeSources: jobs.activeSources,
    completedSources: jobs.completedSources,
    failedSources: jobs.failedSources,
    discoveredCandidates: candidateAgg?.discovered ?? 0,
    persistedOpportunities: linkAgg?.persisted ?? 0,
    failedCandidates: candidateAgg?.failed ?? 0,
    errorSummary,
  };

  await db
    .update(agentRunsTable)
    .set({
      totalSources: counters.totalSources,
      completedSources: counters.completedSources,
      failedSources: counters.failedSources,
      discoveredCandidates: counters.discoveredCandidates,
      persistedOpportunities: counters.persistedOpportunities,
      errorSummary: counters.errorSummary,
      updatedAt: new Date(),
    })
    .where(eq(agentRunsTable.id, runId));

  return counters;
}

function messageForStatus(status: Exclude<RunStatus, "queued" | "running" | "cancelled">, counters: RunCounters): string {
  if (status === "completed") {
    return "Research finished. Retrieved sources are linked and readable; official status and opportunity facts remain unverified.";
  }
  if (status === "partial") {
    return counters.errorSummary
      ? `Research finished partially. ${counters.persistedOpportunities} opportunity record(s) were saved, but some sources or pages failed.`
      : "Research finished partially: some sources or pages could not be processed.";
  }
  return counters.totalSources === 0
    ? "No enabled search sources were available for this research run."
    : counters.errorSummary
      ? `Research did not save any opportunity records. ${counters.errorSummary}`
      : "Research did not save any readable opportunity pages.";
}

/**
 * Finalizes a run exactly once, only when no source job is still in flight.
 */
export async function finalizeRunIfIdle(runId: string): Promise<RunStatus | null> {
  const counters = await recomputeRunCounters(runId);
  const status = decideRunStatus(counters);
  if (!status) return null;

  const [current] = await db
    .select({ status: agentRunsTable.status })
    .from(agentRunsTable)
    .where(eq(agentRunsTable.id, runId))
    .limit(1);
  if (!current || isTerminalRunStatus(current.status)) return null;

  const message = messageForStatus(status, counters);
  const [updated] = await db
    .update(agentRunsTable)
    .set({
      status,
      providerStatus: status === "failed" ? "unavailable" : "available",
      providerMessage: message,
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(agentRunsTable.id, runId), inArray(agentRunsTable.status, ["queued", "running"])))
    .returning({ id: agentRunsTable.id });
  if (!updated) return null;

  const eventKind = status === "completed"
    ? RUN_EVENT_KINDS.completed
    : status === "partial"
      ? RUN_EVENT_KINDS.partial
      : RUN_EVENT_KINDS.failed;
  await addRunEvent(runId, eventKind, message, status, {
    totalSources: counters.totalSources,
    completedSources: counters.completedSources,
    failedSources: counters.failedSources,
    discoveredCandidates: counters.discoveredCandidates,
    persistedOpportunities: counters.persistedOpportunities,
    errorSummary: counters.errorSummary,
  });
  return status;
}

export async function cancelResearchRun(userId: string, runId: string) {
  const [run] = await db
    .select()
    .from(agentRunsTable)
    .where(and(eq(agentRunsTable.id, runId), eq(agentRunsTable.userId, userId)))
    .limit(1);
  if (!run) return null;
  if (isTerminalRunStatus(run.status)) return run;

  const [updated] = await db
    .update(agentRunsTable)
    .set({
      status: "cancelled",
      cancelledAt: new Date(),
      completedAt: new Date(),
      providerStatus: "available",
      providerMessage: "Research run was cancelled. No new results will be saved.",
      updatedAt: new Date(),
    })
    .where(and(eq(agentRunsTable.id, runId), inArray(agentRunsTable.status, ["queued", "running"])))
    .returning();
  if (!updated) {
    const [current] = await db
      .select()
      .from(agentRunsTable)
      .where(and(eq(agentRunsTable.id, runId), eq(agentRunsTable.userId, userId)))
      .limit(1);
    return current ?? run;
  }

  await cancelUnfinishedJobsForRun(runId, "Research run was cancelled.");
  await addRunEvent(runId, RUN_EVENT_KINDS.cancelled, "Research run cancelled by the user.", "cancelled");
  return updated;
}
