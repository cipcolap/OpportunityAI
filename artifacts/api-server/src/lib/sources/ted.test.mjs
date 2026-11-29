import assert from "node:assert/strict";
import test from "node:test";
import {
  TED_SOURCE,
  TedAdapter,
  buildTedQuery,
  mapTedError,
  mapTedResults,
  searchTed,
} from "./ted.ts";
import { SourceAdapterError } from "./types.ts";
import { createIngestionAdapters } from "./registry.ts";

const notice = {
  "notice-identifier": "5ec0b169-f48e-4c4f-a6b1-891f1b254adb",
  "publication-number": "686988-2026",
  "publication-date": "2026-10-06+02:00",
  "title-proc": { eng: "FRANET research services on fundamental rights issues" },
  "description-proc": { eng: "Provision of research and analysis services." },
  "deadline-receipt-tender-date-lot": ["2026-12-07+01:00", "2026-12-07+01:00"],
  "deadline-receipt-tender-time-lot": ["16:00:59+01:00"],
  "estimated-value-proc": "14330000",
  "estimated-value-cur-proc": "EUR",
  "buyer-name": { eng: ["European Union Agency for Fundamental Rights"] },
  links: { html: { ENG: "https://ted.europa.eu/en/notice/-/detail/686988-2026" } },
};

const noticeUrl = "https://ted.europa.eu/en/notice/-/detail/686988-2026";

test("TED is an allowed structured source and needs no credentials", () => {
  const adapter = new TedAdapter();
  assert.equal(adapter.definition.enabled, true);
  assert.equal(adapter.definition.termsStatus, "allowed");
  assert.equal(adapter.definition.contentTermsStatus, "allowed");
  assert.equal(adapter.validateConfig().ok, true);
  assert.equal(adapter.getCapabilities().api, true);
  assert.equal(createIngestionAdapters({ env: {} }).some((item) => item.key === "ted"), true);
});

test("TED queries are bounded, dated, and cannot inject query syntax", () => {
  assert.equal(
    buildTedQuery("Please find research opportunities with universities", new Date("2026-11-25T23:00:00Z")),
    '(title-proc ~ "research" OR title-proc ~ "universities") AND deadline-receipt-tender-date-lot >= 20261125',
  );
  const hostile = 'research") OR publication-number = "123456-2026" \\ <script>';
  const query = buildTedQuery(hostile, new Date("2026-01-02T00:00:00Z"));
  assert.equal(query.includes("<script>"), false);
  assert.equal(query.includes('") OR'), false);
  assert.match(query, /deadline-receipt-tender-date-lot >= 20260102$/);
  assert.equal(buildTedQuery("the and with", new Date("2026-01-02T00:00:00Z")),
    "deadline-receipt-tender-date-lot >= 20260102");
});

test("TED result mapping preserves source facts and rejects invalid notice numbers", () => {
  const candidates = mapTedResults({ notices: [notice, { ...notice, "publication-number": "not-a-notice" }] });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, noticeUrl);
  assert.equal(candidates[0].domain, "ted.europa.eu");
  assert.equal(candidates[0].rawMetadata.retrievalMethod, "official_api");
  assert.equal(candidates[0].rawMetadata.contractingAuthority, "European Union Agency for Fundamental Rights");
  assert.deepEqual(candidates[0].rawMetadata.deadlineDates, ["2026-12-07"]);
  assert.throws(() => mapTedResults({}), (error) => error instanceof SourceAdapterError && error.code === "parse_error");
});

