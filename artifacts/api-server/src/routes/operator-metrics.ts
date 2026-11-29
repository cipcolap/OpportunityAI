import { Router, type IRouter, type RequestHandler } from "express";
import { sql } from "drizzle-orm";
import { GetOperatorMetricsResponse } from "@workspace/api-zod";
import {
  agentEventsTable,
  db,
  opportunitiesTable,
  opportunitySourcesTable,
  researchCandidatesTable,
  researchJobsTable,
  sourceEventsTable,
  sourceSyncAuditsTable,
} from "@workspace/db";
import { requireOperatorUser } from "../lib/auth";
import { rateLimit } from "../lib/rate-limit";

const EXTRACT_SUCCESS_RATE_BASIS = "Persisted Tavily research candidates with status 'persisted' and extraction_status 'extracted' or 'no_claims'; 'extracted' is successful and both statuses form the denominator. Skipped, directory, pending, and unpersisted candidates are excluded.";

const operatorMetricsRateLimit = rateLimit({
  name: "operator-metrics",
  windowMs: 60_000,
  max: 30,
});

type OperatorMetricsRow = {
  totalOpportunities: number;
  activeOpportunities: number;
  upcomingOpportunities: number;
  expiredOpportunities: number;
  unverifiedOpportunities: number;
  publicOpportunities: number;
  sourceDistribution: Record<string, number>;
  lastSynchronizationAt: Date | null;
  failedSynchronizationJobs: number;
  recentSynchronizationJobs: Array<{
    id: string;
    sourceKey: string;
    status: string;
    attempts: number;
    finishedAt: string | null;
    error: string | null;
  }>;
  tavilyEventCount: number;
  tavilyRequestCountEvents: number;
  tavilyEstimatedCreditEvents: number;
  tavilyCacheHitEventsRecorded: number;
  tavilyCacheHitEvents: number;
  tavilyRequestCount: number;
  tavilyEstimatedCredits: number;
  extractionAttempts: number;
  extractionSuccesses: number;
  duplicateDecisions: Record<string, number>;
  publicationDecisions: Record<string, number>;
  qualityIssueCounts: Record<string, number>;
  queuedJobs: number;
  failedJobs: number;
};

type MetricsDatabase = Pick<typeof db, "execute">;
type OperatorMetricsRouterOptions = {
  database?: MetricsDatabase;
  limiter?: RequestHandler;
  now?: () => Date;
};

