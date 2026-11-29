import assert from "node:assert/strict";
import test from "node:test";
import {
  MODEL_CLAIM_EXTRACTOR_VERSION,
  extractModelAssistedClaims,
} from "./model-claims.ts";

const observedAt = new Date("2026-11-24T00:00:00Z");
const documentText = "Applications close on 31 October 2027. Applicants must be U.S. citizens.";

function response(claims, refusal = null) {
  return new Response(JSON.stringify({
    output: [{
      type: "message",
      content: [{ type: "output_text", text: JSON.stringify({ refusal, claims }) }],
    }],
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function deadline(overrides = {}) {
  return {
    factKey: "deadline",
    originalValue: "31 October 2027",
    normalizedValue: "2027-10-31",
    quote: "Applications close on 31 October 2027.",
    claimStatus: "stated",
    normalizationRule: "iso-date-v1",
    currency: null,
    unit: null,
    ...overrides,
  };
}

test("missing OpenAI configuration skips only model extraction", async () => {
  let called = false;
  const result = await extractModelAssistedClaims(
    { documentText, observedAt, currentCycle: true },
    { apiKey: "", fetchImpl: async () => { called = true; return response([]); } },
  );
  assert.equal(called, false);
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "OPENAI_API_KEY is not configured.");
  assert.deepEqual(result.results, []);
});

test("the provider receives strict structured output and explicit evidence claims", async () => {
  let request;
  const result = await extractModelAssistedClaims(
    { documentText, observedAt, currentCycle: true },
    {
      apiKey: "test-only-not-a-real-key",
      model: "test-model",
      fetchImpl: async (url, options) => {
        request = { url, options, body: JSON.parse(options.body) };
        return response([
          deadline(),
          {
            factKey: "requirements.citizenship",
            originalValue: "U.S. citizens",
            normalizedValue: "U.S. citizens",
            quote: "Applicants must be U.S. citizens.",
            claimStatus: "stated",
            normalizationRule: "collapse-whitespace-v1",
            currency: null,
            unit: null,
          },
        ]);
      },
    },
  );

  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.options.headers.authorization, "Bearer test-only-not-a-real-key");
  assert.equal(request.body.model, "test-model");
  assert.equal(request.body.text.format.type, "json_schema");
  assert.equal(request.body.text.format.strict, true);
  assert.equal(request.body.text.format.schema.additionalProperties, false);
  assert.deepEqual(request.body.text.format.schema.required, ["refusal", "claims"]);
  assert.equal(request.body.text.format.schema.properties.claims.items.additionalProperties, false);
  assert.equal(result.status, "completed");
  assert.equal(result.results.length, 2);
  for (const validation of result.results) {
    assert.equal(validation.status, "accepted", validation.reason ?? "");
    assert.equal(validation.claim.extractionMethod, "model_assisted");
    assert.equal(validation.claim.extractorVersion, MODEL_CLAIM_EXTRACTOR_VERSION);
    assert.equal(validation.claim.extractionModel, "test-model");
    assert.equal(
      documentText.slice(validation.claim.locator.charStart, validation.claim.locator.charEnd),
      validation.claim.quote,
    );
  }
});

test("a paraphrase, unsupported key, or invented normalization is rejected", async () => {
  const cases = [
    [deadline({ quote: "Applications close at the end of October 2027." }), "quote_not_verbatim"],
    [deadline({ factKey: "funding.amount", normalizedValue: "5000.00" }), "unsupported_fact_key"],
    [deadline({ normalizedValue: "2028-10-31" }), "normalization_untraceable"],
  ];
  for (const [claim, reason] of cases) {
    const result = await extractModelAssistedClaims(
      { documentText, observedAt, currentCycle: true },
      { apiKey: "test-only-not-a-real-key", fetchImpl: async () => response([claim]) },
    );
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].status, "rejected");
    assert.equal(result.results[0].reason, reason);
  }
});

test("ambiguous and out-of-cycle model facts never carry a normalized value", async () => {
  const ambiguous = await extractModelAssistedClaims(
    { documentText, observedAt, currentCycle: true },
    {
      apiKey: "test-only-not-a-real-key",
      fetchImpl: async () => response([deadline({ claimStatus: "ambiguous", normalizedValue: null })]),
    },
  );
  assert.equal(ambiguous.results[0].status, "accepted");
  assert.equal(ambiguous.results[0].claim.claimStatus, "ambiguous");
  assert.equal(ambiguous.results[0].claim.normalizedValue, null);

  const outOfCycle = await extractModelAssistedClaims(
    { documentText, observedAt, currentCycle: "unknown" },
    { apiKey: "test-only-not-a-real-key", fetchImpl: async () => response([deadline()]) },
  );
  assert.equal(outOfCycle.results[0].status, "ambiguous");
  assert.equal(outOfCycle.results[0].reason, "out_of_cycle");
  assert.equal(outOfCycle.results[0].claim.normalizedValue, null);
});

test("provider refusals and failures are isolated without exposing response bodies", async () => {
  const refused = await extractModelAssistedClaims(
    { documentText, observedAt, currentCycle: true },
    {
      apiKey: "test-only-not-a-real-key",
      fetchImpl: async () => new Response(JSON.stringify({
        output: [{ type: "message", content: [{ type: "refusal", refusal: "No" }] }],
      }), { status: 200 }),
    },
  );
  assert.equal(refused.status, "failed");
  assert.deepEqual(refused.results, []);

  const failed = await extractModelAssistedClaims(
    { documentText, observedAt, currentCycle: true },
    {
      apiKey: "test-only-not-a-real-key",
      fetchImpl: async () => new Response("test-only-not-a-real-key leaked", { status: 401 }),
    },
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "OpenAI returned HTTP 401.");
  assert.equal(failed.reason.includes("test-only-not-a-real-key"), false);
  assert.deepEqual(failed.results, []);
});
