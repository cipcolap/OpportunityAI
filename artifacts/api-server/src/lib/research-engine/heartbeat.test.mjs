import assert from "node:assert/strict";
import test from "node:test";
import { startLeaseHeartbeat, throwIfLeaseLost } from "./heartbeat.ts";
import { JobLeaseLostError } from "./errors.ts";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a heartbeat renews the lease on every interval until stopped", async () => {
  let renewals = 0;
  let lost = 0;
  const stop = startLeaseHeartbeat({
    intervalMs: 5,
    renew: async () => {
      renewals += 1;
      return true;
    },
    onLost: () => {
      lost += 1;
    },
  });
  await wait(40);
  stop();
  const settled = renewals;
  await wait(30);
  assert.ok(settled >= 2, `expected at least two renewals, received ${settled}`);
  assert.equal(lost, 0);
  assert.equal(renewals, settled, "stopping must prevent further renewals");
});

test("a renewal that returns false reports the lease as lost exactly once", async () => {
  let lost = 0;
  let renewals = 0;
  const reasons = [];
  const stop = startLeaseHeartbeat({
    intervalMs: 5,
    renew: async () => {
      renewals += 1;
      return false;
    },
    onLost: (reason) => {
      lost += 1;
      reasons.push(reason);
    },
  });
  await wait(40);
  stop();
  assert.equal(lost, 1);
  assert.equal(renewals, 1, "a lost lease must stop the heartbeat loop");
  assert.match(reasons[0], /no longer owned/i);
});

test("a failed heartbeat reports the error and stops work", async () => {
  const errors = [];
  let lost = 0;
  const failure = new Error("database unavailable");
  const stop = startLeaseHeartbeat({
    intervalMs: 5,
    renew: async () => {
      throw failure;
    },
    onError: (error) => errors.push(error),
    onLost: () => {
      lost += 1;
    },
  });
  await wait(40);
  stop();
  assert.equal(lost, 1);
  assert.deepEqual(errors, [failure]);
});

test("throwIfLeaseLost surfaces the abort reason and ignores healthy signals", () => {
  const controller = new AbortController();
  assert.doesNotThrow(() => throwIfLeaseLost(controller.signal));
  assert.doesNotThrow(() => throwIfLeaseLost(undefined));

  const reason = new JobLeaseLostError("lease expired");
  controller.abort(reason);
  assert.throws(() => throwIfLeaseLost(controller.signal), (error) => error === reason);
});
