import assert from "node:assert/strict";
import test from "node:test";
import { TavilyAdapter, mapTavilyError } from "./tavily.ts";
import { ResearchProviderError } from "../research-source.ts";
import { SourceAdapterError } from "./types.ts";

test("Tavily errors map to retryable and non-retryable codes", () => {
  const cases = [
    [new ResearchProviderError("rate limited", 429), "rate_limited", true],
    [new ResearchProviderError("unavailable", 503), "provider_unavailable", true],
    [new ResearchProviderError("unauthorized", 401), "unauthorized", false],
    [new ResearchProviderError("forbidden", 403), "blocked", false],
    [new ResearchProviderError("bad request", 400), "validation", false],
    [new ResearchProviderError("request timed out"), "timeout", true],
    [new ResearchProviderError("Tavily returned an invalid search response."), "parse_error", false],
    [new Error("socket hang up"), "network", true],
  ];
  for (const [error, code, retryable] of cases) {
    const mapped = mapTavilyError(error);
    assert.equal(mapped.code, code, error.message);
    assert.equal(mapped.retryable, retryable, error.message);
  }
});

test("the adapter deduplicates canonical URLs and respects the limit", async () => {
  const previous = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "test-placeholder-key";
  const calls = [];
  const adapter = new TavilyAdapter({
    internalSearch: async () => [],
    search: async (query) => {
      calls.push(query);
      return {
        results: [
          { title: "Climate Fellowship", url: "https://example.org/fellowship?utm_source=one", snippet: "a", domain: "example.org" },
          { title: "Climate Fellowship", url: "https://example.org/fellowship", snippet: "a", domain: "example.org" },
          { title: "Ocean Grant", url: "https://example.org/ocean", snippet: "b", domain: "example.org" },
          { title: "Extra", url: "https://example.org/extra", snippet: "c", domain: "example.org" },
        ],
        httpStatus: 200,
        resultCount: 4,
      };
    },
  });
  try {
    const candidates = await adapter.search({ queries: ["climate"], limit: 2 });
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].title, "Climate Fellowship");
    assert.equal(candidates[0].url, "https://example.org/fellowship?utm_source=one");
    assert.deepEqual(calls, ["climate"]);
  } finally {
    if (previous === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previous;
  }
});

test("the adapter rejects a search without credentials instead of calling the network", async () => {
  const previous = process.env.TAVILY_API_KEY;
  delete process.env.TAVILY_API_KEY;
  try {
    const adapter = new TavilyAdapter({
      internalSearch: async () => [],
      search: async () => {
        throw new Error("must not be called");
      },
    });
    assert.equal(adapter.validateConfig().ok, false);
    await assert.rejects(
      () => adapter.search({ queries: ["climate"], limit: 5 }),
      (error) => error instanceof SourceAdapterError && error.code === "validation",
    );
  } finally {
    if (previous === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previous;
  }
});

test("the adapter reports configured credentials without exposing the key", () => {
  const previous = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "test-placeholder-key";
  try {
    const adapter = new TavilyAdapter();
    assert.equal(adapter.validateConfig().ok, true);
    assert.equal(JSON.stringify(adapter.getHealth()).includes("test-placeholder-key"), false);
  } finally {
    if (previous === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previous;
  }
});

const testEnv = (extra = {}) => ({
  TAVILY_API_KEY: "test-placeholder-key",
  TAVILY_CACHE_TTL_SECONDS: "0",
  ...extra,
});
const noInternalResults = async () => [];
const externalResult = (url, title = "External result") => ({
  title,
  url,
  snippet: "External snippet",
  domain: new URL(url).hostname,
});
const searchResponse = (...results) => ({ results, httpStatus: 200, resultCount: results.length });

const internalCandidate = (url, id = "jasa:jasa-test") => ({
  title: "Internal result",
  url,
  snippet: "Public catalog metadata",
  domain: new URL(url).hostname,
  sourceKey: "jasa",
  rawMetadata: { internalCatalog: true, internalOpportunityId: id },
});

test("internal catalog results fill the limit with zero Tavily calls", async () => {
  let externalCalls = 0;
  const events = [];
  const internalInputs = [];
  const internal = [
    internalCandidate("https://www.jasa.dev/opportunities?archive_id=jasa-test"),
    internalCandidate("https://www.jasa.dev/opportunities?archive_id=jasa-other", "jasa:jasa-other"),
  ];
  const adapter = new TavilyAdapter({
    env: testEnv(),
    internalSearch: async (input) => {
      internalInputs.push(input);
      return internal;
    },
    search: async () => {
      externalCalls += 1;
      throw new Error("must not be called");
    },
    map: async () => {
      externalCalls += 1;
      throw new Error("must not be called");
    },
    recordEvent: async (event) => events.push(event),
  });
  const results = await adapter.search({
    queries: ["JASA archive"], limit: 2, runId: "run-internal", userId: "user-internal",
  });
  assert.deepEqual(results.map((result) => result.title), ["Internal result", "Internal result"]);
  assert.deepEqual(internalInputs, [{
    queries: ["JASA archive"], limit: 2, runId: "run-internal", userId: "user-internal",
  }]);
  assert.equal(externalCalls, 0);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].metadata, {
    provider: "tavily",
    query: "JASA archive",
    cacheHit: false,
    internalCount: 2,
    externalCount: 0,
    estimatedCredits: 0,
    requestCount: 0,
    status: "completed",
  });
  assert.equal(JSON.stringify(events).includes(testEnv().TAVILY_API_KEY), false);
});

