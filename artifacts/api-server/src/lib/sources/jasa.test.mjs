import assert from "node:assert/strict";
import test from "node:test";
import {
  JASA_SOURCE,
  JasaAdapter,
  jasaIngestionApproved,
  normalizeJasaFixtures,
} from "./jasa.ts";
import { SourceAdapterError } from "./types.ts";
import { createIngestionAdapters, createSearchAdapters, isIngestionAllowed, sourceContentTermsStatus } from "./registry.ts";

const fixtures = [
  {
    externalId: "synthetic-1",
    title: "Synthetic Climate Fellowship 2027",
    url: "https://catalog.example/fellowship-2027?utm_source=fixture",
    summary: "Synthetic fixture used only in tests.",
    category: "fellowship",
  },
  {
    externalId: "synthetic-2",
    title: "Synthetic Ocean Grant",
    url: "https://catalog.example/ocean-grant",
    summary: "Another synthetic fixture.",
  },
];

test("JASA fixtures normalize only clearly valid listings", () => {
  const candidates = normalizeJasaFixtures([
    ...fixtures,
    { title: "", url: "https://catalog.example/empty" },
    { title: "Bad scheme", url: "javascript:alert(1)" },
    { title: "Missing URL" },
    null,
  ]);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].title, "Synthetic Climate Fellowship 2027");
  assert.equal(candidates[0].domain, "catalog.example");
  assert.equal(candidates[0].sourceKey, "jasa");
  assert.equal(candidates[0].rawMetadata.fixture, true);
  assert.equal(candidates[0].rawMetadata.catalog, "jasa");
  assert.equal(candidates[0].rawMetadata.externalId, "synthetic-1");
});

test("JASA fixtures must be an array", () => {
  assert.throws(
    () => normalizeJasaFixtures({ items: fixtures }),
    (error) => error instanceof SourceAdapterError && error.code === "parse_error",
  );
});

test("JASA requires explicit scoped ingestion approval", async () => {
  const adapter = new JasaAdapter({ env: {} });
  assert.equal(adapter.definition.enabled, true);
  assert.equal(adapter.definition.termsStatus, "allowed");
  assert.equal(adapter.validateConfig().ok, false);
  assert.equal(adapter.getHealth().status, "blocked");
  await assert.rejects(
    () => adapter.search({ queries: ["anything"], limit: 5 }),
    (error) => error instanceof SourceAdapterError && error.code === "terms_restricted" && error.retryable === false,
  );
});

test("JASA approval enables only the authorized catalog scope", () => {
  assert.equal(jasaIngestionApproved({ JASA_INGESTION_APPROVED: "true" }), true);
  assert.equal(jasaIngestionApproved({ JASA_INGESTION_APPROVED: "yes" }), false);
  assert.equal(isIngestionAllowed(JASA_SOURCE, { JASA_INGESTION_APPROVED: "true" }), true);
  assert.equal(isIngestionAllowed(JASA_SOURCE, {}), false);
  assert.equal(JASA_SOURCE.termsStatus, "allowed");
  assert.equal(sourceContentTermsStatus(JASA_SOURCE), "allowed");
});

test("authorized JASA discovery returns only internal public catalog candidates", async () => {
  const candidate = {
    title: "Archive fellowship",
    url: "https://www.jasa.dev/opportunities?archive_id=test-1",
    snippet: "",
    domain: "www.jasa.dev",
    sourceKey: "jasa",
    rawMetadata: { internalCatalog: true, internalOpportunityId: "jasa:test-1", internalSourceId: "jasa:source:test-1" },
  };
  const adapter = new JasaAdapter({
    env: { JASA_INGESTION_APPROVED: "true" },
    internalSearch: async () => [candidate, { ...candidate, sourceKey: "internal_catalog" }],
  });
  assert.deepEqual(await adapter.search({ queries: ["fellowship"], limit: 5 }), [candidate]);
  assert.deepEqual(await adapter.discover(), [candidate]);
});

test("authorized JASA discovery works without Tavily credentials or network access", async () => {
  const previousFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("JASA catalog discovery must not use the network.");
  };
  try {
    const env = { JASA_INGESTION_APPROVED: "true" };
    const candidate = {
      title: "Offline archive fellowship",
      url: "https://www.jasa.dev/opportunities?archive_id=offline-1",
      snippet: "",
      domain: "www.jasa.dev",
      sourceKey: "jasa",
      rawMetadata: { internalCatalog: true, internalOpportunityId: "jasa:offline-1", internalSourceId: "jasa:source:offline-1" },
    };
    const inputs = [];
    const adapter = new JasaAdapter({
      env,
      internalSearch: async (input) => {
        inputs.push(input);
        return [candidate];
      },
    });
    assert.deepEqual(await adapter.search({ queries: ["fellowship"], limit: 5, runId: "run-offline", userId: "user-offline" }), [candidate]);
    assert.deepEqual(await adapter.discover(), [candidate]);
    assert.deepEqual(inputs, [
      { queries: ["fellowship"], limit: 5, runId: "run-offline", userId: "user-offline" },
      { queries: ["https://www.jasa.dev/opportunities"], limit: 20 },
    ]);
    assert.deepEqual(createSearchAdapters({ env, definitions: [JASA_SOURCE] }).map((item) => item.key), ["jasa"]);
    assert.deepEqual(createIngestionAdapters({ env, definitions: [JASA_SOURCE] }).map((item) => item.key), ["jasa"]);
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("JASA page collection rejects unrelated domains before using the network", async () => {
  let fetched = false;
  const adapter = new JasaAdapter({
    env: { JASA_INGESTION_APPROVED: "true" },
    pageAdapter: { fetch: async () => { fetched = true; throw new Error("unexpected fetch"); } },
  });
  await assert.rejects(
    () => adapter.fetch("https://example.org/program"),
    (error) => error instanceof SourceAdapterError && error.code === "blocked",
  );
  assert.equal(fetched, false);
});

test("the default search adapter list includes only enabled, allowed sources", () => {
  const adapters = createSearchAdapters({ env: {} });
  assert.deepEqual(adapters.map((adapter) => adapter.key), ["tavily", "ted", "ec"]);
  assert.equal(isIngestionAllowed(JASA_SOURCE, {}), false);
});

test("ingestion includes authorized JASA but still excludes restricted SSP", () => {
  const adapters = createIngestionAdapters({ env: { JASA_INGESTION_APPROVED: "true" } });
  assert.deepEqual(adapters.map((adapter) => adapter.key), ["tavily", "jasa", "official_web", "ted", "ec", "nsf"]);
  assert.equal(adapters.some((adapter) => adapter.key === "jasa"), true);
  assert.equal(adapters.some((adapter) => adapter.key === "ssp"), false);
});
