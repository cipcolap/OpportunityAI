import assert from "node:assert/strict";
import test from "node:test";
import {
  NSF_MAIN_FEED_URL,
  NSF_PUBLISHER,
  NSF_SOURCE,
  NSF_UPCOMING_FEED_URL,
  NsfAdapter,
  canonicalNsfUrl,
  fetchNsfFeed,
  mapNsfFeed,
  mapNsfFeeds,
} from "./nsf.ts";
import { SourceAdapterError } from "./types.ts";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const GRFP_URL = "https://www.nsf.gov/funding/opportunities/grfp-nsf-graduate-research-fellowship-program/nsf26-526/solicitation";
const EXPEDITIONS_URL = "https://www.nsf.gov/funding/opportunities/expeditions-expeditions-computing/nsf26-525/solicitation";

function item({ title = "NSF Graduate Research Fellowship Program (GRFP)", link = GRFP_URL, description = "Official NSF program.", guid = link } = {}) {
  return `<item><title>${title}</title><link>${link}</link><description>${description}</description><guid>${guid}</guid></item>`;
}

function feed(items = [item()]) {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>NSF</title>${items.join("")}</channel></rss>`;
}

function snapshot(xml, feedUrl = NSF_MAIN_FEED_URL) {
  return { xml, feedUrl, contentType: "application/rss+xml", httpStatus: 200 };
}

function pageFor(url = GRFP_URL, overrides = {}) {
  return {
    finalUrl: url,
    title: "NSF 26-526: NSF Graduate Research Fellowship Program (GRFP)",
    domain: "www.nsf.gov",
    retrievedAt: NOW,
    textContent: "NSF Graduate Research Fellowship Program. Applications are due on the dates stated in the official solicitation.",
    links: [{ title: "Another program", url: EXPEDITIONS_URL, domain: "www.nsf.gov" }],
    structuredData: { "@type": "WebPage", name: "GRFP" },
    publication: {
      host: "www.nsf.gov",
      publishedAt: new Date("2026-08-25T00:00:00.000Z"),
      publishedAtOrigin: "document_history",
      declaredPublisher: NSF_PUBLISHER,
      selfReferentialIdentity: true,
      selfCanonical: true,
      legalEntityDeclared: false,
    },
    httpStatus: 200,
    contentType: "text/html",
    ...overrides,
  };
}

test("NSF is an allowed feed-and-page source, not a search provider", () => {
  assert.equal(NSF_SOURCE.key, "nsf");
  assert.equal(NSF_SOURCE.enabled, true);
  assert.equal(NSF_SOURCE.termsStatus, "allowed");
  assert.equal(NSF_SOURCE.contentTermsStatus, "allowed");
  assert.deepEqual(NSF_SOURCE.capabilities, { search: false, fetch: true, rss: true, structured_data: true, api: false, pagination: false });
});

test("NSF URLs must be exact official HTTPS solicitation pages", () => {
  assert.equal(canonicalNsfUrl(GRFP_URL.replace("/solicitation", "")), GRFP_URL);
  assert.equal(canonicalNsfUrl(GRFP_URL.replace("www.nsf.gov", "nsf.gov")), GRFP_URL);
  assert.equal(canonicalNsfUrl(`${GRFP_URL}/`), GRFP_URL);
  for (const value of [
    GRFP_URL.replace("https:", "http:"),
    GRFP_URL.replace("www.nsf.gov", "www.nsf.gov.evil.example"),
    GRFP_URL.replace("www.nsf.gov", "example.org"),
    `${GRFP_URL}?utm_source=feed`,
    `${GRFP_URL}#deadline`,
    GRFP_URL.replace("nsf26-526", "not-a-number"),
    GRFP_URL.replace("/solicitation", "/application"),
    `https://user:password@www.nsf.gov/funding/opportunities/grfp/nsf26-526/solicitation`,
    `https://www.nsf.gov:8443/funding/opportunities/grfp/nsf26-526/solicitation`,
  ]) assert.equal(canonicalNsfUrl(value), null, value);
});

test("NSF feed mapping keeps exact official links, decodes only safe entities, and ignores duplicates", () => {
  const candidates = mapNsfFeed(feed([
    item({ description: "The nation&rsquo;s&nbsp;research program." }),
    item(),
    item({ title: "Off-site copy", link: "https://example.org/funding/opportunities/copy/nsf26-526/solicitation" }),
    item({ title: "Portal", link: "https://www.nsf.gov/funding/opportunities" }),
  ]), { feedUrl: NSF_UPCOMING_FEED_URL });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, GRFP_URL);
  assert.equal(candidates[0].title, "NSF Graduate Research Fellowship Program (GRFP)");
  assert.equal(candidates[0].snippet, "The nation’s research program.");
  assert.equal(candidates[0].rawMetadata.retrievalMethod, "official_rss");
  assert.equal(candidates[0].rawMetadata.documentNumber, "NSF 26-526");
  assert.equal(candidates[0].rawMetadata.feedUrl, NSF_UPCOMING_FEED_URL);
  assert.match(candidates[0].rawMetadata.contentScope, /application portals are not retrieved/);
});

test("NSF feeds deduplicate logical programs and prefer the explicit solicitation path", () => {
  const withoutSolicitation = GRFP_URL.replace("/solicitation", "");
  const candidates = mapNsfFeeds([
    snapshot(feed([item({ link: withoutSolicitation })]), NSF_UPCOMING_FEED_URL),
    snapshot(feed([item({ link: GRFP_URL, title: "Preferred title" })]), NSF_MAIN_FEED_URL),
    snapshot(feed([item({ link: EXPEDITIONS_URL, title: "Expeditions in Computing" })]), NSF_UPCOMING_FEED_URL),
  ]);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].url, GRFP_URL);
  assert.equal(candidates[0].title, "Preferred title");
  assert.equal(candidates[0].rawMetadata.solicitationPath, true);
  assert.equal(candidates[1].url, EXPEDITIONS_URL);
});