test("internal catalog results remain usable without Tavily credentials", async () => {
  let externalCalls = 0;
  const adapter = new TavilyAdapter({
    env: { TAVILY_CACHE_TTL_SECONDS: "0" },
    internalSearch: async () => [
      internalCandidate("https://www.jasa.dev/opportunities?archive_id=jasa-no-key"),
    ],
    search: async () => {
      externalCalls += 1;
      throw new Error("must not be called");
    },
    map: async () => {
      externalCalls += 1;
      throw new Error("must not be called");
    },
  });
  const results = await adapter.search({
    queries: ["JASA no-key lookup"], limit: 1,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].rawMetadata.internalCatalog, true);
  assert.equal(externalCalls, 0);
});

test("internal results precede external results and canonical duplicates are removed", async () => {
  const internalUrl = "https://www.jasa.dev/opportunities?archive_id=jasa-test";
  const calls = [];
  const order = [];
  const adapter = new TavilyAdapter({
    env: testEnv(),
    internalSearch: async () => {
      order.push("internal");
      return [internalCandidate(internalUrl)];
    },
    search: async (query, options) => {
      order.push("search");
      calls.push({ query, options });
      return searchResponse(
        externalResult(`${internalUrl}&utm_source=tavily`, "Duplicate internal"),
        externalResult("https://example.org/new-program", "New external"),
      );
    },
  });
  const results = await adapter.search({ queries: ["climate fellowship"], limit: 3 });
  assert.deepEqual(order, ["internal", "search"]);
  assert.deepEqual(results.map((result) => result.title), ["Internal result", "New external"]);
  assert.equal(results[0].rawMetadata.internalCatalog, true);
  assert.equal(results[1].rawMetadata.provider, "tavily");
  assert.deepEqual(results.map((result) => result.rank), [1, 2]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.maxResults, 2);
});

test("JASA discovery maps the catalog, searches JASA first, then broadens only if needed", async () => {
  const searchCalls = [];
  const mapCalls = [];
  const adapter = new TavilyAdapter({
    env: testEnv(),
    internalSearch: noInternalResults,
    map: async (url, options) => {
      mapCalls.push({ url, options });
      return searchResponse();
    },
    search: async (query, options) => {
      searchCalls.push({ query, options });
      return searchResponse(externalResult(
        `https://${searchCalls.length === 1 ? "jasa.dev" : "university.edu"}/program-${searchCalls.length}`,
      ));
    },
  });
  const results = await adapter.search({ queries: ["JASA climate fellowship"], limit: 2 });
  assert.equal(results.length, 2);
  assert.equal(mapCalls.length, 1);
  assert.equal(mapCalls[0].url, "https://www.jasa.dev/opportunities");
  assert.deepEqual(mapCalls[0].options.includeDomains, ["jasa.dev"]);
  assert.equal(mapCalls[0].options.limit, 2);
  assert.equal(searchCalls.length, 2);
  assert.deepEqual(searchCalls[0].options.includeDomains, ["jasa.dev"]);
  assert.equal(searchCalls[1].options.includeDomains, undefined);
  assert.match(searchCalls[1].query, /official application eligibility/);
});

