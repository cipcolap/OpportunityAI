import { eq, sql } from "drizzle-orm";
import { db, sourceSyncAuditsTable } from "@workspace/db";
import { loadJasaArchiveFile } from "../jasa-archive-file.ts";
import { importJasaArchive, type JasaImportReport } from "../jasa-import.ts";
import { logger } from "../logger.ts";
import { JASA_SOURCE, jasaIngestionApproved } from "../sources/jasa.ts";
import { SourceAdapterError } from "../sources/types.ts";
import { JobLeaseLostError } from "./errors.ts";
import { recordSourceHealth } from "./health.ts";
import { jasaSyncIntervalMs, sanitizeErrorMessage } from "./policy.ts";
import {
  enqueueMaintenanceJob,
  type ClaimedMaintenanceJob,
} from "./queue.ts";
import { throwIfLeaseLost } from "./heartbeat.ts";

const JASA_SOURCE_KEY = "jasa";
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function jasaSyncEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.JASA_SYNC_ENABLED?.trim().toLowerCase() !== "false" && jasaIngestionApproved(env);
}

export async function scheduleDueMaintenanceJobs(
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<string[]> {
  if (!jasaSyncEnabled(env)) return [];
  const [latest] = await db.select({ finishedAt: sourceSyncAuditsTable.finishedAt })
    .from(sourceSyncAuditsTable)
    .where(eq(sourceSyncAuditsTable.sourceKey, JASA_SOURCE_KEY))
    .orderBy(sql`${sourceSyncAuditsTable.finishedAt} DESC NULLS LAST`)
    .limit(1);
  const dueAt = latest?.finishedAt
    ? new Date(latest.finishedAt.getTime() + jasaSyncIntervalMs(env))
    : now;
  if (dueAt > now) return [];
  const jobId = await enqueueMaintenanceJob({
    sourceKey: JASA_SOURCE_KEY,
    availableAt: now,
    triggerKind: latest ? "schedule" : "startup",
  });
  return jobId ? [jobId] : [];
}

async function startAudit(job: ClaimedMaintenanceJob, now: Date): Promise<void> {
  const result = await db.execute(sql`
    UPDATE source_sync_audits AS a
    SET status = 'running', attempts = ${job.attempts}, started_at = ${now}, finished_at = NULL, error = NULL, updated_at = now()
    FROM research_jobs AS j
    WHERE a.job_id = j.id
      AND j.id = ${job.id}
      AND j.status = 'processing'
      AND j.locked_by = ${job.workerId}
    RETURNING a.id
  `);
  if (result.rows.length === 0) throw new JobLeaseLostError("The maintenance job lease is no longer owned by this worker.");
}

async function completeAudit(
  tx: Transaction,
  job: ClaimedMaintenanceJob,
  report: JasaImportReport,
  contentHash: string,
  now: Date,
): Promise<boolean> {
  const status = report.rejected > 0 ? "partial" : "completed";
  const metadata = JSON.stringify({
    categories: report.categories,
    statuses: report.statuses,
    rejections: report.rejections,
    removalReconciliationSkipped: report.removalReconciliationSkipped,
    unavailable: report.unavailable,
    recovered: report.recovered,
    contentHash,
  });
  const result = await tx.execute(sql`
    UPDATE source_sync_audits AS a
    SET status = ${status},
        attempts = ${job.attempts},
        finished_at = ${now},
        total = ${report.total},
        inserted = ${report.inserted},
        updated = ${report.updated},
        skipped = ${report.skipped},
        rejected = ${report.rejected},
        matched_existing = ${report.matchedExisting},
        protected_official = ${report.protectedOfficial},
        public_sources = ${report.publicSources},
        private_sources = ${report.privateSources},
        error = ${report.rejected > 0 ? sanitizeErrorMessage(report.rejections.map((item) => item.reason).join(" | ")) : null},
        metadata = ${metadata}::jsonb,
        updated_at = now()
    FROM research_jobs AS j
    WHERE a.job_id = j.id
      AND j.id = ${job.id}
      AND j.status = 'processing'
      AND j.locked_by = ${job.workerId}
    RETURNING a.id
  `);
  return result.rows.length > 0;
}

export async function completeMaintenanceJob(
  job: ClaimedMaintenanceJob,
  report: JasaImportReport,
  contentHash: string,
  now: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await completeAudit(tx, job, report, contentHash, now))) {
      throw new JobLeaseLostError("The maintenance job lease was lost before its audit could be completed.");
    }
    const result = await tx.execute(sql`
      UPDATE research_jobs
      SET status = 'completed', finished_at = now(), locked_at = NULL, locked_by = NULL, updated_at = now()
      WHERE id = ${job.id}
        AND status = 'processing'
        AND locked_by = ${job.workerId}
        AND run_id IS NULL
        AND kind = 'maintenance'
      RETURNING id
    `);
    if (result.rows.length === 0) {
      throw new JobLeaseLostError("The maintenance job lease was lost before completion.");
    }
  });
}

