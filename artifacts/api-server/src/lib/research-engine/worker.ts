import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { logger } from "../logger.ts";
import { getSourceDefinition } from "../sources/registry.ts";
import { SourceAdapterError } from "../sources/types.ts";
import {
  claimNextJob,
  heartbeatJob,
  markJobCancelled,
  markJobCompleted,
  markJobFailed,
  enqueueNotificationJob,
  releaseJobLease,
  reapStaleJobs,
  scheduleJobRetry,
  type ClaimedJob,
} from "./queue.ts";
import { executePlanJob, executeSourceJob } from "./job-runner.ts";
import { recordSourceHealth } from "./health.ts";
import { addRunEvent, RUN_EVENT_KINDS } from "./events.ts";
import { finalizeRunIfIdle, isRunCancelled, recomputeRunCounters } from "./lifecycle.ts";
import {
  decideJobFailure,
  lockTimeoutMs,
  sanitizeErrorMessage,
  workerConcurrency,
} from "./policy.ts";
import { startLeaseHeartbeat } from "./heartbeat.ts";
import { JobLeaseLostError, RunNotWritableError, WorkerShutdownError } from "./errors.ts";
import { executeMaintenanceJob, recordMaintenanceFailure, scheduleDueMaintenanceJobs } from "./maintenance.ts";
import { processNotificationCycle } from "../notifications.ts";

const POLL_INTERVAL_MS = 2_000;
const REAP_EVERY_TICKS = 5;
const SCHEDULE_EVERY_TICKS = 30;
const NOTIFICATION_EVERY_TICKS = 30;

export const WORKER_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
const concurrency = workerConcurrency();

type ActiveJob = {
  workerId: string;
  controller: AbortController;
  stopHeartbeat: () => void;
};

let started = false;
let stopping = false;
let inFlight = 0;
let timer: NodeJS.Timeout | null = null;
let ticks = 0;
const activeJobs = new Map<string, ActiveJob>();

export function startResearchWorker(): boolean {
  if (process.env.RESEARCH_WORKER_ENABLED?.trim().toLowerCase() === "false") {
    logger.warn("Research worker is disabled by RESEARCH_WORKER_ENABLED=false");
    return false;
  }
  if (started) return true;
  started = true;
  stopping = false;
  schedule(0);
  logger.info({ workerId: WORKER_ID, concurrency }, "Research worker started");
  return true;
}

function schedule(delayMs = POLL_INTERVAL_MS): void {
  if (stopping) return;
  timer = setTimeout(() => {
    void tick();
  }, delayMs);
  timer.unref?.();
}

async function tick(): Promise<void> {
  timer = null;
  if (stopping) return;
  ticks += 1;
  try {
    if (ticks % REAP_EVERY_TICKS === 1) {
      const runIds = await reapStaleJobs(lockTimeoutMs());
      for (const runId of runIds) {
        try {
          await finalizeRunIfIdle(runId);
        } catch (error) {
          logger.error({ err: error, runId }, "Finalizing a recovered research run failed");
        }
      }
    }
    if (ticks % SCHEDULE_EVERY_TICKS === 1) {
      try {
        const scheduled = await scheduleDueMaintenanceJobs();
        if (scheduled.length > 0) logger.info({ jobIds: scheduled }, "Scheduled due source synchronization");
      } catch (error) {
        logger.error({ err: error }, "Scheduling source synchronization failed");
      }
    }
    if (ticks % NOTIFICATION_EVERY_TICKS === 1) {
      try {
        await enqueueNotificationJob();
      } catch (error) {
        logger.error({ err: error }, "Scheduling notification processing failed");
      }
    }
    while (!stopping && inFlight < concurrency) {
      const job = await claimNextJob(WORKER_ID);
      if (!job) break;
      inFlight += 1;
      void runJob(job).finally(() => {
        inFlight -= 1;
      });
    }
  } catch (error) {
    logger.error({ err: error }, "Research worker poll failed");
  } finally {
    schedule();
  }
}

