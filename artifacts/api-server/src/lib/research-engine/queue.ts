import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, researchJobsTable, sourceSyncAuditsTable } from "@workspace/db";
import type { JobStatus } from "./policy.ts";
import { sanitizeErrorMessage } from "./policy.ts";

type ClaimedJobBase = {
  id: string;
  sourceKey: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  workerId: string;
};

export type ClaimedResearchJob = ClaimedJobBase & {
  runId: string;
  kind: "plan" | "source";
};

export type ClaimedMaintenanceJob = ClaimedJobBase & {
  runId: null;
  kind: "maintenance";
};

export type ClaimedNotificationJob = ClaimedJobBase & {
  runId: null;
  kind: "notification";
};

export type ClaimedJob = ClaimedResearchJob | ClaimedMaintenanceJob | ClaimedNotificationJob;

function mapJobRow(row: Record<string, unknown>): ClaimedJob | null {
  if (
    typeof row.id !== "string" ||
    (row.run_id !== null && typeof row.run_id !== "string") ||
    (row.kind !== "plan" && row.kind !== "source" && row.kind !== "maintenance" && row.kind !== "notification") ||
    typeof row.source_key !== "string" ||
    typeof row.status !== "string" ||
    typeof row.attempts !== "number" ||
    typeof row.max_attempts !== "number" ||
    typeof row.locked_by !== "string"
  ) {
    return null;
  }
  const base = {
    id: row.id,
    sourceKey: row.source_key,
    status: row.status as JobStatus,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    workerId: row.locked_by,
  };
  if (row.kind === "maintenance" && row.run_id === null) {
    return { ...base, runId: null, kind: "maintenance" };
  }
  if (row.kind === "notification" && row.run_id === null) {
    return { ...base, runId: null, kind: "notification" };
  }
  if ((row.kind === "plan" || row.kind === "source") && typeof row.run_id === "string") {
    return { ...base, runId: row.run_id, kind: row.kind };
  }
  return null;
}

export async function enqueueJob(input: {
  runId: string;
  kind: "plan" | "source";
  sourceKey?: string;
  maxAttempts?: number;
}): Promise<void> {
  await db
    .insert(researchJobsTable)
    .values({
      id: randomUUID(),
      runId: input.runId,
      kind: input.kind,
      sourceKey: input.sourceKey ?? "",
      maxAttempts: input.maxAttempts ?? 3,
    })
    .onConflictDoNothing({
      target: [researchJobsTable.runId, researchJobsTable.kind, researchJobsTable.sourceKey],
    });
}

export async function enqueueMaintenanceJob(input: {
  sourceKey: string;
  availableAt?: Date;
  triggerKind?: "schedule" | "manual" | "startup";
  maxAttempts?: number;
}): Promise<string | null> {
  return db.transaction(async (tx) => {
    const id = randomUUID();
    const [job] = await tx.insert(researchJobsTable).values({
      id,
      runId: null,
      kind: "maintenance",
      sourceKey: input.sourceKey,
      availableAt: input.availableAt ?? new Date(),
      maxAttempts: input.maxAttempts ?? 3,
    }).onConflictDoNothing().returning({ id: researchJobsTable.id });
    if (!job) return null;
    await tx.insert(sourceSyncAuditsTable).values({
      id: randomUUID(),
      jobId: job.id,
      sourceKey: input.sourceKey,
      triggerKind: input.triggerKind ?? "schedule",
    });
    return job.id;
  });
}

export async function enqueueNotificationJob(input: {
  availableAt?: Date;
  maxAttempts?: number;
} = {}): Promise<string | null> {
  const result = await db.execute(sql`
    INSERT INTO research_jobs (
      id, run_id, kind, source_key, status, attempts, max_attempts,
      available_at, created_at, updated_at
    ) VALUES (
      ${randomUUID()}, NULL, 'notification', 'notifications', 'queued', 0,
      ${input.maxAttempts ?? 3}, ${input.availableAt ?? sql`now()`}, now(), now()
    )
    ON CONFLICT (source_key)
      WHERE run_id IS NULL AND kind = 'notification' AND status IN ('queued', 'processing')
    DO UPDATE SET available_at = CASE
      WHEN research_jobs.status = 'queued'
        THEN LEAST(research_jobs.available_at, EXCLUDED.available_at)
      ELSE research_jobs.available_at
    END, updated_at = now()
    RETURNING id
  `);
  const id = result.rows[0]?.id;
  return typeof id === "string" ? id : null;
}

/**
 * Atomically claims one due job. FOR UPDATE SKIP LOCKED prevents two workers
 * from claiming the same row, and the run-state filter stops work for runs that
 * were cancelled or already finished. Maintenance jobs have no student run.
 */