test("external query count is capped by configuration", async () => {
  const calls = [];
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_MAX_QUERIES_PER_RUN: "2" }),
    internalSearch: noInternalResults,
    search: async (query) => {
      calls.push(query);
      return searchResponse(externalResult(`https://example.org/query-${calls.length}`));
    },
  });
  const results = await adapter.search({
    queries: ["query one", "query two", "query three", "query four", "query five"],
    limit: 5,
  });
  assert.equal(results.length, 2);
  assert.deepEqual(calls, ["query one", "query two"]);
});

test("retryable provider failures retry within the request budget", async () => {
  let calls = 0;
  const sleeps = [];
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_MAX_RETRIES: "1", TAVILY_RETRY_BASE_MS: "10", TAVILY_RETRY_MAX_MS: "10" }),
    internalSearch: noInternalResults,
    sleep: async (delayMs) => sleeps.push(delayMs),
    random: () => 0,
    search: async () => {
      calls += 1;
      if (calls === 1) throw new ResearchProviderError("Tavily request failed due to a network error.");
      return searchResponse(externalResult("https://example.org/retried"));
    },
  });
  const results = await adapter.search({ queries: ["retry test"], limit: 1 });
  assert.equal(results.length, 1);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [5]);
});

test("request and credit caps bound retries", async () => {
  for (const env of [
    testEnv({ TAVILY_MAX_REQUESTS_PER_RUN: "2", TAVILY_MAX_RETRIES: "3" }),
    testEnv({ TAVILY_MAX_REQUESTS_PER_RUN: "8", TAVILY_MAX_CREDITS_PER_RUN: "1", TAVILY_MAX_RETRIES: "3" }),
  ]) {
    let calls = 0;
    const adapter = new TavilyAdapter({
      env,
      internalSearch: noInternalResults,
      search: async () => {
        calls += 1;
        throw new ResearchProviderError("unavailable", 503);
      },
    });
    await assert.rejects(
      () => adapter.search({ queries: ["budget test"], limit: 1 }),
      (error) => error instanceof SourceAdapterError && error.code === "rate_limited" && error.retryable === false,
    );
    assert.equal(calls, env.TAVILY_MAX_CREDITS_PER_RUN === "1" ? 1 : 2);
  }
});

test("successful searches are cached and cache hits are represented without duplicate events", async () => {
  const env = testEnv({ TAVILY_CACHE_TTL_SECONDS: "60" });
  let calls = 0;
  const events = [];
  const makeAdapter = () => new TavilyAdapter({
    env,
    internalSearch: noInternalResults,
    search: async () => {
      calls += 1;
      return searchResponse(externalResult("https://example.org/cached-program"));
    },
    recordEvent: async (event) => events.push(event),
  });
  const first = await makeAdapter().search({ queries: ["unique cache history query"], limit: 1, runId: "run-cache" });
  const second = await makeAdapter().search({ queries: ["unique cache history query"], limit: 1, runId: "run-cache" });
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(calls, 1);
  assert.equal(events.length, 2);
  assert.equal(events[0].metadata.cacheHit, false);
  assert.equal(events[0].metadata.requestCount, 1);
  assert.equal(events[1].metadata.cacheHit, true);
  assert.equal(events[1].metadata.requestCount, 0);
  assert.equal(events[1].metadata.estimatedCredits, 0);
});

