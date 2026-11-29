import assert from "node:assert/strict";
import test from "node:test";
import { extractPagePublicationSignals, extractPageStructuredData } from "./page-metadata.ts";
import { declaringPageHtml, silentPageHtml } from "../test/publication-fixture.mjs";

const NOW = new Date("2026-11-01T00:00:00Z");
const URL_HERE = "https://example.org/program/fellowship";

function read(html, overrides = {}) {
  return extractPagePublicationSignals({
    html,
    host: overrides.host ?? new URL(overrides.url ?? URL_HERE).hostname,
    canonicalUrl: overrides.canonicalUrl ?? URL_HERE,
    now: overrides.now ?? NOW,
  });
}

test("valid JSON-LD is retained and multiple declarations share one graph", () => {
  const first = { "@type": "Organization", name: "Example Foundation" };
  const second = { "@type": "Course", offers: { price: "0" } };
  const html = `<html><head>
    <script type="application/ld+json">${JSON.stringify(first)}</script>
    <script type="application/ld+json">broken</script>
    <script type="application/ld+json">${JSON.stringify(second)}</script>
  </head></html>`;
  assert.deepEqual(extractPageStructuredData(html), { "@graph": [first, second] });
  assert.equal(extractPageStructuredData("<html><body>No structured data.</body></html>"), null);
});

