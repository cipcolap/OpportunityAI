import assert from "node:assert/strict";
import test from "node:test";
import { OfficialPageAdapter, mapPageError } from "./official-page.ts";
import { canonicalizeSourceUrl, fetchReadablePage, SourcePageError } from "../research-source.ts";
import { extractPagePublicationSignals } from "./page-metadata.ts";
import { declaringPageHtml } from "../test/publication-fixture.mjs";
import { SourceAdapterError } from "./types.ts";

test("page errors map to safe retryable or terminal codes", () => {
  const cases = [
    [new SourcePageError("Too many requests", 429), "rate_limited", true],
    [new SourcePageError("Bad gateway", 502), "provider_unavailable", true],
    [new SourcePageError("Unauthorized", 401), "unauthorized", false],
    [new SourcePageError("Forbidden", 403), "blocked", false],
    [new SourcePageError("Source page request timed out."), "timeout", true],
    [new SourcePageError("Source URL is invalid."), "invalid_url", false],
    [new SourcePageError("Private and local source addresses are not allowed."), "ssrf_blocked", false],
    [new SourcePageError("Source host could not be resolved."), "network", true],
    [new SourcePageError("Source page exceeded the redirect limit."), "unsupported", false],
    [new SourcePageError("Source page exceeds the response-size limit."), "unsupported", false],
    [new SourcePageError("Source page returned unsupported content type text/html."), "unsupported", false],
    [new SourcePageError("Source page does not contain enough readable text."), "unsupported", false],
    [new SourcePageError("Source page is a machine-check interstitial."), "blocked", false],
  ];
  for (const [error, code, retryable] of cases) {
    const mapped = mapPageError(error);
    assert.equal(mapped.code, code, error.message);
    assert.equal(mapped.retryable, retryable, error.message);
  }
});

test("the adapter does not advertise official verification", () => {
  const adapter = new OfficialPageAdapter();
  const capabilities = adapter.getCapabilities();
  assert.equal(capabilities.search, false);
  assert.equal(capabilities.fetch, true);
  assert.equal("official_verification" in capabilities, false);
});

test("discovery returns only exact operator-confirmed pages", async () => {
  const env = {
    APPROVED_PAGE_OWNERSHIP_CONFIRMATIONS: JSON.stringify([{
      host: "example.org",
      canonicalUrl: "https://example.org/programs/summer-research",
      declaredPublisher: "Example University",
      canonicalOrganizer: "Example University",
      scope: "One approved program page",
      rationale: "Confirmed by the operator",
      appliedAt: "2026-11-01T00:00:00Z",
      approvalSource: "Test authorization",
      policyVersion: "operator-ownership-v1",
    }, {
      host: "ted.europa.eu",
      canonicalUrl: "https://ted.europa.eu/en/notice/-/detail/686988-2026",
      declaredPublisher: "Publications Office of the European Union",
      canonicalOrganizer: "Publications Office of the European Union",
      scope: "One structured notice",
      rationale: "Retrieved through the official API",
      appliedAt: "2026-11-01T00:00:00Z",
      approvalSource: "Test authorization",
      policyVersion: "operator-ownership-v1",
      discoverable: false,
    }]),
  };
  const adapter = new OfficialPageAdapter({ env });
  const candidates = await adapter.discover();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, "https://example.org/programs/summer-research");
  assert.equal(candidates[0].domain, "example.org");
  assert.equal(candidates[0].sourceKey, "official_web");
  assert.equal(candidates[0].rawMetadata.operatorApproved, true);
  assert.deepEqual(await new OfficialPageAdapter({ env: {} }).discover(), []);
});

