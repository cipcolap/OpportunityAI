import assert from "node:assert/strict";
import test from "node:test";
import {
  ResearchProviderError,
  SourcePageError,
  extractTavily,
  mapTavily,
  mapTavilyExtractResults,
  searchTavily,
} from "../research-source.ts";

const apiKey = "test-only-not-a-real-key";
const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status,
  headers: { "content-type": "application/json" },
});

test("Tavily Search forwards bounded JASA domains and respects the requested result limit", async () => {
  let request;
  const response = await searchTavily("JASA climate fellowship", {
    apiKey,
    maxResults: 2,
    includeDomains: ["JASA.DEV", ".jasa.dev", "https://ignored.example"],
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({
        results: [
          { title: "One", url: "https://jasa.dev/one", content: "first" },
          { title: "Two", url: "https://jasa.dev/two", content: "second" },
          { title: "Three", url: "https://jasa.dev/three", content: "third" },
        ],
      });
    },
  });
  assert.equal(request.url, "https://api.tavily.com/search");
  assert.deepEqual(JSON.parse(request.options.body), {
    query: "JASA climate fellowship",
    max_results: 2,
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
    include_domains: ["jasa.dev"],
  });
  assert.equal(response.results.length, 2);
  assert.equal(response.resultCount, 3);
  assert.equal(request.options.headers.authorization, `Bearer ${apiKey}`);
});

test("Tavily Map bounds depth, breadth, domains, and returned results", async () => {
  let body;
  const results = Array.from({ length: 25 }, (_, index) => ({
    url: `https://jasa.dev/opportunities/${index}`,
    title: `Opportunity ${index}`,
  }));
  results.push({ url: "http://127.0.0.1/private", title: "Unsafe" });
  results.push({ url: "https://jasa.dev/opportunities/0?utm_source=duplicate", title: "Duplicate" });
  const response = await mapTavily("https://www.jasa.dev/opportunities", {
    apiKey,
    instructions: "x".repeat(700),
    includeDomains: ["jasa.dev"],
    limit: 999,
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.tavily.com/map");
      body = JSON.parse(options.body);
      return jsonResponse({ results });
    },
  });
  assert.equal(body.max_depth, 1);
  assert.equal(body.max_breadth, 20);
  assert.equal(body.limit, 20);
  assert.equal(body.allow_external, false);
  assert.equal(body.include_images, false);
  assert.deepEqual(body.select_domains, ["jasa.dev"]);
  assert.equal(body.instructions.length, 500);
  assert.equal(response.results.length, 20);
  assert.equal(response.resultCount, 27);
  assert.equal(response.results.some((result) => result.domain === "127.0.0.1"), false);
});

test("Tavily Map sends HTTP, parse, timeout, and network failures through provider errors", async () => {
  await assert.rejects(
    mapTavily("https://jasa.dev/opportunities", {
      apiKey,
      fetchImpl: async () => new Response(`Bearer ${apiKey}`, { status: 503 }),
    }),
    (error) => error instanceof ResearchProviderError && error.status === 503 && !error.message.includes(apiKey),
  );
  await assert.rejects(
    mapTavily("https://jasa.dev/opportunities", {
      apiKey,
      fetchImpl: async () => jsonResponse({ nope: true }),
    }),
    (error) => error instanceof ResearchProviderError && /invalid map response/.test(error.message),
  );
  await assert.rejects(
    mapTavily("https://jasa.dev/opportunities", {
      apiKey,
      timeoutMs: 5,
      fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    }),
    (error) => error instanceof ResearchProviderError && /timed out/.test(error.message),
  );
  await assert.rejects(
    mapTavily("https://jasa.dev/opportunities", {
      apiKey,
      fetchImpl: async () => { throw new Error(`socket ${apiKey}`); },
    }),
    (error) => error instanceof ResearchProviderError && /network error/.test(error.message) && !error.message.includes(apiKey),
  );
});

test("Tavily Extract caps URLs and maps content, links, publication date, and publisher", async () => {
  const urls = Array.from({ length: 7 }, (_, index) => `https://example.org/program-${index}`);
  let body;
  const response = await extractTavily(urls, {
    apiKey,
    resolveAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.tavily.com/extract");
      body = JSON.parse(options.body);
      return jsonResponse({
        results: [
          {
            url: urls[0],
            title: "Program zero",
            raw_content: "A sufficiently detailed program description. [Apply](https://example.org/apply)",
            published_date: "2026-09-01T12:00:00Z",
            publisher: "Example University",
          },
          { url: "https://example.org/not-requested", raw_content: "Must not be returned." },
          { url: urls[1], markdown: "Second program content from Tavily Extract.", site_name: "Second University" },
        ],
        failed_results: [{ url: urls[2], error: `provider detail ${apiKey}` }],
      });
    },
  });
  assert.equal(body.urls.length, 5);
  assert.equal(body.format, "markdown");
  assert.equal(body.extract_depth, "basic");
  assert.equal(body.include_images, false);
  assert.equal(response.results.length, 2);
  assert.equal(response.results[0].title, "Program zero");
  assert.deepEqual(response.results[0].publishedAt, new Date("2026-09-01T12:00:00Z"));
  assert.equal(response.results[0].publisherName, "Example University");
  assert.equal(response.results[0].links[0].url, "https://example.org/apply");
  assert.equal(response.results[1].publisherName, "Second University");
  assert.deepEqual(response.failedResults, [{ url: urls[2], error: "Extraction failed." }]);
  assert.equal(JSON.stringify(response).includes(apiKey), false);
});

test("Extract mapping ignores invalid dates, unsafe URLs, and unrequested pages", () => {
  const pages = mapTavilyExtractResults({
    results: [
      { url: "https://example.org/ok", raw_content: "Readable content", published_date: "not-a-date" },
      { url: "http://127.0.0.1/private", raw_content: "Private content" },
      { url: "https://example.org/other", raw_content: "Other content" },
    ],
  }, ["https://example.org/ok"]);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].publishedAt, null);
  assert.equal(pages[0].publisherName, null);
});

test("Extract rejects missing credentials and unsafe URLs before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse({ results: [] });
  };
  await assert.rejects(
    extractTavily("https://example.org/program", { apiKey: "", fetchImpl }),
    (error) => error instanceof ResearchProviderError && /not configured/.test(error.message),
  );
  await assert.rejects(
    extractTavily("http://127.0.0.1/private", { apiKey, fetchImpl }),
    (error) => error instanceof SourcePageError && /Private and local/.test(error.message),
  );
  assert.equal(calls, 0);
});
