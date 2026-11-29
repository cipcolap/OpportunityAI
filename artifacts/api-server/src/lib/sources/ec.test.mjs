import assert from "node:assert/strict";
import test from "node:test";
import {
  EC_FEED_URL,
  EC_FRESHNESS_DAYS,
  EC_MAX_RESPONSE_BYTES,
  EC_SOURCE,
  EcAdapter,
  fetchEcFeed,
  mapEcFeed,
} from "./ec.ts";
import { SourceAdapterError } from "./types.ts";
import {
  createAdapter,
  createIngestionAdapters,
  getSourceDefinition,
  sourceContentTermsStatus,
} from "./registry.ts";

const NOW = new Date("2026-11-25T12:00:00.000Z");
const TOPIC_URL = "https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search;programCode=DIGITAL;callCode=DIGITAL-2026-AI-01";

function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function item(overrides = {}) {
  const values = {
    title: "Digital research call",
    link: TOPIC_URL,
    description: "<div><b>Identifier</b>: DIGITAL-2026-AI-01<br/><b>Deadline</b>: 18 Dec 2026 17:00:00 (Brussels local time)</div>",
    categories: ["DIGITAL-1-1", ""],
    pubDate: "Wed, 25 Nov 2026 10:00:00 GMT",
    dcDate: "2026-11-25T10:00:00Z",
    guid: undefined,
    extra: "",
    ...overrides,
  };
  const guid = values.guid === undefined ? values.link : values.guid;
  return `<item>
      <title>${escapeXml(values.title)}</title>
      <link>${escapeXml(values.link)}</link>
      <description>${escapeXml(values.description)}</description>
      ${values.categories.map((category) => `<category>${escapeXml(category)}</category>`).join("")}
      ${values.pubDate === null ? "" : `<pubDate>${values.pubDate}</pubDate>`}
      ${values.dcDate === null ? "" : `<dc:date>${values.dcDate}</dc:date>`}
      ${guid === null ? "" : `<guid>${escapeXml(guid)}</guid>`}
      ${values.extra}
    </item>`;
}