export async function claimNextJob(workerId: string, kind?: ClaimedJob["kind"]): Promise<ClaimedJob | null> {
  const kindCondition = kind ? sql`kind = ${kind}` : sql`true`;
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = 'processing',
        locked_at = now(),
        locked_by = ${workerId},
        started_at = COALESCE(j.started_at, now()),
        attempts = j.attempts + 1,
        updated_at = now()
    WHERE j.id = (
      SELECT id FROM research_jobs
      WHERE status = 'queued'
        AND available_at <= now()
        AND ${kindCondition}
        AND (
          (run_id IS NULL AND kind IN ('maintenance', 'notification'))
          OR run_id IN (SELECT id FROM agent_runs WHERE status IN ('queued', 'running'))
        )
      ORDER BY available_at ASC, created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING j.id, j.run_id, j.kind, j.source_key, j.status, j.attempts, j.max_attempts, j.locked_by
  `);
  const row = result.rows[0];
  return row ? mapJobRow(row) : null;
}

const activeJobScope = sql`(
  (j.run_id IS NULL AND j.kind IN ('maintenance', 'notification'))
  OR EXISTS (
    SELECT 1 FROM agent_runs AS r
    WHERE r.id = j.run_id AND r.status IN ('queued', 'running')
  )
)`;

/**
 * Extends the lease only while this worker still owns a processing job whose
 * run is still active, or an operator maintenance job. A stale worker gets
 * `false` and must stop working.
 */
export async function heartbeatJob(jobId: string, workerId: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET locked_at = now(), updated_at = now()
    WHERE j.id = ${jobId}
      AND j.status = 'processing'
      AND j.locked_by = ${workerId}
      AND ${activeJobScope}
    RETURNING j.id
  `);
  return result.rows.length > 0;
}

/**
 * Returns an unfinished job to the queue on graceful shutdown. Only the
 * current owner can release, so a worker that already lost the lease cannot
 * interfere with the job's new owner.
 */
export async function releaseJobLease(
  jobId: string,
  workerId: string,
  reason = "Worker stopped before the job finished.",
): Promise<boolean> {
  const message = sanitizeErrorMessage(reason);
  return db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      UPDATE research_jobs AS j
      SET status = 'queued',
          available_at = now(),
          locked_at = NULL,
          locked_by = NULL,
          last_error = COALESCE(j.last_error, ${message}),
          updated_at = now()
      WHERE j.id = ${jobId}
        AND j.status = 'processing'
        AND j.locked_by = ${workerId}
      RETURNING j.id, j.run_id, j.kind, j.attempts
    `);
    const row = result.rows[0];
    if (!row) return false;
    if (row.run_id === null && row.kind === "maintenance") {
      await tx.execute(sql`
        UPDATE source_sync_audits
        SET status = 'scheduled', attempts = ${row.attempts}, started_at = NULL, finished_at = NULL,
            error = ${message}, updated_at = now()
        WHERE job_id = ${jobId}
      `);
    }
    return true;
  });
}

export async function markJobCompleted(jobId: string, workerId: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = 'completed',
        finished_at = now(),
        locked_at = NULL,
        locked_by = NULL,
        updated_at = now()
    WHERE j.id = ${jobId}
      AND j.status = 'processing'
      AND j.locked_by = ${workerId}
      AND ${activeJobScope}
    RETURNING j.id
  `);
  return result.rows.length > 0;
}

export async function markJobFailed(jobId: string, workerId: string, error: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = 'failed',
        finished_at = now(),
        locked_at = NULL,
        locked_by = NULL,
        last_error = ${sanitizeErrorMessage(error)},
        updated_at = now()
    WHERE j.id = ${jobId}
      AND j.status = 'processing'
      AND j.locked_by = ${workerId}
      AND ${activeJobScope}
    RETURNING j.id
  `);
  return result.rows.length > 0;
}

/**
 * Cancellation is terminal for the job as well, so it does not require the run
 * to remain active. Ownership still has to match to avoid clobbering another
 * worker's lease.
 */
export async function markJobCancelled(
  jobId: string,
  workerId: string,
  reason = "Research run was cancelled.",
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = 'cancelled',
        finished_at = now(),
        locked_at = NULL,
        locked_by = NULL,
        last_error = ${sanitizeErrorMessage(reason)},
        updated_at = now()
    WHERE j.id = ${jobId}
      AND j.status = 'processing'
      AND j.locked_by = ${workerId}
    RETURNING j.id
  `);
  return result.rows.length > 0;
}