test("TED search sends the official bounded request and maps the response", async () => {
  let request;
  const response = await searchTed('title-proc ~ "research"', {
    limit: 500,
    timeoutMs: 1_000,
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify({ notices: [notice], totalNoticeCount: 1, timedOut: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(request.url, "https://api.ted.europa.eu/v3/notices/search");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.body.limit, 250);
  assert.equal(request.body.page, 1);
  assert.equal(request.body.scope, "ACTIVE");
  assert.equal(request.body.onlyLatestVersions, true);
  assert.equal(request.body.fields.includes("publication-number"), true);
  assert.equal(response.notices.length, 1);
});

test("TED search rejects malformed, timed-out, oversized, and refused responses", async () => {
  const cases = [
    [new Response("not json", { status: 200 }), "parse_error"],
    [new Response(JSON.stringify({ notices: [], timedOut: true }), { status: 200 }), "provider_unavailable"],
    [new Response(JSON.stringify({ notices: [] }), { status: 200, headers: { "content-length": "999999999" } }), "unsupported"],
    [new Response("limited", { status: 429, headers: { "retry-after": "2" } }), "rate_limited"],
    [new Response("down", { status: 503 }), "provider_unavailable"],
    [new Response("forbidden", { status: 403 }), "blocked"],
  ];
  for (const [response, code] of cases) {
    await assert.rejects(
      () => searchTed("query", { fetchImpl: async () => response }),
      (error) => error instanceof SourceAdapterError && error.code === code,
    );
  }
  await assert.rejects(
    () => searchTed("query", { fetchImpl: async () => { throw new Error("network down"); } }),
    (error) => error instanceof SourceAdapterError && error.code === "network" && error.retryable,
  );
  assert.equal(mapTedError(Object.assign(new Error("limited"), { status: 429 })).code, "rate_limited");
});

test("TED adapter deduplicates notices, respects limits, and fetches from its cache", async () => {
  const calls = [];
  const adapter = new TedAdapter({
    now: () => new Date("2026-11-25T00:00:00Z"),
    search: async (query, options) => {
      calls.push({ query, options });
      return { notices: [notice, notice], totalNoticeCount: 2, timedOut: false };
    },
  });
  const candidates = await adapter.search({ queries: ["research", "research services", "third"], limit: 1 });
  assert.equal(candidates.length, 1);
  assert.equal(calls.length, 1);
  const page = await adapter.fetch(noticeUrl);
  assert.equal(calls.length, 1, "a discovered notice is fetched from adapter memory");
  assert.equal(page.finalUrl, noticeUrl);
  assert.equal(page.pageKind, "procurement_notice");
  assert.equal(page.organizerName, "European Union Agency for Fundamental Rights");
  assert.equal(page.publisherName, "Publications Office of the European Union");
  assert.equal(page.publishedAt.toISOString(), "2026-10-06T00:00:00.000Z");
  assert.match(page.textContent, /Submission deadline: 2026-12-07/);
  assert.match(page.textContent, /Estimated procurement value: 14330000 EUR/);
  assert.equal(/funding|stipend|scholarship/i.test(page.textContent), false);
  assert.deepEqual(page.structuredData, notice);
});

test("TED fetch accepts only exact official notice URLs and queries uncached notices", async () => {
  const calls = [];
  const adapter = new TedAdapter({
    now: () => new Date("2026-11-25T00:00:00Z"),
    search: async (query, options) => {
      calls.push({ query, options });
      return { notices: [notice], totalNoticeCount: 1, timedOut: false };
    },
  });
  for (const url of [
    "https://example.com/en/notice/-/detail/686988-2026",
    "http://ted.europa.eu/en/notice/-/detail/686988-2026",
    "https://ted.europa.eu/en/notice/-/detail/not-a-number",
    "https://ted.europa.eu.evil.example/en/notice/-/detail/686988-2026",
    "javascript:alert(1)",
  ]) {
    await assert.rejects(() => adapter.fetch(url), (error) => error instanceof SourceAdapterError && error.code === "invalid_url");
  }
  assert.equal(calls.length, 0);
  await adapter.fetch(noticeUrl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, 'publication-number = "686988-2026"');
  assert.equal(calls[0].options.timeoutMs, TED_SOURCE.timeoutMs);
});

test("TED conflicting lot deadlines remain visible instead of choosing one", async () => {
  const conflicting = {
    ...notice,
    "deadline-receipt-tender-date-lot": ["2026-12-07+01:00", "2026-12-08+01:00"],
  };
  const adapter = new TedAdapter({
    now: () => new Date("2026-11-25T00:00:00Z"),
    search: async () => ({ notices: [conflicting], totalNoticeCount: 1, timedOut: false }),
  });
  const page = await adapter.fetch(noticeUrl);
  assert.match(page.textContent, /Submission deadline: 2026-12-07/);
  assert.match(page.textContent, /Submission deadline: 2026-12-08/);
});