function feed(items, description = "Recently published grants and tenders") {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <channel>
    <title>Funding Opportunities</title>
    <link>http://ec.europa.eu/research/participants/portal</link>
    <description>${escapeXml(description)}</description>
    ${items.join("")}
  </channel>
</rss>`;
}

function snapshot(xml = feed([item()]), contentType = "text/xml") {
  return { xml, contentType, httpStatus: 200 };
}

function adapterFor(xml = feed([item()])) {
  const calls = [];
  const adapter = new EcAdapter({
    now: () => NOW,
    fetchFeed: async (options) => {
      calls.push(options);
      return snapshot(xml);
    },
  });
  return { adapter, calls };
}

test("EC is registered as an allowed anonymous RSS source with separate content terms", () => {
  assert.equal(EC_SOURCE.enabled, true);
  assert.equal(EC_SOURCE.termsStatus, "allowed");
  assert.equal(EC_SOURCE.contentTermsStatus, "allowed");
  assert.equal(EC_SOURCE.capabilities.rss, true);
  assert.equal(EC_SOURCE.capabilities.api, false);
  assert.equal(EC_SOURCE.capabilities.fetch, true);
  assert.equal(getSourceDefinition("ec"), EC_SOURCE);
  assert.equal(sourceContentTermsStatus(EC_SOURCE), "allowed");
  assert.equal(createAdapter(EC_SOURCE) instanceof EcAdapter, true);
  assert.equal(createIngestionAdapters({ env: {} }).some((source) => source.key === "ec"), true);
  assert.equal(new EcAdapter().validateConfig().ok, true);
});

test("EC mapping preserves feed facts and never turns publication dates into deadlines", () => {
  const [candidate] = mapEcFeed(feed([item({ title: "Climate & energy research" })]), { now: NOW });
  assert.ok(candidate);
  assert.equal(candidate.title, "Climate & energy research");
  assert.equal(candidate.url, TOPIC_URL);
  assert.equal(candidate.domain, "ec.europa.eu");
  assert.equal(candidate.sourceKey, "ec");
  assert.equal(candidate.rank, 1);
  assert.match(candidate.snippet, /Identifier\s*:\s*DIGITAL-2026-AI-01/);
  assert.match(candidate.snippet, /Deadline\s*:\s*18 Dec 2026/);
  assert.equal(candidate.rawMetadata.retrievalMethod, "official_rss");
  assert.equal(candidate.rawMetadata.feedUrl, EC_FEED_URL);
  assert.equal(candidate.rawMetadata.publishedAt, "2026-11-25T10:00:00.000Z");
  assert.equal(candidate.rawMetadata.guid, TOPIC_URL);
  assert.deepEqual(candidate.rawMetadata.categories, ["DIGITAL-1-1"]);
  for (const invented of ["deadline", "deadlineDates", "funding", "eligibility", "organizer", "organization"]) {
    assert.equal(Object.hasOwn(candidate.rawMetadata, invented), false);
  }
});

test("EC candidates carry European Union attribution, processor, license, and reuse scope", () => {
  const candidates = mapEcFeed(feed([
    item(),
    item({ link: TOPIC_URL.replace("AI-01", "AI-02"), guid: null, extra: "<license>CC BY 4.0</license>" }),
    item({ link: TOPIC_URL.replace("AI-01", "AI-03"), extra: "<copyright>All rights reserved</copyright>" }),
    item({ link: TOPIC_URL.replace("AI-01", "AI-04"), extra: "<dc:rights>Protected third-party material</dc:rights>" }),
    item({ link: TOPIC_URL.replace("AI-01", "AI-05"), description: "All rights reserved." }),
  ]), { now: NOW });
  assert.equal(candidates.length, 2);
  for (const candidate of candidates) {
    assert.equal(candidate.rawMetadata.attribution, "European Union");
    assert.equal(candidate.rawMetadata.processor, "OpportunityAI");
    assert.equal(candidate.rawMetadata.license, "CC BY 4.0");
    assert.equal(candidate.rawMetadata.licenseUrl, "https://creativecommons.org/licenses/by/4.0/");
    assert.match(candidate.rawMetadata.contentScope, /protected third-party material excluded/);
  }
});

test("EC transport uses only the fixed HTTPS URL with redirect refusal, timeout, and XML accept headers", async () => {
  let request;
  const result = await fetchEcFeed({
    timeoutMs: 1_000,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(feed([item()]), { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
    },
  });
  assert.equal(request.url, EC_FEED_URL);
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.body, undefined);
  assert.equal(request.options.signal instanceof AbortSignal, true);
  assert.match(request.options.headers.accept, /application\/rss\+xml/);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.contentType, "text/xml");
  assert.equal(mapEcFeed(result.xml, { now: NOW }).length, 1);
});

test("EC transport rejects non-XML content types and maps HTTP failures", async () => {
  for (const headers of [
    { "content-type": "text/html" },
    { "content-type": "application/json" },
    { "content-type": "text/xml; charset=iso-8859-1" },
    {},
  ]) {
    await assert.rejects(
      () => fetchEcFeed({ fetchImpl: async () => new Response("<rss/>", { headers }) }),
      (error) => error instanceof SourceAdapterError && error.code === "unsupported",
    );
  }
  for (const [status, code] of [[429, "rate_limited"], [503, "provider_unavailable"], [403, "blocked"], [302, "network"]]) {
    await assert.rejects(
      () => fetchEcFeed({ fetchImpl: async () => new Response("refused", { status }) }),
      (error) => error instanceof SourceAdapterError && error.code === code && error.httpStatus === status,
    );
  }
});

test("EC rejects malformed XML and invalid UTF-8 without network access", async () => {
  for (const xml of [
    "<rss><channel></rss>",
    "<rss><channel><item></channel></rss>",
    "<rss><channel><item><title>unclosed</item></channel></rss>",
    "<not-rss><channel/></not-rss>",
    "<rss><channel/></rss><rss><channel/></rss>",
  ]) {
    assert.throws(() => mapEcFeed(xml, { now: NOW }), (error) => error instanceof SourceAdapterError && error.code === "parse_error");
  }
  await assert.rejects(
    () => fetchEcFeed({ fetchImpl: async () => new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { headers: { "content-type": "text/xml" } }) }),
    (error) => error instanceof SourceAdapterError && error.code === "parse_error",
  );
});

test("EC rejects DTD, external entity, and custom entity processing", () => {
  const payloads = [
    `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${feed([item()])}`,
    `<!DOCTYPE rss [<!ENTITY xxe "expanded">]>${feed([item()])}`,
    feed([item()]).replace("Digital research call", "&xxe;"),
  ];
  for (const xml of payloads) {
    assert.throws(() => mapEcFeed(xml, { now: NOW }), (error) => error instanceof SourceAdapterError && error.code === "parse_error");
  }
});

test("EC enforces declared and streamed response-size caps", async () => {
  await assert.rejects(
    () => fetchEcFeed({
      fetchImpl: async () => new Response("<rss/>", { headers: { "content-type": "text/xml", "content-length": String(EC_MAX_RESPONSE_BYTES + 1) } }),
    }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  const firstChunk = new Uint8Array(600_000);
  const secondChunk = new Uint8Array(EC_MAX_RESPONSE_BYTES - 600_000 + 1);
  await assert.rejects(
    () => fetchEcFeed({
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(firstChunk);
          controller.enqueue(secondChunk);
          controller.close();
        },
      }), { headers: { "content-type": "text/xml" } }),
    }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
});

test("EC creates candidates only for exact official HTTPS EC opportunity links", () => {
  const invalidLinks = [
    "https://etendering.ted.europa.eu/cft/cft-display.html?cftId=16637",
    "http://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search;callCode=DIGITAL-2026-AI-01",
    "https://ec.europa.eu.evil.example/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search;callCode=DIGITAL-2026-AI-01",
    "https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search",
    "https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/home;callCode=DIGITAL-2026-AI-01",
    "https://user:pass@ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search;callCode=DIGITAL-2026-AI-01",
    "https://ec.europa.eu:444/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search;callCode=DIGITAL-2026-AI-01",
    "javascript:alert(1)",
  ];
  const candidates = mapEcFeed(feed([item(), ...invalidLinks.map((link) => item({ link }))]), { now: NOW });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, TOPIC_URL);
});

test("EC returns zero for stale, unknown, future, malformed, or conflicting publication evidence", () => {
  const candidates = mapEcFeed(feed([
    item({ title: "Actual stale 2024 item", pubDate: "Mon, 29 Jul 2024 22:00:00 GMT", dcDate: "2024-07-29T22:00:00Z" }),
    item({ title: "Older than window", pubDate: "Tue, 17 Nov 2026 11:59:59 GMT", dcDate: "2026-11-17T11:59:59Z" }),
    item({ title: "Unknown date", pubDate: null, dcDate: null }),
    item({ title: "Invalid date", pubDate: "not a date", dcDate: null }),
    item({ title: "Future date", pubDate: "Wed, 25 Nov 2026 12:00:01 GMT", dcDate: "2026-11-25T12:00:01Z" }),
    item({ title: "Conflicting dates", pubDate: "Wed, 25 Nov 2026 10:00:00 GMT", dcDate: "2026-11-25T11:00:00Z" }),
  ]), { now: NOW });
  assert.deepEqual(candidates, []);
});

test("EC uses an explicit seven-day publication freshness boundary", () => {
  assert.equal(EC_FRESHNESS_DAYS, 7);
  const candidates = mapEcFeed(feed([
    item({ pubDate: "Wed, 18 Nov 2026 12:00:00 GMT", dcDate: "2026-11-18T12:00:00Z" }),
  ]), { now: NOW });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].rawMetadata.publishedAt, "2026-11-18T12:00:00.000Z");
});

test("EC searches once, deduplicates, respects limits, and fetches only cached feed evidence", async () => {
  const secondUrl = TOPIC_URL.replace("AI-01", "AI-02");
  const { adapter, calls } = adapterFor(feed([item(), item({ link: secondUrl }), item()]));
  const candidates = await adapter.search({ queries: ["digital", "research", "climate"], limit: 1 });
  assert.equal(candidates.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutMs, EC_SOURCE.timeoutMs);
  const page = await adapter.fetch(TOPIC_URL);
  assert.equal(calls.length, 1, "the linked opportunity page is never fetched");
  assert.equal(page.finalUrl, TOPIC_URL);
  assert.equal(page.title, "Digital research call");
  assert.equal(page.publishedAt.toISOString(), "2026-11-25T10:00:00.000Z");
  assert.equal(page.publisherName, "European Union");
  assert.equal(page.organizerName, null);
  assert.equal(page.pageKind, "program_page");
  assert.equal(page.httpStatus, 200);
  assert.equal(page.contentType, "text/xml");
  assert.deepEqual(page.links, []);
  assert.match(page.textContent, /Publication date: 2026-11-25T10:00:00.000Z/);
  assert.match(page.textContent, /Source: European Union/);
  assert.match(page.textContent, /Processor: OpportunityAI/);
  assert.match(page.textContent, /CC BY 4\.0/);
  assert.match(page.textContent, /linked page not retrieved/);
  assert.equal(page.structuredData.title[0], "Digital research call");
  assert.equal(page.structuredData["dc:date"][0], "2026-11-25T10:00:00Z");
});

test("EC fetch rejects non-EC URLs before transport and can load an uncached official item", async () => {
  const { adapter, calls } = adapterFor();
  for (const url of [
    "https://example.com/opportunity",
    "http://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search;callCode=DIGITAL-2026-AI-01",
    "https://etendering.ted.europa.eu/cft/cft-display.html?cftId=16637",
  ]) {
    await assert.rejects(() => adapter.fetch(url), (error) => error instanceof SourceAdapterError && error.code === "invalid_url");
  }
  assert.equal(calls.length, 0);
  const page = await adapter.fetch(TOPIC_URL);
  assert.equal(calls.length, 1);
  assert.equal(page.domain, "ec.europa.eu");
});

test("EC adapter returns zero current results for a stale feed and refuses stale fetches", async () => {
  const staleUrl = TOPIC_URL.replace("AI-01", "AI-2024");
  const { adapter, calls } = adapterFor(feed([
    item({ link: staleUrl, pubDate: "Mon, 29 Jul 2024 22:00:00 GMT", dcDate: "2024-07-29T22:00:00Z" }),
  ]));
  assert.deepEqual(await adapter.search({ queries: ["digital"], limit: 5 }), []);
  assert.equal(calls.length, 1);
  await assert.rejects(
    () => adapter.fetch(staleUrl),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(await adapter.search({ queries: ["digital"], limit: 0 }), []);
  assert.equal(calls.length, 2, "a zero limit does not fetch the feed");
});