async function runJob(job: ClaimedJob): Promise<void> {
  const log = logger.child({
    component: "research-worker",
    workerId: WORKER_ID,
    runId: job.runId,
    jobId: job.id,
    jobKind: job.kind,
    sourceKey: job.sourceKey || null,
  });
  const controller = new AbortController();
  const stopHeartbeat = startLeaseHeartbeat({
    intervalMs: Math.max(1_000, Math.floor(lockTimeoutMs() / 3)),
    renew: () => heartbeatJob(job.id, job.workerId),
    onError: (error) => log.error({ err: error }, "Research job lease heartbeat failed"),
    onLost: (reason) => {
      log.warn({ reason }, "Research job lease lost; stopping work");
      if (!controller.signal.aborted) {
        controller.abort(new JobLeaseLostError(reason));
      }
    },
  });
  activeJobs.set(job.id, { workerId: job.workerId, controller, stopHeartbeat });

  let leaseLost = false;
  let released = false;
  try {
    if (job.kind === "maintenance") {
      await executeMaintenanceJob(job, controller.signal);
    } else if (job.kind === "notification") {
      const cycle = await processNotificationCycle();
      controller.signal.throwIfAborted();
      if (!(await markJobCompleted(job.id, job.workerId))) {
        throw new JobLeaseLostError("The notification job lease was lost before completion.");
      }
      if (cycle.nextAt) {
        try {
          await enqueueNotificationJob({ availableAt: cycle.nextAt });
        } catch (error) {
          log.error({ err: error, nextAt: cycle.nextAt }, "Scheduling the next notification cycle failed");
        }
      }
      if (cycle.generated > 0 || cycle.delivered > 0) {
        log.info(cycle, "Notification cycle completed");
      }
    } else if (job.kind === "plan") {
      await executePlanJob(job, controller.signal);
    } else {
      await executeSourceJob(job, controller.signal);
    }
  } catch (error) {
    leaseLost = error instanceof JobLeaseLostError ||
      controller.signal.reason instanceof JobLeaseLostError;
    const shutdownAbort = stopping && controller.signal.reason instanceof WorkerShutdownError;
    if (shutdownAbort) {
      released = await releaseJobLease(
        job.id,
        job.workerId,
        "Worker shutdown interrupted this job.",
      );
      if (released) log.info("Research job lease released for retry after shutdown");
    } else if (leaseLost) {
      log.warn({ err: error }, "Research job stopped after losing its lease");
    } else if (stopping && !(error instanceof RunNotWritableError)) {
      released = await releaseJobLease(
        job.id,
        job.workerId,
        "Worker shutdown interrupted this job.",
      );
      if (released) log.info("Research job lease released for retry after shutdown");
    } else {
      await handleJobFailure(job, error, log);
    }
  } finally {
    stopHeartbeat();
    activeJobs.delete(job.id);
  }

  if (leaseLost || released || job.runId === null) return;
  try {
    await recomputeRunCounters(job.runId);
    await finalizeRunIfIdle(job.runId);
  } catch (error) {
    log.error({ err: error }, "Finalizing a research run failed");
  }
}