// One read-only statement gives every aggregate the same PostgreSQL snapshot.
const operatorMetricsQuery = sql`
  WITH opportunity_counts AS (
    SELECT
      count(*)::int AS "totalOpportunities",
      count(*) FILTER (
        WHERE upper(${opportunitiesTable.availabilityStatus}) IN ('OPEN_NOW', 'ROLLING_ADMISSIONS')
      )::int AS "activeOpportunities",
      count(*) FILTER (
        WHERE upper(${opportunitiesTable.availabilityStatus}) IN ('OPENING_SOON', 'UPCOMING_CYCLE')
      )::int AS "upcomingOpportunities",
      count(*) FILTER (
        WHERE upper(${opportunitiesTable.availabilityStatus}) = 'EXPIRED'
      )::int AS "expiredOpportunities",
      count(*) FILTER (
        WHERE upper(${opportunitiesTable.availabilityStatus}) = 'UNVERIFIED'
      )::int AS "unverifiedOpportunities",
      count(DISTINCT ${opportunitiesTable.id}) FILTER (
        WHERE EXISTS (
          SELECT 1
          FROM ${opportunitySourcesTable}
          WHERE ${opportunitySourcesTable.opportunityId} = ${opportunitiesTable.id}
            AND ${opportunitySourcesTable.visibility} = 'public'
            AND ${opportunitySourcesTable.isActive} = true
        )
      )::int AS "publicOpportunities"
    FROM ${opportunitiesTable}
  ),
  source_distribution AS (
    SELECT coalesce(jsonb_object_agg(source_type, opportunity_count), '{}'::jsonb) AS counts
    FROM (
      SELECT ${opportunitySourcesTable.sourceType} AS source_type,
             count(DISTINCT ${opportunitySourcesTable.opportunityId})::int AS opportunity_count
      FROM ${opportunitySourcesTable}
      WHERE ${opportunitySourcesTable.isActive} = true
      GROUP BY ${opportunitySourcesTable.sourceType}
    ) AS distribution
  ),
  synchronization_counts AS (
    SELECT
      max(${sourceSyncAuditsTable.finishedAt}) AS "lastSynchronizationAt",
      count(*) FILTER (WHERE ${sourceSyncAuditsTable.status} = 'failed')::int AS "failedSynchronizationJobs"
    FROM ${sourceSyncAuditsTable}
  ),
  recent_synchronization_jobs AS (
    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'sourceKey', source_key,
          'status', status,
          'attempts', attempts,
          'finishedAt', finished_at,
          'error', error
        ) ORDER BY sort_at DESC, id DESC
      ),
      '[]'::jsonb
    ) AS jobs
    FROM (
      SELECT
        id,
        source_key,
        status,
        attempts,
        finished_at,
        error,
        coalesce(finished_at, started_at, created_at) AS sort_at
      FROM ${sourceSyncAuditsTable}
      ORDER BY sort_at DESC, id DESC
      LIMIT 10
    ) AS recent
  ),
  tavily_events AS (
    SELECT ${agentEventsTable.metadata} AS metadata
    FROM ${agentEventsTable}
    WHERE ${agentEventsTable.kind} = 'provider_search'
      AND ${agentEventsTable.metadata} ->> 'provider' = 'tavily'
  ),
  tavily_usage AS (
    SELECT
      count(*)::int AS "eventCount",
      count(*) FILTER (
        WHERE jsonb_typeof(metadata -> 'requestCount') = 'number'
      )::int AS "requestCountEvents",
      count(*) FILTER (
        WHERE jsonb_typeof(metadata -> 'estimatedCredits') = 'number'
      )::int AS "estimatedCreditEvents",
      count(*) FILTER (
        WHERE jsonb_typeof(metadata -> 'cacheHit') = 'boolean'
      )::int AS "cacheHitEventsRecorded",
      count(*) FILTER (WHERE metadata ->> 'cacheHit' = 'true')::int AS "cacheHitEvents",
      sum(
        CASE WHEN jsonb_typeof(metadata -> 'requestCount') = 'number'
             THEN (metadata ->> 'requestCount')::numeric ELSE 0 END
      )::float8 AS "requestCount",
      sum(
        CASE WHEN jsonb_typeof(metadata -> 'estimatedCredits') = 'number'
             THEN (metadata ->> 'estimatedCredits')::numeric ELSE 0 END
      )::float8 AS "estimatedCredits"
    FROM tavily_events
  ),
  extraction_counts AS (
    SELECT
      count(*)::int AS attempts,
      count(*) FILTER (WHERE ${researchCandidatesTable.extractionStatus} = 'extracted')::int AS successes
    FROM ${researchCandidatesTable}
    WHERE ${researchCandidatesTable.sourceKey} = 'tavily'
      AND ${researchCandidatesTable.status} = 'persisted'
      AND ${researchCandidatesTable.extractionStatus} IN ('extracted', 'no_claims')
  ),
  duplicate_counts AS (
    SELECT coalesce(jsonb_object_agg(dedupe_decision, decision_count), '{}'::jsonb) AS counts
    FROM (
      SELECT ${researchCandidatesTable.dedupeDecision} AS dedupe_decision,
             count(*)::int AS decision_count
      FROM ${researchCandidatesTable}
      GROUP BY ${researchCandidatesTable.dedupeDecision}
    ) AS decisions
  ),
  publication_actions AS (
    SELECT coalesce(
      ${sourceEventsTable.details} ->> 'publicationAction',
      CASE ${sourceEventsTable.eventType}
        WHEN 'publication_granted' THEN 'granted'
        WHEN 'publication_revoked' THEN 'revoked'
        WHEN 'publication_reapproved' THEN 'reapproved'
        WHEN 'visibility_changed' THEN CASE
          WHEN ${sourceEventsTable.details} ->> 'visibilityAfter' = 'public'
           AND coalesce(${sourceEventsTable.details} ->> 'visibilityBefore', '') <> 'public'
            THEN 'granted'
          WHEN ${sourceEventsTable.details} ->> 'visibilityBefore' = 'public'
           AND coalesce(${sourceEventsTable.details} ->> 'visibilityAfter', '') <> 'public'
            THEN 'revoked'
        END
      END
    ) AS action
    FROM ${sourceEventsTable}
    WHERE ${sourceEventsTable.details} ? 'publicationAction'
      OR ${sourceEventsTable.eventType} IN (
        'visibility_changed', 'publication_granted', 'publication_revoked', 'publication_reapproved'
      )
  ),
  publication_counts AS (
    SELECT coalesce(jsonb_object_agg(action, action_count), '{}'::jsonb) AS counts
    FROM (
      SELECT action, count(*)::int AS action_count
      FROM publication_actions
      WHERE action IS NOT NULL AND action <> ''
      GROUP BY action
    ) AS decisions
  ),
  quality_issue_counts AS (
    SELECT coalesce(jsonb_object_agg(issue, issue_count), '{}'::jsonb) AS counts
    FROM (
      SELECT quality_issue.issue AS issue, count(*)::int AS issue_count
      FROM ${opportunitiesTable}
      CROSS JOIN LATERAL unnest(${opportunitiesTable.qualityIssues}) AS quality_issue(issue)
      WHERE quality_issue.issue IS NOT NULL
      GROUP BY quality_issue.issue
    ) AS issues
  ),
  job_counts AS (
    SELECT
      count(*) FILTER (WHERE ${researchJobsTable.status} = 'queued')::int AS "queuedJobs",
      count(*) FILTER (WHERE ${researchJobsTable.status} = 'failed')::int AS "failedJobs"
    FROM ${researchJobsTable}
  )
  SELECT
    opportunity_counts."totalOpportunities",
    opportunity_counts."activeOpportunities",
    opportunity_counts."upcomingOpportunities",
    opportunity_counts."expiredOpportunities",
    opportunity_counts."unverifiedOpportunities",
    opportunity_counts."publicOpportunities",
    source_distribution.counts AS "sourceDistribution",
    synchronization_counts."lastSynchronizationAt",
    synchronization_counts."failedSynchronizationJobs",
    recent_synchronization_jobs.jobs AS "recentSynchronizationJobs",
    tavily_usage."eventCount" AS "tavilyEventCount",
    tavily_usage."requestCountEvents" AS "tavilyRequestCountEvents",
    tavily_usage."estimatedCreditEvents" AS "tavilyEstimatedCreditEvents",
    tavily_usage."cacheHitEventsRecorded" AS "tavilyCacheHitEventsRecorded",
    tavily_usage."cacheHitEvents" AS "tavilyCacheHitEvents",
    tavily_usage."requestCount" AS "tavilyRequestCount",
    tavily_usage."estimatedCredits" AS "tavilyEstimatedCredits",
    extraction_counts.attempts AS "extractionAttempts",
    extraction_counts.successes AS "extractionSuccesses",
    duplicate_counts.counts AS "duplicateDecisions",
    publication_counts.counts AS "publicationDecisions",
    quality_issue_counts.counts AS "qualityIssueCounts",
    job_counts."queuedJobs",
    job_counts."failedJobs"
  FROM opportunity_counts
  CROSS JOIN source_distribution
  CROSS JOIN synchronization_counts
  CROSS JOIN recent_synchronization_jobs
  CROSS JOIN tavily_usage
  CROSS JOIN extraction_counts
  CROSS JOIN duplicate_counts
  CROSS JOIN publication_counts
  CROSS JOIN quality_issue_counts
  CROSS JOIN job_counts
`;

