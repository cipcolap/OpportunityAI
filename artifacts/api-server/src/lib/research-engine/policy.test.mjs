import assert from "node:assert/strict";
import test from "node:test";
import {
  computeBackoffMs,
  decideJobFailure,
  decideRunStatus,
  isRetryableErrorCode,
  sanitizeErrorMessage,
  summarizeErrors,
} from "./policy.ts";

test("only transient provider failures are retryable", () => {
  for (const code of ["timeout", "network", "rate_limited", "provider_unavailable"]) {
    assert.equal(isRetryableErrorCode(code), true, `${code} should be retryable`);
  }
  for (const code of [
    "blocked",
    "unauthorized",
    "invalid_url",
    "ssrf_blocked",
    "unsupported",
    "parse_error",
    "terms_restricted",
    "validation",
  ]) {
    assert.equal(isRetryableErrorCode(code), false, `${code} must not be retried`);
  }
});

test("backoff grows exponentially, is jittered, and stays under the cap", () => {
  assert.equal(computeBackoffMs(1, { random: () => 1 }), 1_000);
  assert.equal(computeBackoffMs(2, { random: () => 1 }), 2_000);
  assert.equal(computeBackoffMs(3, { random: () => 1 }), 4_000);
  assert.equal(computeBackoffMs(5, { random: () => 1 }), 16_000);
  assert.equal(computeBackoffMs(10, { random: () => 1 }), 30_000);
  assert.equal(computeBackoffMs(2, { random: () => 0 }), 1_000);
  assert.equal(computeBackoffMs(3, { random: () => 0 }), 2_000);
  assert.equal(computeBackoffMs(99, { random: () => 1, maxMs: 10_000 }), 10_000);
});

test("Retry-After raises the delay but never above the maximum", () => {
  assert.equal(computeBackoffMs(1, { random: () => 0, retryAfterMs: 5_000 }), 5_000);
  assert.equal(computeBackoffMs(1, { random: () => 0, retryAfterMs: 500_000 }), 30_000);
});

test("decideJobFailure retries retryable errors until the attempt cap", () => {
  const now = new Date("2026-10-30T00:00:00.000Z");
  const first = decideJobFailure({
    attempts: 1,
    maxAttempts: 3,
    retryable: true,
    now,
    random: () => 1,
    baseMs: 1_000,
  });
  assert.equal(first.action, "retry");
  assert.equal(first.delayMs, 1_000);
  assert.equal(first.availableAt.toISOString(), "2026-10-30T00:00:01.000Z");

  const mid = decideJobFailure({ attempts: 2, maxAttempts: 3, retryable: true, now, random: () => 1 });
  assert.equal(mid.action, "retry");
  assert.equal(mid.delayMs, 2_000);

  const exhausted = decideJobFailure({ attempts: 3, maxAttempts: 3, retryable: true, now });
  assert.equal(exhausted.action, "fail");
  assert.equal(exhausted.delayMs, 0);
});

test("non-retryable errors fail immediately regardless of attempts left", () => {
  const decision = decideJobFailure({ attempts: 1, maxAttempts: 3, retryable: false });
  assert.equal(decision.action, "fail");
  assert.equal(decision.delayMs, 0);
});

test("a run is finalized only when no source work is in flight", () => {
  const base = {
    totalSources: 2,
    activeSources: 0,
    completedSources: 2,
    failedSources: 0,
    persistedOpportunities: 1,
    failedCandidates: 0,
  };
  assert.equal(decideRunStatus({ ...base, activeSources: 1 }), null);
  assert.equal(decideRunStatus({ ...base, totalSources: 0 }), "failed");
  assert.equal(decideRunStatus({ ...base, persistedOpportunities: 0 }), "failed");
  assert.equal(decideRunStatus({ ...base, failedSources: 1 }), "partial");
  assert.equal(decideRunStatus({ ...base, failedCandidates: 1 }), "partial");
  assert.equal(decideRunStatus(base), "completed");
});

test("error messages are sanitized without leaking control characters", () => {
  assert.equal(sanitizeErrorMessage("  bad\u0000\n\tmessage  "), "bad message");
  assert.equal(sanitizeErrorMessage("x".repeat(50), 10), "x".repeat(10));
  assert.equal(sanitizeErrorMessage(new Error("boom")), "boom");
  assert.equal(sanitizeErrorMessage(""), "Unknown error");
  assert.equal(summarizeErrors(["a", "a", "b"]), "a | b");
  assert.equal(summarizeErrors([]), null);
});
