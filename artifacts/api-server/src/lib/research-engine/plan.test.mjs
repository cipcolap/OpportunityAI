import assert from "node:assert/strict";
import test from "node:test";
import { buildDeterministicQuery, planQueries } from "./plan.ts";

const profile = {
  age: 21,
  country: "Kazakhstan",
  educationLevel: "undergraduate",
  fields: ["public health"],
  languages: ["English"],
  goals: ["research experience"],
  preferredTypes: ["fellowship"],
};

function withProvider(t, payload, options = {}) {
  const previousKey = process.env.OPENAI_API_KEY;
  const previousModel = process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = "test-only-not-a-real-key";
  if (options.model) process.env.OPENAI_MODEL = options.model;
  else delete process.env.OPENAI_MODEL;
  let request;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    if (options.error) throw options.error;
    return new Response(JSON.stringify(payload), {
      status: options.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  });
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = previousModel;
  });
  return () => request;
}

test("deterministic planning stays bounded and uses only supplied discovery context", () => {
  assert.equal(buildDeterministicQuery({
    goal: "  funded summer research  ",
    types: ["fellowship", ""],
    countries: ["Kazakhstan"],
  }, "Kazakhstan"), "funded summer research fellowship Kazakhstan Kazakhstan");
  assert.equal(buildDeterministicQuery({ goal: "x".repeat(500) }).length, 400);
});

test("missing OpenAI configuration falls back without making a request", async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  let called = false;
  t.mock.method(globalThis, "fetch", async () => {
    called = true;
    return new Response("{}");
  });
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });

  const result = await planQueries({ goal: "climate research", types: ["fellowship"] }, profile);
  assert.equal(result.source, "deterministic");
  assert.equal(result.note, "AI provider is not configured.");
  assert.deepEqual(result.queries, ["climate research fellowship Kazakhstan"]);
  assert.equal(called, false);
});

test("a valid provider plan is bounded and carries the configured model and profile", async (t) => {
  const request = withProvider(t, {
    choices: [{ message: { content: JSON.stringify({
      queries: ["  public health fellowship Kazakhstan  ", "summer public health research", "x".repeat(400), "", 42],
    }) } }],
  }, { model: "test-planning-model" });

  const result = await planQueries({
    goal: "summer public health research",
    types: ["fellowship"],
    countries: ["Kazakhstan"],
  }, profile);
  assert.equal(result.source, "llm");
  assert.equal(result.note, null);
  assert.deepEqual(result.queries, [
    "public health fellowship Kazakhstan",
    "summer public health research",
    "x".repeat(300),
  ]);
  const sent = request();
  assert.equal(sent.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(sent.init.redirect, "error");
  assert.equal(sent.init.headers.authorization, "Bearer test-only-not-a-real-key");
  assert.equal(sent.body.model, "test-planning-model");
  assert.equal(sent.body.response_format.type, "json_object");
  const input = JSON.parse(sent.body.messages[1].content);
  assert.deepEqual(input.requestedTypes, ["fellowship"]);
  assert.deepEqual(input.requestedCountries, ["Kazakhstan"]);
  assert.equal(input.profile.country, "Kazakhstan");
  assert.deepEqual(input.profile.fields, ["public health"]);
});

test("malformed, empty, refused, and failed provider plans fall back safely", async (t) => {
  const cases = [
    { payload: { choices: [{ message: { content: "not json" } }] } },
    { payload: { choices: [{ message: { content: JSON.stringify({ queries: [] }) } }] } },
    { payload: { choices: [{ message: { content: JSON.stringify({ queries: [null, 3] }) } }] } },
    { payload: { choices: [] } },
    { payload: { choices: [{ message: { content: "secret response body" } }] }, status: 401 },
    { error: new DOMException("aborted", "AbortError") },
  ];
  for (const entry of cases) {
    await t.test(entry.status ? `HTTP ${entry.status}` : entry.error ? "aborted request" : "invalid plan", async (child) => {
      withProvider(child, entry.payload ?? {}, entry);
      const result = await planQueries({ goal: "climate fellowship" }, null);
      assert.equal(result.source, "deterministic");
      assert.deepEqual(result.queries, ["climate fellowship"]);
      assert.equal(typeof result.note, "string");
      assert.equal(result.note.includes("secret response body"), false);
      assert.equal(result.note.includes("test-only-not-a-real-key"), false);
    });
  }
});
