import assert from "node:assert/strict";
import test from "node:test";
import { getOpportunityIdsForRun } from "./research-run-results.ts";

test("uses only distinct persisted opportunity IDs associated with the requested run", () => {
  const events = [
    { runId: "run-a", kind: "persist_source", metadata: { opportunityId: "opp-1" } },
    { runId: "run-a", kind: "persist_source", metadata: { opportunityId: "opp-1" } },
    { runId: "run-a", kind: "persist_source", metadata: { opportunityId: "opp-2" } },
    { runId: "run-a", kind: "search", metadata: { opportunityId: "opp-3" } },
    { runId: "run-b", kind: "persist_source", metadata: { opportunityId: "opp-4" } },
    { runId: "run-a", kind: "persist_source", metadata: null },
  ];

  assert.deepEqual(getOpportunityIdsForRun(events, "run-a"), ["opp-1", "opp-2"]);
});
