import assert from "node:assert/strict";
import test from "node:test";
import {
  SSP_API_URL,
  SSP_MAX_RESPONSE_BYTES,
  SSP_PAGE_URL,
  SSP_PROGRAM_TITLE,
  SSP_PUBLISHER,
  SSP_ROBOTS_URL,
  SSP_SOURCE,
  SspAdapter,
  assertSspRobotsAllowed,
  canonicalSspUrl,
  fetchSspApi,
  fetchSspRobots,
  mapSspPayload,
  sspRobotsAllows,
} from "./ssp.ts";
import { SourceAdapterError } from "./types.ts";

const NOW = new Date("2026-11-27T12:00:00.000Z");

function payload(overrides = {}) {
  const value = {
    id: 534,
    slug: "getting-started",
    status: "publish",
    link: SSP_PAGE_URL,
    title: { rendered: "Getting Started" },
    date: "2025-01-10T18:20:52+00:00",
    modified: "2026-11-12T16:40:47+00:00",
    content: {
      rendered: `<p>The Summer Science Program is a residential STEM research program for high school juniors lasting five weeks. Applications for Summer Science Program 2027 will open on January 4, 2027, at 10 A.M. ET.</p>`,
    },
    yoast_head_json: {
      canonical: SSP_PAGE_URL,
      schema: {
        "@graph": [
          {
            "@type": "WebPage",
            "@id": `${SSP_PAGE_URL}#webpage`,
            url: SSP_PAGE_URL,
            name: "Getting Started",
            datePublished: "2025-01-10T18:20:52+00:00",
            dateModified: "2026-11-12T16:40:47+00:00",
            isPartOf: { "@id": "https://ssp.org/#website" },
          },
          {
            "@type": "WebSite",
            "@id": "https://ssp.org/#website",
            url: "https://ssp.org/",
            publisher: { "@id": "https://ssp.org/#organization" },
          },
          {
            "@type": "Organization",
            "@id": "https://ssp.org/#organization",
            name: SSP_PUBLISHER,
            url: "https://ssp.org/",
          },
        ],
      },
    },
  };
  return structuredClone({ ...value, ...overrides });
}

function responseFor(value, contentType = "application/json; charset=utf-8") {
  return new Response(JSON.stringify(value), { headers: { "content-type": contentType } });
}

test("SSP ingestion stays disabled until prior permission is documented", () => {
  assert.equal(SSP_SOURCE.key, "ssp");
  assert.equal(SSP_SOURCE.enabled, false);
  assert.equal(SSP_SOURCE.termsStatus, "restricted");
  assert.equal(SSP_SOURCE.contentTermsStatus, "restricted");
  assert.equal(SSP_SOURCE.reusePolicy, "link_only");
  assert.deepEqual(SSP_SOURCE.capabilities, { search: false, fetch: true, api: true, structured_data: true });
});

test("SSP accepts only the exact canonical official page", () => {
  assert.equal(canonicalSspUrl(SSP_PAGE_URL), SSP_PAGE_URL);
  for (const value of [
    SSP_PAGE_URL.replace("https:", "http:"),
    SSP_PAGE_URL.replace("ssp.org", "ssp.org.evil.example"),
    `${SSP_PAGE_URL}?utm_source=catalog`,
    `${SSP_PAGE_URL}#program`,
    "https://user:password@ssp.org/getting-started/",
    "https://ssp.org/apply/",
  ]) assert.equal(canonicalSspUrl(value), null, value);
});

test("SSP robots parsing uses specific matching groups, longest rules, and allow ties", () => {
  const robots = `User-agent: NotOpportunityAI\nDisallow: /\n\nUser-agent: OpportunityAI\nDisallow: /wp-json/\nAllow: /wp-json/wp/v2/pages/534\nDisallow: /getting-started/\nAllow: /getting-started/\n`;
  assert.equal(sspRobotsAllows(robots, "/wp-json/wp/v2/pages/534"), true);
  assert.equal(sspRobotsAllows(robots, "/getting-started/"), true);
  assert.equal(sspRobotsAllows(robots, "/wp-json/wp/v2/pages/533"), false);
  assert.equal(sspRobotsAllows(robots, "/anything"), true);
  assert.equal(sspRobotsAllows(robots, "/anything", "NotOpportunityAI"), false);
  assert.equal(sspRobotsAllows("User-agent: *\nDisallow: /$\n", "/"), false);
  assert.equal(sspRobotsAllows("User-agent: *\nDisallow: /funding\n", "/funding-2027"), false);
  assert.equal(sspRobotsAllows("User-agent: *\nDisallow: /funding$\n", "/funding-2027"), true);
});

test("SSP robots preflight blocks API or page paths before any API call", () => {
  assert.throws(
    () => assertSspRobotsAllowed("User-agent: *\nDisallow: /wp-json/\n"),
    (error) => error instanceof SourceAdapterError && error.code === "terms_restricted",
  );
  assert.throws(
    () => assertSspRobotsAllowed("User-agent: *\nDisallow: /getting-started/\n"),
    (error) => error instanceof SourceAdapterError && error.code === "terms_restricted",
  );
  assert.doesNotThrow(() => assertSspRobotsAllowed("User-agent: *\nDisallow:\n"));
});

