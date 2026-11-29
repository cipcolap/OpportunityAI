import assert from "node:assert/strict";
import test from "node:test";
import {
  cancellationError,
  cancelControls,
  eventsView,
  localizedResearchEvent,
  providerMessageKey,
  researchEventParams,
  runPanelView,
} from "./research-state.ts";

test("the run panel distinguishes idle, loading, error, and ready states", () => {
  assert.equal(runPanelView({ runId: "", hasRun: false, isLoading: false, isError: false }), "idle");
  assert.equal(runPanelView({ runId: "r1", hasRun: false, isLoading: true, isError: false }), "loading");
  assert.equal(runPanelView({ runId: "r1", hasRun: false, isLoading: false, isError: true }), "error");
  assert.equal(runPanelView({ runId: "r1", hasRun: true, isLoading: false, isError: true }), "ready");
});

test("the events panel shows loading, error, empty, and partial results", () => {
  assert.equal(eventsView({ hasRun: false, eventCount: 0, isLoading: false, isError: false }), "hidden");
  assert.equal(eventsView({ hasRun: true, eventCount: 0, isLoading: true, isError: false }), "loading");
  assert.equal(eventsView({ hasRun: true, eventCount: 0, isLoading: false, isError: true }), "error");
  assert.equal(eventsView({ hasRun: true, eventCount: 0, isLoading: false, isError: false }), "empty");
  assert.equal(eventsView({ hasRun: true, eventCount: 3, isLoading: true, isError: true }), "ready");
});

test("cancellation is disabled while pending and hidden for inactive runs", () => {
  assert.deepEqual(cancelControls({ isActive: true, isPending: false }), {
    visible: true,
    disabled: false,
    labelKey: "research.cancel",
    canRequest: true,
  });
  assert.deepEqual(cancelControls({ isActive: true, isPending: true }), {
    visible: true,
    disabled: true,
    labelKey: "research.cancelling",
    canRequest: false,
  });
  assert.equal(cancelControls({ isActive: false, isPending: false }).visible, false);
});

test("cancellation failures produce feedback only for the attempted run", () => {
  assert.equal(cancellationError(false, "r1", "r1"), null);
  assert.equal(cancellationError(true, "r1", "r1"), "research.cancelError");
  assert.equal(cancellationError(true, "r1", "r2"), null);
  assert.equal(cancellationError(true, undefined, "r1"), null);
});

test("research events use localized templates with structured details", () => {
  assert.equal(localizedResearchEvent(
    { kind: "source_started", message: "Started Tavily.", metadata: { sourceName: "Tavily" } },
    (key, params) => `${key}:${params.sourceName}`,
  ), "research.event.sourceStarted:Tavily");
  assert.equal(localizedResearchEvent(
    { kind: "unknown", message: "Original source message" },
    () => "unused",
  ), "Original source message");
  assert.deepEqual(researchEventParams({
    kind: "retry_scheduled",
    message: "",
    metadata: { sourceKey: "ted", delayMs: 2500, attempt: 2, message: "Temporary failure" },
  }), { sourceKey: "ted", message: "Temporary failure", attempt: 2, delayMs: 2500, delaySeconds: 3 });
});

test("provider messages map terminal states to localized copy", () => {
  assert.equal(providerMessageKey("completed", "Research finished."), "research.provider.completed");
  assert.equal(providerMessageKey("partial", "Research finished partially."), "research.provider.partial");
  assert.equal(providerMessageKey("failed", "No enabled search sources were available for this research run."), "research.provider.noSources");
  assert.equal(providerMessageKey("failed", "Unexpected provider detail"), "research.provider.failed");
  assert.equal(providerMessageKey("cancelled", null), "research.provider.cancelled");
  assert.equal(providerMessageKey("running", "Still working"), null);
});