test("map responses are cached and can satisfy discovery without Search", async () => {
  const env = testEnv({ TAVILY_CACHE_TTL_SECONDS: "60" });
  let mapCalls = 0;
  let searchCalls = 0;
  const makeAdapter = () => new TavilyAdapter({
    env,
    internalSearch: noInternalResults,
    map: async () => {
      mapCalls += 1;
      return searchResponse(externalResult("https://jasa.dev/opportunities/map-cache", "Mapped JASA"));
    },
    search: async () => {
      searchCalls += 1;
      return searchResponse();
    },
  });
  const input = { queries: ["unique JASA map cache query"], limit: 1 };
  const first = await makeAdapter().search(input);
  const second = await makeAdapter().search(input);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(first[0].rawMetadata.retrievalMethod, "web_map");
  assert.equal(first[0].rawMetadata.provider, "tavily");
  assert.equal(mapCalls, 1);
  assert.equal(searchCalls, 0);
});

test("Tavily Extract maps to SourcePageView with supplied publication metadata", async () => {
  const publishedAt = new Date("2026-10-01T00:00:00.000Z");
  const extractOptions = [];
  const adapter = new TavilyAdapter({
    env: testEnv(),
    extract: async (_url, options) => {
      extractOptions.push(options);
      return {
        results: [{
          finalUrl: "https://example.org/extracted",
          title: "Extracted fellowship",
          domain: "example.org",
          textContent: "This extracted page contains enough readable program details for the research pipeline.",
          links: [],
          publishedAt,
          publisherName: "Example University",
        }],
        httpStatus: 200,
        resultCount: 1,
        failedResults: [],
      };
    },
  });
  assert.equal(adapter.getCapabilities().fetch, true);
  const page = await adapter.fetch("https://example.org/extracted");
  assert.equal(extractOptions.length, 1);
  assert.equal(extractOptions[0].timeoutMs, 30_000);
  assert.equal(page.title, "Extracted fellowship");
  assert.equal(page.publisherName, "Example University");
  assert.deepEqual(page.publishedAt, publishedAt);
  assert.equal(page.contentType, "text/markdown");
  assert.ok(page.retrievedAt instanceof Date);
});

test("provider failures and history never expose the configured API key", async () => {
  const secret = "never-log-this-tavily-key";
  const events = [];
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_API_KEY: secret }),
    internalSearch: noInternalResults,
    search: async () => {
      throw new Error(`socket failed while using ${secret}`);
    },
    recordEvent: async (event) => events.push(event),
  });
  await assert.rejects(
    () => adapter.search({ queries: ["secret handling"], limit: 1, runId: "run-secret" }),
    (error) => {
      assert.equal(error instanceof SourceAdapterError, true);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(events[0].metadata.status, "failed");
  assert.equal(events[0].metadata.errorCode, "network");
});

test("request budgets and search history are isolated per run", async () => {
  const calls = [];
  const events = [];
  const internalInputs = [];
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_MAX_REQUESTS_PER_RUN: "1", TAVILY_MAX_RETRIES: "0" }),
    internalSearch: async (input) => {
      internalInputs.push(input);
      return [];
    },
    search: async (query) => {
      calls.push(query);
      return searchResponse(externalResult(`https://example.org/${encodeURIComponent(query)}`));
    },
    recordEvent: async (event) => events.push(event),
  });
  for (const suffix of ["one", "two"]) {
    const runId = `run-budget-${suffix}`;
    const query = `budget query ${suffix}`;
    const results = await adapter.search({ queries: [query], limit: 1, runId, userId: `user-${suffix}` });
    assert.equal(results.length, 1);
  }
  assert.deepEqual(calls, ["budget query one", "budget query two"]);
  assert.deepEqual(internalInputs.map((input) => [input.runId, input.userId]), [
    ["run-budget-one", "user-one"],
    ["run-budget-two", "user-two"],
  ]);
  assert.deepEqual(events.map((event) => [event.metadata.query, event.metadata.requestCount, event.metadata.estimatedCredits]), [
    ["budget query one", 1, 1],
    ["budget query two", 1, 1],
  ]);

  await assert.rejects(
    () => adapter.search({ queries: ["budget query one"], limit: 1, runId: "run-budget-one", userId: "user-one" }),
    (error) => error instanceof SourceAdapterError && error.code === "rate_limited" && error.retryable === false,
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(events[2].metadata, {
    provider: "tavily",
    query: "budget query one",
    cacheHit: false,
    internalCount: 0,
    externalCount: 0,
    estimatedCredits: 0,
    requestCount: 0,
    status: "failed",
    errorCode: "rate_limited",
  });
});

