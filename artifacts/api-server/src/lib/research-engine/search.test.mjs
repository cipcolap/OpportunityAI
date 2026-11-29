import assert from "node:assert/strict";
import test from "node:test";
import { searchSources } from "./search.ts";
import { SourceAdapterError } from "../sources/types.ts";

const input = { queries: ["climate fellowship"], limit: 5, runId: "run-source-search", userId: "user-source-search" };

function candidate(sourceKey, title) {
  return {
    title,
    url: `https://${sourceKey}.example/${encodeURIComponent(title)}`,
    snippet: "snippet",
    domain: `${sourceKey}.example`,
    sourceKey,
    rawMetadata: {},
  };
}

test("one failing source never stops the other sources", async () => {
  const receivedInputs = [];
  const adapters = [
    {
      key: "timeout-source",
      async search(receivedInput) {
        receivedInputs.push(receivedInput);
        throw new SourceAdapterError("timeout", "timed out", { retryable: true });
      },
    },
    {
      key: "working-source",
      async search(receivedInput) {
        receivedInputs.push(receivedInput);
        return [candidate("working-source", "Climate Fellowship")];
      },
    },
  ];
  const outcomes = await searchSources(adapters, input);
  assert.deepEqual(receivedInputs, [input, input]);
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0].sourceKey, "timeout-source");
  assert.equal(outcomes[0].status, "error");
  assert.equal(outcomes[0].error.code, "timeout");
  assert.equal(outcomes[0].error.retryable, true);
  assert.equal(outcomes[1].status, "ok");
  assert.equal(outcomes[1].resultCount, 1);
  assert.deepEqual(outcomes[1].candidates.map((item) => item.title), ["Climate Fellowship"]);
});

test("an unknown error becomes a retryable network error, not a rejection", async () => {
  const outcomes = await searchSources(
    [{ key: "broken", async search() { throw new Error("socket hang up"); } }],
    input,
  );
  assert.equal(outcomes[0].status, "error");
  assert.equal(outcomes[0].error.code, "network");
  assert.equal(outcomes[0].error.retryable, true);
});

test("no adapters produces an empty outcome list", async () => {
  assert.deepEqual(await searchSources([], input), []);
});

test("source outcomes keep adapter order", async () => {
  const make = (key, delay) => ({
    key,
    async search() {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return [candidate(key, `${key} result`)];
    },
  });
  const outcomes = await searchSources([make("slow", 10), make("fast", 0)], input);
  assert.deepEqual(outcomes.map((outcome) => outcome.sourceKey), ["slow", "fast"]);
});