async function handleJobFailure(job: ClaimedJob, error: unknown, log: typeof logger): Promise<void> {
  if (error instanceof JobLeaseLostError) {
    log.warn("Research job failure ignored because the lease is no longer owned by this worker");
    return;
  }
  if (error instanceof RunNotWritableError) {
    await markJobCancelled(job.id, job.workerId, "Research run is no longer writable.");
    return;
  }

  const mapped = error instanceof SourceAdapterError
    ? error
    : new SourceAdapterError("network", sanitizeErrorMessage(error), { retryable: true });

  if (job.kind === "maintenance") {
    const decision = decideJobFailure({
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      retryable: mapped.retryable,
      retryAfterMs: mapped.retryAfterMs,
    });
    if (decision.action === "retry") {
      await recordMaintenanceFailure(job, "scheduled", mapped.message);
      const scheduled = await scheduleJobRetry(job.id, job.workerId, decision.availableAt, mapped.message);
      if (scheduled) log.info({ code: mapped.code, delayMs: decision.delayMs }, "Source synchronization scheduled for retry");
      return;
    }
    await recordMaintenanceFailure(job, "failed", mapped.message);
    if (await markJobFailed(job.id, job.workerId, mapped.message)) {
      const definition = getSourceDefinition(job.sourceKey);
      if (definition) await recordSourceHealth(definition, { ok: false, error: mapped.message });
      log.warn({ code: mapped.code, attempts: job.attempts }, "Source synchronization failed permanently");
    }
    return;
  }

  if (job.kind === "notification") {
    const decision = decideJobFailure({
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      retryable: mapped.retryable,
      retryAfterMs: mapped.retryAfterMs,
    });
    if (decision.action === "retry") {
      const scheduled = await scheduleJobRetry(job.id, job.workerId, decision.availableAt, mapped.message);
      if (scheduled) log.info({ delayMs: decision.delayMs }, "Notification processing scheduled for retry");
      return;
    }
    if (await markJobFailed(job.id, job.workerId, mapped.message)) {
      log.warn({ attempts: job.attempts }, "Notification processing failed permanently");
    }
    return;
  }

  if (await isRunCancelled(job.runId)) {
    await markJobCancelled(job.id, job.workerId, "Research run was cancelled.");
    return;
  }

  const decision = decideJobFailure({
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    retryable: mapped.retryable,
    retryAfterMs: mapped.retryAfterMs,
  });

  if (decision.action === "retry") {
    const scheduled = await scheduleJobRetry(job.id, job.workerId, decision.availableAt, mapped.message);
    if (scheduled) {
      await addRunEvent(
        job.runId,
        RUN_EVENT_KINDS.retryScheduled,
        `Transient source error; retrying in ${Math.round(decision.delayMs / 1000)}s.`,
        "queued",
        {
          jobKind: job.kind,
          sourceKey: job.sourceKey,
          sourceName: getSourceDefinition(job.sourceKey)?.name ?? job.sourceKey,
          attempt: job.attempts,
          delayMs: decision.delayMs,
          code: mapped.code,
          message: mapped.message,
        },
      );
    }
    log.info({ code: mapped.code, delayMs: decision.delayMs }, "Research job scheduled for retry");
    return;
  }

  const failed = await markJobFailed(job.id, job.workerId, mapped.message);
  if (!failed) return;

  if (job.kind === "plan") {
    await addRunEvent(job.runId, "planning", `Research planning failed: ${mapped.message}`, "failed", {
      code: mapped.code,
      message: mapped.message,
    });
  } else {
    await addRunEvent(job.runId, RUN_EVENT_KINDS.sourceFailed, `Source failed: ${mapped.message}`, "failed", {
      sourceKey: job.sourceKey,
      sourceName: getSourceDefinition(job.sourceKey)?.name ?? job.sourceKey,
      attempts: job.attempts,
      code: mapped.code,
      message: mapped.message,
    });
    const definition = getSourceDefinition(job.sourceKey);
    if (definition) await recordSourceHealth(definition, { ok: false, error: mapped.message });
  }
  log.warn({ code: mapped.code, attempts: job.attempts }, "Research job failed permanently");
}

export async function stopResearchWorker(timeoutMs = 5_000): Promise<void> {
  if (!started) return;
  stopping = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  for (const entry of activeJobs.values()) {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new WorkerShutdownError());
    }
  }

  const startedAt = Date.now();
  while (inFlight > 0 && Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  for (const [jobId, entry] of activeJobs) {
    entry.stopHeartbeat();
    try {
      const released = await releaseJobLease(
        jobId,
        entry.workerId,
        "Worker shutdown interrupted this job.",
      );
      if (released) logger.info({ jobId }, "Released a research job lease during shutdown");
    } catch (error) {
      logger.error({ err: error, jobId }, "Releasing a research job lease during shutdown failed");
    }
  }

  if (inFlight > 0) {
    logger.warn({ inFlight }, "Research worker stopping with jobs still in flight; leases were released and stale locks will be recovered");
  } else {
    logger.info("Research worker stopped");
  }
  started = false;
}