export async function recordMaintenanceFailure(
  job: ClaimedMaintenanceJob,
  status: "scheduled" | "failed" | "cancelled",
  error: unknown,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE source_sync_audits AS a
    SET status = ${status},
        attempts = ${job.attempts},
        finished_at = ${status === "scheduled" ? null : new Date()},
        error = ${sanitizeErrorMessage(error)},
        updated_at = now()
    FROM research_jobs AS j
    WHERE a.job_id = j.id
      AND j.id = ${job.id}
      AND j.status = 'processing'
      AND j.locked_by = ${job.workerId}
    RETURNING a.id
  `);
  return result.rows.length > 0;
}

export async function executeMaintenanceJob(
  job: ClaimedMaintenanceJob,
  signal?: AbortSignal,
  options: { reconcileRemovals?: boolean } = {},
): Promise<void> {
  if (job.sourceKey !== JASA_SOURCE_KEY) {
    throw new SourceAdapterError("unsupported", `No maintenance handler is configured for ${job.sourceKey}.`);
  }
  const env = process.env;
  if (!jasaSyncEnabled(env) || !jasaIngestionApproved(env)) {
    throw new SourceAdapterError("terms_restricted", "Scoped JASA ingestion authorization is not enabled.");
  }
  throwIfLeaseLost(signal);
  await startAudit(job, new Date());
  const log = logger.child({ component: "source-maintenance", jobId: job.id, sourceKey: job.sourceKey });

  let loaded: Awaited<ReturnType<typeof loadJasaArchiveFile>>;
  try {
    loaded = await loadJasaArchiveFile(env.JASA_ARCHIVE_PATH ?? "");
  } catch (error) {
    throw new SourceAdapterError("validation", sanitizeErrorMessage(error));
  }
  throwIfLeaseLost(signal);
  if (!Array.isArray(loaded.archive) || loaded.archive.length === 0) {
    throw new SourceAdapterError("parse_error", "The JASA archive must contain a non-empty JSON array.");
  }

  const report = await importJasaArchive(loaded.archive, {
    env,
    assertWritable: () => throwIfLeaseLost(signal),
    reconcileRemovals: options.reconcileRemovals,
  });
  await completeMaintenanceJob(job, report, loaded.contentHash, new Date());
  await recordSourceHealth(JASA_SOURCE, {
    ok: report.rejected === 0,
    error: report.rejected > 0 ? `${report.rejected} JASA archive records were rejected.` : undefined,
  });
  log.info({
    total: report.total,
    inserted: report.inserted,
    updated: report.updated,
    skipped: report.skipped,
    rejected: report.rejected,
    unavailable: report.unavailable,
    recovered: report.recovered,
    contentHash: loaded.contentHash,
  }, report.rejected > 0 ? "JASA synchronization completed partially" : "JASA synchronization completed");
}