test("SSP transports use fixed URLs, reject redirects, and enforce MIME, charset, status, and size guards", async () => {
  let requestedUrl;
  let requestedOptions;
  const result = await fetchSspApi(SSP_API_URL, {
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      requestedOptions = options;
      return responseFor(payload());
    },
  });
  assert.equal(result.payload.id, 534);
  assert.equal(requestedUrl, SSP_API_URL);
  assert.equal(requestedOptions.redirect, "error");

  await assert.rejects(
    () => fetchSspApi("https://example.org/api", { fetchImpl: async () => { throw new Error("must not fetch"); } }),
    (error) => error instanceof SourceAdapterError && error.code === "invalid_url",
  );
  await assert.rejects(
    () => fetchSspRobots("https://example.org/robots.txt", { fetchImpl: async () => { throw new Error("must not fetch"); } }),
    (error) => error instanceof SourceAdapterError && error.code === "invalid_url",
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, { fetchImpl: async () => responseFor(payload(), "text/html") }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, { fetchImpl: async () => responseFor(payload(), "application/json; charset=iso-8859-1") }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, { fetchImpl: async () => new Response("blocked", { status: 403 }) }),
    (error) => error instanceof SourceAdapterError && error.code === "blocked" && error.httpStatus === 403,
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, { fetchImpl: async () => new Response("limited", { status: 429 }) }),
    (error) => error instanceof SourceAdapterError && error.code === "rate_limited" && error.retryable,
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, {
      fetchImpl: async () => new Response("{}", { headers: { "content-type": "application/json", "content-length": String(SSP_MAX_RESPONSE_BYTES + 1) } }),
    }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, {
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(SSP_MAX_RESPONSE_BYTES + 1));
          controller.close();
        },
      }), { headers: { "content-type": "application/json" } }),
    }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, {
      fetchImpl: async () => new Response(new Uint8Array([0xff]), { headers: { "content-type": "application/json" } }),
    }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchSspApi(SSP_API_URL, { fetchImpl: async () => new Response("{", { headers: { "content-type": "application/json" } }) }),
    (error) => error instanceof SourceAdapterError && error.code === "parse_error",
  );
});

test("SSP payload mapping requires page identity, publisher binding, dates, and current program facts", () => {
  const wrongPage = payload({ id: 999 });
  const wrongPublisher = payload();
  wrongPublisher.yoast_head_json.schema["@graph"][2].name = "Another Publisher";
  const futureDate = payload();
  futureDate.yoast_head_json.schema["@graph"][0].datePublished = "2027-01-01T00:00:00Z";
  const missingFact = payload({ content: { rendered: "<p>Summer Science Program</p>" } });
  for (const value of [null, wrongPage, wrongPublisher, futureDate, missingFact]) {
    assert.throws(
      () => mapSspPayload(value, NOW),
      (error) => error instanceof SourceAdapterError && error.code === "parse_error",
    );
  }
});

test("SSP mapping stores authored metadata only and never the rendered body or outbound links", () => {
  const { candidate, page } = mapSspPayload(payload(), NOW);
  assert.equal(candidate.url, SSP_PAGE_URL);
  assert.equal(candidate.domain, "ssp.org");
  assert.equal(candidate.rawMetadata.retrievalMethod, "official_api");
  assert.equal(candidate.rawMetadata.contentScope.includes("rendered page body is not stored"), true);
  assert.equal(page.title, SSP_PROGRAM_TITLE);
  assert.equal(page.finalUrl, SSP_PAGE_URL);
  assert.deepEqual(page.links, []);
  assert.equal(page.textContent.includes("Applications for"), false);
  assert.equal(page.pageKind, "program_page");
  assert.equal(page.extractClaims, false);
  assert.equal(page.publisherName, SSP_PUBLISHER);
  assert.equal(page.publication.selfCanonical, true);
  assert.equal(page.publication.publishedAtOrigin, "jsonld");
  assert.equal(page.publishedAt.toISOString(), "2025-01-10T18:20:52.000Z");
});

test("SSP discovery checks robots before reloading the API and fetch reuses the short cache", async () => {
  let now = NOW.getTime();
  const calls = [];
  const adapter = new SspAdapter({
    now: () => new Date(now),
    fetchRobots: async (url) => {
      calls.push(["robots", url]);
      return { text: "User-agent: *\nDisallow:\n", httpStatus: 200, contentType: "text/plain" };
    },
    fetchApi: async (url) => {
      calls.push(["api", url]);
      return { payload: payload(), httpStatus: 200, contentType: "application/json; charset=UTF-8" };
    },
  });
  assert.equal((await adapter.discover()).length, 1);
  await adapter.fetch(SSP_PAGE_URL);
  assert.deepEqual(calls, [["robots", SSP_ROBOTS_URL], ["api", SSP_API_URL]]);
  now += 16 * 60_000;
  await adapter.fetch(SSP_PAGE_URL);
  assert.deepEqual(calls, [
    ["robots", SSP_ROBOTS_URL],
    ["api", SSP_API_URL],
    ["robots", SSP_ROBOTS_URL],
    ["api", SSP_API_URL],
  ]);
  await assert.rejects(
    () => adapter.fetch("https://example.org/getting-started/"),
    (error) => error instanceof SourceAdapterError && error.code === "invalid_url",
  );
  await assert.rejects(
    () => adapter.search({ queries: ["science"], limit: 1 }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
});

test("SSP refuses an API reload when robots changes and normalizes only valid snapshots", async () => {
  let apiCalls = 0;
  const blocked = new SspAdapter({
    now: () => NOW,
    fetchRobots: async () => ({ text: "User-agent: *\nDisallow: /wp-json/\n", httpStatus: 200, contentType: "text/plain" }),
    fetchApi: async () => {
      apiCalls += 1;
      return { payload: payload(), httpStatus: 200, contentType: "application/json" };
    },
  });
  await assert.rejects(
    () => blocked.discover(),
    (error) => error instanceof SourceAdapterError && error.code === "terms_restricted",
  );
  assert.equal(apiCalls, 0);
  assert.equal(new SspAdapter().normalize(payload()).length, 1);
  assert.deepEqual(new SspAdapter().normalize(payload({ id: 1 })), []);
});