test("a self-declaring page yields its publisher, date, identity and legal entity", () => {
  const signals = read(declaringPageHtml({
    url: URL_HERE,
    publisher: "Example Foundation",
    publishedAt: "2026-09-01T00:00:00Z",
    title: "Global Fellowship",
  }));
  assert.equal(signals.declaredPublisher, "Example Foundation");
  assert.equal(signals.publishedAt.toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(signals.publishedAtOrigin, "article_meta");
  assert.equal(signals.selfReferentialIdentity, true);
  assert.equal(signals.selfCanonical, true);
  assert.equal(signals.legalEntityDeclared, true);
  assert.equal(signals.host, "example.org");
});

test("article:publisher URLs establish identity but never become publisher names", () => {
  const html = declaringPageHtml({
    url: URL_HERE,
    publisher: "Example Foundation",
    publishedAt: "2026-09-01T00:00:00Z",
  })
    .replace('<meta property="og:site_name" content="Example Foundation">', "");
  const signals = read(html);
  assert.equal(signals.selfReferentialIdentity, true);
  assert.equal(signals.declaredPublisher, "Example Foundation", "JSON-LD supplies the actual organization name");

  const urlOnly = read(`<html><head>
    <meta property="article:publisher" content="https://example.org/about">
  </head><body></body></html>`);
  assert.equal(urlOnly.selfReferentialIdentity, true);
  assert.equal(urlOnly.declaredPublisher, null);
});

test("structured data is a fallback for dates and publishers, not an afterthought", () => {
  const html = declaringPageHtml({
    url: URL_HERE,
    publisher: "Example Foundation",
    publishedAt: "2026-09-01T00:00:00Z",
  })
    .replace('<meta property="article:published_time" content="2026-09-01T00:00:00.000Z">', "")
    .replace('<meta property="og:site_name" content="Example Foundation">', "");
  const signals = read(html);
  assert.equal(signals.publishedAtOrigin, "jsonld");
  assert.equal(signals.publishedAt.toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(signals.declaredPublisher, "Example Foundation");
});

test("a page that says nothing about itself yields no signals", () => {
  const signals = read(silentPageHtml({
    title: "Global Fellowship",
    text: "<p>Run by Example Foundation since 2009. Applications close on 31 October 2026.</p>",
  }));
  assert.deepEqual(signals, {
    host: "example.org",
    publishedAt: null,
    publishedAtOrigin: null,
    declaredPublisher: null,
    selfReferentialIdentity: false,
    selfCanonical: false,
    legalEntityDeclared: false,
  });
});

test("prose is never metadata: names, domains and dates in the body change nothing", () => {
  const html = `<html><head><title>Fellowship</title></head><body>
    <p>Example Foundation publishes this at https://example.org. Posted 1 September 2026.</p>
    <p>Copyright Example Foundation.</p>
  </body></html>`;
  const signals = read(html);
  assert.equal(signals.declaredPublisher, null);
  assert.equal(signals.publishedAt, null);
  assert.equal(signals.selfReferentialIdentity, false);
  assert.equal(signals.selfCanonical, false);
  assert.equal(signals.legalEntityDeclared, false, "a copyright sentence is not an imprint statement");
});

test("identity must point back at the serving host", () => {
  const html = declaringPageHtml({
    url: URL_HERE,
    publisher: "Example Foundation",
    publishedAt: "2026-09-01T00:00:00Z",
  }).replaceAll("https://example.org", "https://someone-else.example.net");
  const signals = read(html);
  assert.equal(signals.selfReferentialIdentity, false);
  assert.equal(signals.declaredPublisher, "Example Foundation", "the name is still declared");
});

test("identity accepts only the exact host or its intentional www equivalent", () => {
  const identity = (url) => read(`<html><head>
    <meta property="article:publisher" content="${url}">
  </head><body></body></html>`).selfReferentialIdentity;
  assert.equal(identity("https://example.org/about"), true);
  assert.equal(identity("https://www.example.org/about"), true);
  assert.equal(identity("https://programs.example.org/about"), false);
  assert.equal(identity("https://org/about"), false);
  assert.equal(identity("https://example.net/about"), false);
});

test("a canonical that resolves elsewhere is not a self-declaration", () => {
  const moved = read(
    declaringPageHtml({ url: URL_HERE, publisher: "Example Foundation", publishedAt: "2026-09-01T00:00:00Z" })
      .replace(`href="${URL_HERE}"`, 'href="https://example.org/other-page"'),
  );
  assert.equal(moved.selfCanonical, false);

  const elsewhere = read(
    declaringPageHtml({ url: URL_HERE, publisher: "Example Foundation", publishedAt: "2026-09-01T00:00:00Z" })
      .replace(`href="${URL_HERE}"`, 'href="https://copy.example.net/program/fellowship"'),
  );
  assert.equal(elsewhere.selfCanonical, false);

  const www = read(
    declaringPageHtml({ url: URL_HERE, publisher: "Example Foundation", publishedAt: "2026-09-01T00:00:00Z" })
      .replace(`href="${URL_HERE}"`, 'href="https://www.example.org/program/fellowship/"'),
    { canonicalUrl: URL_HERE },
  );
  assert.equal(www.selfCanonical, true, "www and a trailing slash are the same page");
});

test("a labeled document-history list supplies a literal publication date", () => {
  const html = `<html><body>
    <h4 class="document-info__document-history-title">Document History</h4>
    <ul class="document-info__document-history">
      <li><span class="document-info_label">Posted: </span>August 25, 2026</li>
    </ul>
  </body></html>`;
  const signals = read(html);
  assert.equal(signals.publishedAt.toISOString(), "2026-08-25T00:00:00.000Z");
  assert.equal(signals.publishedAtOrigin, "document_history");
});

test("document-history dates require the exact list and label and must be plausible", () => {
  const future = `<ul class="document-info__document-history">
    <li><span class="document-info_label">Posted: </span>December 1, 2027</li>
  </ul>`;
  assert.equal(read(future).publishedAt, null);
  assert.equal(read(future.replace("document-info__document-history", "other-list")).publishedAt, null);
  assert.equal(read(future.replace("document-info_label", "other-label")).publishedAt, null);
  assert.equal(read(`<p>Posted: August 25, 2026</p>`).publishedAt, null);
});

test("og:url binds an Open Graph site name only when it points back to this host", () => {
  const html = `<html><head>
    <meta property="og:site_name" content="Example Foundation">
    <meta property="og:url" content="${URL_HERE}">
  </head></html>`;
  const signals = read(html);
  assert.equal(signals.declaredPublisher, "Example Foundation");
  assert.equal(signals.selfReferentialIdentity, true);
  assert.equal(signals.selfCanonical, false);
  assert.equal(read(html.replace(URL_HERE, "https://someone-else.example.net/program/fellowship")).selfReferentialIdentity, false);
  assert.equal(read(html.replace('<meta property="og:site_name" content="Example Foundation">', "")).selfReferentialIdentity, false);
  assert.equal(read(html.replace(`<meta property="og:url" content="${URL_HERE}">`, "")).selfReferentialIdentity, false);
});

test("an impossible publication date is not a publication record", () => {
  for (const value of ["2027-05-01T00:00:00Z", "not-a-date", "0001-01-01T00:00:00Z", "1969-07-20T20:17:00Z", "x".repeat(60)]) {
    const signals = read(
      declaringPageHtml({ url: URL_HERE, publisher: "Example Foundation", publishedAt: "2026-09-01T00:00:00Z" })
        .replaceAll("2026-09-01T00:00:00.000Z", value),
    );
    assert.equal(signals.publishedAt, null, value);
    assert.equal(signals.publishedAtOrigin, null, value);
  }
  const yesterday = read(
    declaringPageHtml({ url: URL_HERE, publisher: "Example Foundation", publishedAt: "2026-09-01T00:00:00Z" })
      .replaceAll("2026-09-01T00:00:00.000Z", "2026-10-31T18:00:00.000Z"),
  );
  assert.ok(yesterday.publishedAt, "a few hours of clock skew is not a reason to discard the record");
});

test("malformed structured data is ignored rather than crashing the read", () => {
  const html = declaringPageHtml({ url: URL_HERE, publisher: "Example Foundation", publishedAt: "2026-09-01T00:00:00Z" })
    .replace('"@type":"Program"', '"@type": }broken');
  const signals = read(html);
  assert.equal(signals.declaredPublisher, "Example Foundation", "the meta tag still declares it");
  assert.equal(signals.publishedAtOrigin, "article_meta");
});

test("an organization without a host-bound identity never claims self-reference", () => {
  const html = `<html><head>
    <meta property="og:site_name" content="Scholarship Roundup">
    <link rel="canonical" href="${URL_HERE}">
    <script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Article",
      publisher: { "@type": "Organization", name: "Scholarship Roundup" },
    })}</script>
  </head><body><p>Roundup of open calls.</p></body></html>`;
  const signals = read(html);
  assert.equal(signals.selfReferentialIdentity, false);
  assert.equal(signals.selfCanonical, true);
  assert.equal(signals.legalEntityDeclared, false);
});
