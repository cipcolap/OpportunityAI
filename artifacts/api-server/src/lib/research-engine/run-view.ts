import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  agentEventsTable,
  agentRunsTable,
  db,
  opportunitiesTable,
  researchCandidatesTable,
  researchJobsTable,
  researchRunOpportunitiesTable,
  type AgentRun,
} from "@workspace/db";
import { buildOpportunityViews, iso } from "../domain.ts";
import { getOpportunityIdsForRun } from "../research-run-results.ts";
import { getSourceDefinition } from "../sources/registry.ts";

function formatEvent(event: typeof agentEventsTable.$inferSelect) {
  return {
    id: event.id,
    kind: event.kind,
    message: event.message,
    createdAt: iso(event.createdAt),
    status: event.status,
    metadata: event.metadata,
  };
}

function countersOf(run: AgentRun) {
  return {
    totalSources: run.totalSources,
    completedSources: run.completedSources,
    failedSources: run.failedSources,
    discoveredCandidates: run.discoveredCandidates,
    persistedOpportunities: run.persistedOpportunities,
    errorSummary: run.errorSummary,
  };
}

export function formatRunSummary(run: AgentRun) {
  return {
    id: run.id,
    goal: run.goal,
    status: run.status,
    createdAt: iso(run.createdAt),
    queuedAt: iso(run.queuedAt),
    startedAt: iso(run.startedAt),
    completedAt: iso(run.completedAt),
    cancelledAt: iso(run.cancelledAt),
    providerStatus: run.providerStatus,
    providerMessage: run.providerMessage,
    ...countersOf(run),
  };
}

export async function listResearchRunSummaries(userId: string, limit = 20) {
  const runs = await db
    .select()
    .from(agentRunsTable)
    .where(eq(agentRunsTable.userId, userId))
    .orderBy(desc(agentRunsTable.createdAt), desc(agentRunsTable.id))
    .limit(Math.min(Math.max(limit, 1), 50));
  return runs.map(formatRunSummary);
}

export async function buildResearchRunView(userId: string, runId: string) {
  const [run] = await db
    .select()
    .from(agentRunsTable)
    .where(and(eq(agentRunsTable.id, runId), eq(agentRunsTable.userId, userId)))
    .limit(1);
  if (!run) return null;

  const [events, linkedRows, jobs] = await Promise.all([
    db
      .select()
      .from(agentEventsTable)
      .where(eq(agentEventsTable.runId, run.id))
      .orderBy(asc(agentEventsTable.createdAt), asc(agentEventsTable.id)),
    db
      .select({ opportunity: opportunitiesTable })
      .from(researchRunOpportunitiesTable)
      .innerJoin(opportunitiesTable, eq(opportunitiesTable.id, researchRunOpportunitiesTable.opportunityId))
      .where(eq(researchRunOpportunitiesTable.runId, run.id))
      .orderBy(asc(researchRunOpportunitiesTable.discoveredAt), asc(researchRunOpportunitiesTable.opportunityId)),
    db
      .select()
      .from(researchJobsTable)
      .where(eq(researchJobsTable.runId, run.id))
      .orderBy(asc(researchJobsTable.createdAt)),
  ]);

  let opportunityRows = linkedRows.map((row) => row.opportunity);
  if (!opportunityRows.length) {
    const legacyIds = getOpportunityIdsForRun(events, run.id);
    opportunityRows = legacyIds.length
      ? await db.select().from(opportunitiesTable).where(inArray(opportunitiesTable.id, legacyIds))
      : [];
  }

  const [results, candidateCounts] = await Promise.all([
    buildOpportunityViews(userId, opportunityRows),
    db
      .select({
        sourceKey: researchCandidatesTable.sourceKey,
        discovered: sql<number>`count(*)::int`,
        persisted: sql<number>`count(*) FILTER (WHERE ${researchCandidatesTable.status} = 'persisted')::int`,
      })
      .from(researchCandidatesTable)
      .where(eq(researchCandidatesTable.runId, run.id))
      .groupBy(researchCandidatesTable.sourceKey),
  ]);

  const countsBySource = new Map(
    candidateCounts.map((row) => [row.sourceKey, { discovered: row.discovered, persisted: row.persisted }]),
  );

  const sources = jobs
    .filter((job) => job.kind === "source")
    .map((job) => {
      const counts = countsBySource.get(job.sourceKey);
      return {
        key: job.sourceKey,
        name: getSourceDefinition(job.sourceKey)?.name ?? job.sourceKey,
        status: job.status === "processing" ? "running" : job.status,
        attempts: job.attempts,
        error: job.lastError,
        candidateCount: counts?.discovered ?? 0,
        persistedCount: counts?.persisted ?? 0,
      };
    });

  return {
    id: run.id,
    goal: run.goal,
    status: run.status,
    createdAt: iso(run.createdAt),
    queuedAt: iso(run.queuedAt),
    startedAt: iso(run.startedAt),
    completedAt: iso(run.completedAt),
    cancelledAt: iso(run.cancelledAt),
    events: events.map(formatEvent),
    results,
    providerStatus: run.providerStatus,
    providerMessage: run.providerMessage,
    ...countersOf(run),
    sources,
  };
}