test("the adapter never runs searches and normalizes a fetched page", async () => {
  const page = {
    finalUrl: "https://example.org/fellowship",
    title: "Climate Fellowship",
    domain: "example.org",
    retrievedAt: new Date("2026-10-30T10:00:00.000Z"),
    textContent: "Applications are open.",
    links: [],
  };
  const adapter = new OfficialPageAdapter({ fetchPage: async () => page });
  await assert.rejects(
    () => adapter.search({ queries: ["anything"], limit: 5 }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  const fetched = await adapter.fetch("https://example.org/fellowship");
  assert.equal(fetched.finalUrl, page.finalUrl);
  const [candidate] = adapter.normalize(fetched);
  assert.equal(candidate.url, page.finalUrl);
  assert.equal(candidate.sourceKey, "official_web");
  assert.deepEqual(adapter.normalize({ title: "no url" }), []);
});

test("conditional fetch options and response validators pass through the adapter", async () => {
  const options = {
    validators: { etag: '"version-1"', lastModified: "Mon, 02 Nov 2026 00:00:00 GMT" },
    previousPage: {
      finalUrl: "https://example.org/fellowship", title: "Climate Fellowship", domain: "example.org",
      retrievedAt: new Date("2026-11-01T00:00:00.000Z"),
      textContent: "Applications are open for this stored fellowship representation.", links: [],
    },
  };
  const adapter = new OfficialPageAdapter({
    fetchPage: async (url, received) => {
      assert.equal(url, options.previousPage.finalUrl);
      assert.deepEqual(received.validators, options.validators);
      assert.deepEqual(received.previousPage, options.previousPage);
      assert.equal(typeof received.beforeRequest, "function");
      return {
        ...options.previousPage,
        retrievedAt: new Date("2026-11-02T00:00:00.000Z"),
        httpStatus: 304,
        etag: '"version-1"',
        lastModified: options.validators.lastModified,
        notModified: true,
      };
    },
  });
  const fetched = await adapter.fetch(options.previousPage.finalUrl, options);
  assert.equal(fetched.notModified, true);
  assert.equal(fetched.httpStatus, 304);
  assert.equal(fetched.etag, '"version-1"');
  assert.equal(fetched.lastModified, options.validators.lastModified);
});

test("fetch failures are surfaced as mapped SourceAdapterErrors", async () => {
  const adapter = new OfficialPageAdapter({
    fetchPage: async () => {
      throw new SourcePageError("The host resolved to a private and local address.");
    },
  });
  await assert.rejects(
    () => adapter.fetch("http://localhost/"),
    (error) => error instanceof SourceAdapterError && error.code === "ssrf_blocked" && error.retryable === false,
  );
});

test("the adapter passes a page's own publication declarations through unchanged", async () => {
  const url = "https://example.org/fellowship";
  const html = declaringPageHtml({
    url,
    publisher: "Example Foundation",
    publishedAt: "2026-09-01T00:00:00Z",
    title: "Climate Fellowship",
  });
  const adapter = new OfficialPageAdapter({
    fetchPage: async () => ({
      finalUrl: url,
      title: "Climate Fellowship",
      domain: "example.org",
      retrievedAt: new Date("2026-10-30T10:00:00.000Z"),
      textContent: "Applications are open.",
      links: [],
      publication: extractPagePublicationSignals({
        html,
        host: "example.org",
        canonicalUrl: canonicalizeSourceUrl(url),
        now: new Date("2026-11-01T00:00:00.000Z"),
      }),
      httpStatus: 200,
      contentType: "text/html",
    }),
  });
  const fetched = await adapter.fetch(url);
  assert.equal(fetched.publisherName, "Example Foundation");
  assert.equal(fetched.publishedAt.toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(fetched.publication.selfReferentialIdentity, true);
  assert.equal(fetched.publication.selfCanonical, true);

  const silent = await new OfficialPageAdapter({
    fetchPage: async () => ({
      finalUrl: url, title: "Climate Fellowship", domain: "example.org",
      retrievedAt: new Date("2026-10-30T10:00:00.000Z"),
      textContent: "Applications are open.", links: [],
    }),
  }).fetch(url);
  assert.equal(silent.publication, null, "a page that declares nothing arrives as nothing");
  assert.equal(silent.publishedAt, null);
  assert.equal(silent.publisherName, null);
});

test("robots rules are checked before the initial page and every redirect", async () => {
  const robotsChecks = [];
  const pageRequests = [];
  const adapter = new OfficialPageAdapter({
    fetchRobots: async (url) => {
      robotsChecks.push(url);
      return {
        text: "User-agent: *\nDisallow: /blocked\n",
        finalUrl: url,
      };
    },
    fetchPage: (url, options) => fetchReadablePage(url, {
      ...options,
      resolveAddresses: async () => [
        { address: "93.184.216.34", family: 4 },
      ],
      requestPage: async (requestUrl) => {
        pageRequests.push(requestUrl.pathname);
        if (requestUrl.pathname === "/start") {
          return {
            statusCode: 302,
            headers: { location: "/allowed" },
            body: Buffer.alloc(0),
          };
        }
        return {
          statusCode: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: Buffer.from(
            "<html><head><title>Allowed program</title></head>"
            + "<body><main>This allowed program page contains enough readable text for retrieval.</main></body></html>",
          ),
        };
      },
    }),
  });

  const page = await adapter.fetch("https://example.org/start");
  assert.equal(page.finalUrl, "https://example.org/allowed");
  assert.deepEqual(pageRequests, ["/start", "/allowed"]);
  assert.deepEqual(robotsChecks, [
    "https://example.org/robots.txt",
    "https://example.org/robots.txt",
  ]);

  pageRequests.length = 0;
  await assert.rejects(
    () => adapter.fetch("https://example.org/blocked"),
    (error) => error instanceof SourceAdapterError
      && error.code === "terms_restricted",
  );
  assert.deepEqual(pageRequests, []);
});