test("NSF still rejects DTDs and custom entities", () => {
  for (const xml of [
    `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${feed()}`,
    feed().replace("Official NSF program.", "&xxe;"),
  ]) {
    assert.throws(() => mapNsfFeed(xml), (error) => error instanceof SourceAdapterError && error.code === "parse_error");
  }
});

test("NSF feed requests use fixed endpoints, reject redirects, and enforce response guards", async () => {
  let requestedUrl;
  let requestedOptions;
  const valid = await fetchNsfFeed(NSF_MAIN_FEED_URL, {
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      requestedOptions = options;
      return new Response(feed(), { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
    },
  });
  assert.equal(valid.feedUrl, NSF_MAIN_FEED_URL);
  assert.equal(valid.httpStatus, 200);
  assert.equal(requestedUrl, NSF_MAIN_FEED_URL);
  assert.equal(requestedOptions.redirect, "error");

  await assert.rejects(
    () => fetchNsfFeed("https://example.org/feed.xml", { fetchImpl: async () => { throw new Error("must not fetch"); } }),
    (error) => error instanceof SourceAdapterError && error.code === "invalid_url",
  );
  await assert.rejects(
    () => fetchNsfFeed(NSF_MAIN_FEED_URL, { fetchImpl: async () => new Response(feed(), { headers: { "content-type": "text/html" } }) }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchNsfFeed(NSF_MAIN_FEED_URL, { fetchImpl: async () => new Response("refused", { status: 403 }) }),
    (error) => error instanceof SourceAdapterError && error.code === "blocked" && error.httpStatus === 403,
  );
  await assert.rejects(
    () => fetchNsfFeed(NSF_MAIN_FEED_URL, { fetchImpl: async () => new Response(feed(), { headers: { "content-type": "application/rss+xml", "content-length": "1000001" } }) }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
});

test("NSF discovery returns the full feed catalog instead of the search result cap", async () => {
  const calls = [];
  const adapter = new NsfAdapter({
    now: () => NOW,
    fetchFeed: async (url) => {
      calls.push(url);
      return snapshot(feed(url === NSF_MAIN_FEED_URL
        ? Array.from({ length: 6 }, (_, index) => item({
          title: `Program ${index + 1}`,
          link: GRFP_URL.replace("nsf26-526", `nsf27-50${index + 1}`),
        }))
        : [item({ link: EXPEDITIONS_URL, title: "Expeditions in Computing" })]), url);
    },
  });
  const candidates = await adapter.discover();
  assert.equal(candidates.length, 7);
  assert.deepEqual(calls, [NSF_MAIN_FEED_URL, NSF_UPCOMING_FEED_URL]);
  await assert.rejects(
    () => adapter.search({ queries: ["science"], limit: 5 }),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
});

test("NSF fetch requires feed evidence and preserves page publication metadata without traversing links", async () => {
  let pageCalls = 0;
  const adapter = new NsfAdapter({
    now: () => NOW,
    fetchFeed: async (url) => snapshot(feed(url === NSF_MAIN_FEED_URL ? [item()] : []), url),
    fetchPage: async (url) => {
      pageCalls += 1;
      assert.equal(url, GRFP_URL);
      return pageFor(url);
    },
  });
  await assert.rejects(
    () => adapter.fetch("https://example.org/funding/opportunities/copy/nsf26-526/solicitation"),
    (error) => error instanceof SourceAdapterError && error.code === "invalid_url",
  );
  const page = await adapter.fetch(GRFP_URL.replace("/solicitation", ""));
  assert.equal(pageCalls, 1);
  assert.equal(page.finalUrl, GRFP_URL);
  assert.deepEqual(page.links, []);
  assert.equal(page.pageKind, "program_page");
  assert.equal(page.publisherName, NSF_PUBLISHER);
  assert.equal(page.organizerName, NSF_PUBLISHER);
  assert.equal(page.publishedAt.toISOString(), "2026-08-25T00:00:00.000Z");
  assert.equal(page.publication.publishedAtOrigin, "document_history");
  assert.deepEqual(page.structuredData, { "@type": "WebPage", name: "GRFP" });

  const missing = new NsfAdapter({
    now: () => NOW,
    fetchFeed: async (url) => snapshot(feed([]), url),
    fetchPage: async () => { throw new Error("must not fetch a page absent from the feeds"); },
  });
  await assert.rejects(
    () => missing.fetch(GRFP_URL),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported",
  );
});

test("NSF fetch rejects a redirect to another official program", async () => {
  const adapter = new NsfAdapter({
    now: () => NOW,
    fetchFeed: async (url) => snapshot(feed([item()]), url),
    fetchPage: async () => pageFor(EXPEDITIONS_URL),
  });
  await assert.rejects(
    () => adapter.fetch(GRFP_URL),
    (error) => error instanceof SourceAdapterError && error.code === "unsupported" && /exact feed opportunity/.test(error.message),
  );
});

test("NSF normalize accepts one or more bounded feed snapshots", () => {
  const adapter = new NsfAdapter();
  assert.equal(adapter.normalize(null).length, 0);
  assert.equal(adapter.normalize(feed()).length, 1);
  assert.equal(adapter.normalize([
    snapshot(feed([item({ link: GRFP_URL.replace("/solicitation", "") })]), NSF_UPCOMING_FEED_URL),
    snapshot(feed([item({ link: EXPEDITIONS_URL, title: "Expeditions" })]), NSF_MAIN_FEED_URL),
  ]).length, 2);
});