test("Search and Extract share the active run request budget", async () => {
  let searchCalls = 0;
  let extractCalls = 0;
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_MAX_REQUESTS_PER_RUN: "1", TAVILY_MAX_RETRIES: "0" }),
    internalSearch: noInternalResults,
    search: async () => {
      searchCalls += 1;
      return searchResponse(externalResult("https://example.org/shared-budget"));
    },
    extract: async () => {
      extractCalls += 1;
      throw new Error("Extract must not run after the run budget is exhausted.");
    },
  });
  assert.equal((await adapter.search({ queries: ["shared budget"], limit: 1, runId: "run-shared-budget" })).length, 1);
  await assert.rejects(
    () => adapter.fetch("https://example.org/shared-budget"),
    (error) => error instanceof SourceAdapterError && error.code === "rate_limited" && error.retryable === false,
  );
  assert.equal(searchCalls, 1);
  assert.equal(extractCalls, 0);
});

test("bounded Map and Search failures preserve sufficient internal results", async () => {
  const order = [];
  const events = [];
  const internal = internalCandidate("https://www.jasa.dev/opportunities?archive_id=partial-failure");
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_MAX_RETRIES: "0" }),
    internalSearch: async () => {
      order.push("internal");
      return [internal];
    },
    map: async () => {
      order.push("map");
      throw new ResearchProviderError("unavailable", 503);
    },
    search: async () => {
      order.push("search");
      throw new ResearchProviderError("unavailable", 503);
    },
    recordEvent: async (event) => events.push(event),
  });
  const results = await adapter.search({
    queries: ["JASA partial provider failure"], limit: 2, runId: "run-partial-failure",
  });
  assert.deepEqual(order, ["internal", "map", "search", "search"]);
  assert.deepEqual(results.map((result) => result.title), ["Internal result"]);
  assert.deepEqual(events[0].metadata, {
    provider: "tavily",
    query: "JASA partial provider failure",
    cacheHit: false,
    internalCount: 1,
    externalCount: 0,
    estimatedCredits: 3,
    requestCount: 3,
    status: "completed",
  });
});

test("response caches are isolated by provider credential", async () => {
  const calls = [];
  const query = "unique credential cache isolation query";
  for (const apiKey of ["test-cache-key-one", "test-cache-key-two"]) {
    const adapter = new TavilyAdapter({
      env: testEnv({ TAVILY_API_KEY: apiKey, TAVILY_CACHE_TTL_SECONDS: "60" }),
      internalSearch: noInternalResults,
      search: async (receivedQuery, options) => {
        calls.push({ receivedQuery, apiKey: options.apiKey });
        return searchResponse(externalResult("https://example.org/credential-cache"));
      },
    });
    assert.equal((await adapter.search({ queries: [query], limit: 1 })).length, 1);
  }
  assert.deepEqual(calls, [
    { receivedQuery: query, apiKey: "test-cache-key-one" },
    { receivedQuery: query, apiKey: "test-cache-key-two" },
  ]);
});

test("history write failures do not discard usable search results", async () => {
  const secret = "never-log-this-history-key";
  const adapter = new TavilyAdapter({
    env: testEnv({ TAVILY_API_KEY: secret }),
    internalSearch: noInternalResults,
    search: async () => searchResponse(externalResult("https://example.org/history-failure")),
    recordEvent: async () => { throw new Error(`history failed using ${secret}`); },
  });
  const results = await adapter.search({ queries: ["history failure"], limit: 1, runId: "run-history-failure" });
  assert.equal(results.length, 1);
  assert.equal(JSON.stringify(results).includes(secret), false);
});
