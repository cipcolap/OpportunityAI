import type { SourceAdapterErrorCode } from "../sources/types.ts";

export type JobStatus = "queued" | "processing" | "completed" | "failed" | "cancelled";
export type RunStatus = "queued" | "running" | "completed" | "partial" | "failed" | "cancelled";

export const RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "completed",
  "partial",
  "failed",
  "cancelled",
];

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  "completed",
  "partial",
  "failed",
  "cancelled",
];

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "running"];

export function isTerminalRunStatus(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

export function isActiveRunStatus(status: string): boolean {
  return (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
}

export function isTerminalJobStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

const RETRYABLE_CODES: readonly SourceAdapterErrorCode[] = [
  "timeout",
  "network",
  "rate_limited",
  "provider_unavailable",
];

export function isRetryableErrorCode(code: SourceAdapterErrorCode): boolean {
  return RETRYABLE_CODES.includes(code);
}

export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 30_000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Exponential backoff with jitter, never shorter than a safe Retry-After and
 * never longer than the configured maximum.
 */
export function computeBackoffMs(
  attempt: number,
  options: {
    baseMs?: number;
    maxMs?: number;
    random?: () => number;
    retryAfterMs?: number;
  } = {},
): number {
  const baseMs = options.baseMs ?? RETRY_BASE_MS;
  const maxMs = options.maxMs ?? RETRY_MAX_MS;
  const random = options.random ?? Math.random;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.round(exponential * (0.5 + 0.5 * clamp(random(), 0, 1)));
  const retryAfter = options.retryAfterMs != null
    ? clamp(options.retryAfterMs, 0, maxMs)
    : 0;
  return Math.min(maxMs, Math.max(jittered, retryAfter));
}

export type JobFailureDecision =
  | { action: "retry"; delayMs: number; availableAt: Date }
  | { action: "fail"; delayMs: 0; availableAt: Date };

/**
 * `attempts` is the attempt count including the one that just failed.
 */
export function decideJobFailure(input: {
  attempts: number;
  maxAttempts: number;
  retryable: boolean;
  retryAfterMs?: number;
  now?: Date;
  random?: () => number;
  baseMs?: number;
  maxMs?: number;
}): JobFailureDecision {
  const now = input.now ?? new Date();
  if (!input.retryable || input.attempts >= input.maxAttempts) {
    return { action: "fail", delayMs: 0, availableAt: now };
  }
  const delayMs = computeBackoffMs(input.attempts, {
    baseMs: input.baseMs,
    maxMs: input.maxMs,
    random: input.random,
    retryAfterMs: input.retryAfterMs,
  });
  return { action: "retry", delayMs, availableAt: new Date(now.getTime() + delayMs) };
}

export type RunProgress = {
  totalSources: number;
  activeSources: number;
  completedSources: number;
  failedSources: number;
  persistedOpportunities: number;
  failedCandidates: number;
};

export type RunOutcome = "completed" | "partial" | "failed";

/**
 * Returns null while the run still has work in flight. A run with no source
 * jobs at all cannot have succeeded, so it fails rather than reporting success.
 */
export function decideRunStatus(progress: RunProgress): RunOutcome | null {
  if (progress.activeSources > 0) return null;
  if (progress.totalSources === 0) return "failed";
  if (progress.persistedOpportunities === 0) return "failed";
  if (progress.failedSources > 0 || progress.failedCandidates > 0) return "partial";
  return "completed";
}

export function sanitizeErrorMessage(value: unknown, maxLength = 400): string {
  const message = typeof value === "string"
    ? value
    : value instanceof Error
      ? value.message
      : "Unknown error";
  const singleLine = message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return singleLine.slice(0, maxLength) || "Unknown error";
}

export function summarizeErrors(errors: string[], maxLength = 1_000): string | null {
  const unique = [...new Set(errors.map((error) => sanitizeErrorMessage(error)).filter(Boolean))];
  if (!unique.length) return null;
  const summary = unique.slice(0, 5).join(" | ");
  return summary.slice(0, maxLength);
}

export function maxActiveRunsPerUser(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.RESEARCH_MAX_ACTIVE_RUNS_PER_USER);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 3;
}

export function workerConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.RESEARCH_WORKER_CONCURRENCY);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 16) : 2;
}

export function runTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.RESEARCH_RUN_TIMEOUT_MS);
  return Number.isInteger(parsed) && parsed >= 10_000 ? parsed : 120_000;
}

export function jobTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.RESEARCH_JOB_TIMEOUT_MS);
  return Number.isInteger(parsed) && parsed >= 5_000 ? parsed : 90_000;
}

export function lockTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.RESEARCH_JOB_LOCK_TIMEOUT_MS);
  return Number.isInteger(parsed) && parsed >= 10_000 ? parsed : 120_000;
}

export function jasaSyncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.JASA_SYNC_INTERVAL_MS);
  return Number.isInteger(parsed) && parsed >= 60_000 && parsed <= 7 * 24 * 60 * 60_000
    ? parsed
    : 24 * 60 * 60_000;
}