export async function scheduleJobRetry(
  jobId: string,
  workerId: string,
  availableAt: Date,
  error: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = 'queued',
        available_at = ${availableAt},
        locked_at = NULL,
        locked_by = NULL,
        last_error = ${sanitizeErrorMessage(error)},
        updated_at = now()
    WHERE j.id = ${jobId}
      AND j.status = 'processing'
      AND j.locked_by = ${workerId}
      AND ${activeJobScope}
    RETURNING j.id
  `);
  return result.rows.length > 0;
}

export async function cancelUnfinishedJobsForRun(runId: string, reason: string): Promise<number> {
  const rows = await db
    .update(researchJobsTable)
    .set({
      status: "cancelled",
      finishedAt: new Date(),
      lockedAt: null,
      lockedBy: null,
      lastError: sanitizeErrorMessage(reason),
      updatedAt: new Date(),
    })
    .where(and(
      eq(researchJobsTable.runId, runId),
      inArray(researchJobsTable.status, ["queued", "processing"]),
    ))
    .returning({ id: researchJobsTable.id });
  return rows.length;
}

export type JobCounts = {
  totalSources: number;
  activeSources: number;
  completedSources: number;
  failedSources: number;
};

export async function countSourceJobs(runId: string): Promise<JobCounts> {
  const rows = await db
    .select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${researchJobsTable.status} IN ('queued', 'processing'))::int`,
      completed: sql<number>`count(*) FILTER (WHERE ${researchJobsTable.status} = 'completed')::int`,
      failed: sql<number>`count(*) FILTER (WHERE ${researchJobsTable.status} = 'failed')::int`,
    })
    .from(researchJobsTable)
    .where(and(eq(researchJobsTable.runId, runId), eq(researchJobsTable.kind, "source")));
  const row = rows[0];
  return {
    totalSources: row?.total ?? 0,
    activeSources: row?.active ?? 0,
    completedSources: row?.completed ?? 0,
    failedSources: row?.failed ?? 0,
  };
}

/**
 * Recovers jobs whose worker lock expired and cancels work belonging to
 * cancelled runs. Returns affected run ids so the caller can finalize them.
 */
export async function reapStaleJobs(timeoutMs: number): Promise<string[]> {
  const result = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = CASE
          WHEN r.status = 'cancelled' THEN 'cancelled'
          WHEN j.attempts >= j.max_attempts THEN 'failed'
          ELSE 'queued'
        END,
        available_at = CASE
          WHEN r.status = 'cancelled' OR j.attempts >= j.max_attempts THEN j.available_at
          ELSE now()
        END,
        locked_at = NULL,
        locked_by = NULL,
        finished_at = CASE
          WHEN r.status = 'cancelled' OR j.attempts >= j.max_attempts THEN now()
          ELSE NULL
        END,
        last_error = COALESCE(j.last_error, 'Worker lock expired before the job finished.'),
        updated_at = now()
    FROM agent_runs AS r
    WHERE j.run_id = r.id
      AND j.status = 'processing'
      AND j.locked_at < now() - (${Math.trunc(timeoutMs)}::bigint * interval '1 millisecond')
    RETURNING j.run_id
  `);
  const runIds = new Set<string>();
  for (const row of result.rows) {
    if (typeof row.run_id === "string") runIds.add(row.run_id);
  }

  await db.execute(sql`
    WITH recovered AS (
      UPDATE research_jobs AS j
      SET status = CASE
            WHEN j.attempts >= j.max_attempts THEN 'failed'
            ELSE 'queued'
          END,
          available_at = CASE
            WHEN j.attempts >= j.max_attempts THEN j.available_at
            ELSE now()
          END,
          locked_at = NULL,
          locked_by = NULL,
          finished_at = CASE
            WHEN j.attempts >= j.max_attempts THEN now()
            ELSE NULL
          END,
          last_error = COALESCE(j.last_error, 'Worker lock expired before the job finished.'),
          updated_at = now()
      WHERE j.run_id IS NULL
        AND j.kind IN ('maintenance', 'notification')
        AND j.status = 'processing'
        AND j.locked_at < now() - (${Math.trunc(timeoutMs)}::bigint * interval '1 millisecond')
      RETURNING j.id, j.status, j.attempts, j.last_error
    )
    UPDATE source_sync_audits AS a
    SET status = CASE WHEN r.status = 'failed' THEN 'failed' ELSE 'scheduled' END,
        attempts = r.attempts,
        finished_at = CASE WHEN r.status = 'failed' THEN now() ELSE NULL END,
        error = r.last_error,
        updated_at = now()
    FROM recovered AS r
    WHERE a.job_id = r.id
  `);

  const queuedForCancelled = await db.execute(sql`
    UPDATE research_jobs AS j
    SET status = 'cancelled',
        finished_at = now(),
        last_error = COALESCE(j.last_error, 'Research run was cancelled.'),
        updated_at = now()
    FROM agent_runs AS r
    WHERE j.run_id = r.id
      AND r.status = 'cancelled'
      AND j.status = 'queued'
    RETURNING j.run_id
  `);
  for (const row of queuedForCancelled.rows) {
    if (typeof row.run_id === "string") runIds.add(row.run_id);
  }
  return [...runIds];
}

export async function hasActiveRunsForUser(userId: string): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS count
    FROM agent_runs
    WHERE user_id = ${userId} AND status IN ('queued', 'running')
  `);
  const count = rows.rows[0]?.count;
  return typeof count === "number" ? count : 0;
}

export async function listJobsForRun(runId: string) {
  return db.select().from(researchJobsTable).where(eq(researchJobsTable.runId, runId));
}

export async function markQueuedJobsFailed(runId: string, reason: string): Promise<void> {
  await db
    .update(researchJobsTable)
    .set({ status: "failed", finishedAt: new Date(), lastError: sanitizeErrorMessage(reason), updatedAt: new Date() })
    .where(and(eq(researchJobsTable.runId, runId), inArray(researchJobsTable.status, ["queued", "processing"])));
}