export function toOperatorMetrics(row: OperatorMetricsRow, generatedAt: Date) {
  const tavilyEventsExist = row.tavilyEventCount > 0;
  const requestCountsComplete = row.tavilyRequestCountEvents === row.tavilyEventCount;
  const creditCountsComplete = row.tavilyEstimatedCreditEvents === row.tavilyEventCount;
  const cacheHitsComplete = row.tavilyCacheHitEventsRecorded === row.tavilyEventCount;

  return {
    generatedAt,
    totalOpportunities: row.totalOpportunities,
    activeOpportunities: row.activeOpportunities,
    upcomingOpportunities: row.upcomingOpportunities,
    expiredOpportunities: row.expiredOpportunities,
    unverifiedOpportunities: row.unverifiedOpportunities,
    publicOpportunities: row.publicOpportunities,
    sourceDistribution: row.sourceDistribution,
    lastSynchronizationAt: row.lastSynchronizationAt,
    failedSynchronizationJobs: row.failedSynchronizationJobs,
    recentSynchronizationJobs: row.recentSynchronizationJobs,
    tavilyUsage: tavilyEventsExist
      ? {
        provider: "tavily",
        basis: "Persisted provider_search agent-event estimates; not billing.",
        estimate: true,
        billing: false,
        eventCount: row.tavilyEventCount,
        requestCount: requestCountsComplete ? row.tavilyRequestCount : null,
        estimatedCredits: creditCountsComplete ? row.tavilyEstimatedCredits : null,
        cacheHit: cacheHitsComplete ? row.tavilyCacheHitEvents > 0 : null,
        cacheHitEvents: row.tavilyCacheHitEvents,
      }
      : null,
    extractSuccessRate: row.extractionAttempts > 0
      ? row.extractionSuccesses / row.extractionAttempts
      : null,
    duplicateDecisions: row.duplicateDecisions,
    publicationDecisions: row.publicationDecisions,
    qualityIssueCounts: row.qualityIssueCounts,
    queuedJobs: row.queuedJobs,
    failedJobs: row.failedJobs,
    extractSuccessRateBasis: EXTRACT_SUCCESS_RATE_BASIS,
  };
}

export function createOperatorMetricsRouter(options: OperatorMetricsRouterOptions = {}): IRouter {
  const router: IRouter = Router();
  const database = options.database ?? db;
  const limiter = options.limiter ?? operatorMetricsRateLimit;
  const now = options.now ?? (() => new Date());

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/admin/metrics", requireOperatorUser, limiter, async (_req, res): Promise<void> => {
    try {
      const result = await database.execute<OperatorMetricsRow>(operatorMetricsQuery);
      const row = result.rows[0];
      if (!row) throw new Error("Operator metrics query returned no row.");
      const metrics = toOperatorMetrics(row, now());
      // OperatorMetrics allows additional properties. Validate with the shipped
      // contract, then retain the documented extractSuccessRateBasis property.
      GetOperatorMetricsResponse.parse(metrics);
      res.json(metrics);
    } catch {
      res.status(500).json({ error: "Operator metrics could not be loaded." });
    }
  });

  return router;
}

export default createOperatorMetricsRouter();
