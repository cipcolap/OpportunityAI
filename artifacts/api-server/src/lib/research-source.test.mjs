import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MAX_RESULTS,
  ResearchProviderError,
  SourcePageError,
  canonicalizeSourceUrl,
  classifySourcePage,
  extractReadablePage,
  extractRelevantPageLinks,
  fetchReadablePage,
  isInterstitialChallengePage,
  mapTavilyResults,
  safeHttpUrl,
  selectEvidenceExcerpt,
  searchTavily,
} from "./research-source.ts";

const publicAddress = { address: "93.184.216.34", family: 4 };

test("maps Tavily results to the internal result shape and uses max_results", async () => {
  let requestUrl;
  let requestOptions;
  const response = await searchTavily("funded summer research", {
    apiKey: "test-only-not-a-real-key",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return new Response(JSON.stringify({
        results: [
          {
            title: "Research Program",
            url: "https://www.example.org/program",
            content: "Program details retrieved from Tavily search metadata.",
            score: 0.92,
          },
          { title: "Unsafe", url: "http://127.0.0.1/private", content: "must be skipped" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(requestUrl, "https://api.tavily.com/search");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.headers.authorization, "Bearer test-only-not-a-real-key");
  assert.deepEqual(JSON.parse(requestOptions.body), {
    query: "funded summer research",
    max_results: MAX_RESULTS,
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
  });
  assert.equal(response.httpStatus, 200);
  assert.equal(response.resultCount, 2);
  assert.deepEqual(response.results, [{
    title: "Research Program",
    url: "https://www.example.org/program",
    snippet: "Program details retrieved from Tavily search metadata.",
    domain: "www.example.org",
  }]);
});

test("rejects missing Tavily configuration without making a request", async () => {
  let called = false;
  await assert.rejects(
    searchTavily("scholarship", {
      apiKey: "",
      fetchImpl: async () => {
        called = true;
        return new Response("{}", { status: 200 });
      },
    }),
    (error) => error instanceof ResearchProviderError && error.message === "TAVILY_API_KEY is not configured.",
  );
  assert.equal(called, false);
});

test("reports Tavily HTTP errors without including the response body or credentials", async () => {
  await assert.rejects(
    searchTavily("scholarship", {
      apiKey: "test-only-not-a-real-key",
      fetchImpl: async () => new Response("Bearer test-only-not-a-real-key leaked", { status: 401 }),
    }),
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.message, "Tavily returned HTTP 401.");
      assert.equal(error.message.includes("test-only-not-a-real-key"), false);
      return true;
    },
  );
});

test("rejects private, local, credential-bearing, and non-HTTP source URLs", () => {
  for (const url of [
    "http://localhost/",
    "http://127.0.0.1/",
    "http://10.2.3.4/",
    "http://[::1]/",
    "http://user:pass@example.org/",
    "file:///etc/passwd",
  ]) {
    assert.throws(() => safeHttpUrl(url), SourcePageError, url);
  }
});

test("fetches a real page through the bounded transport and extracts readable text", async () => {
  const page = await fetchReadablePage("https://example.org/fellowship", {
    resolveAddresses: async () => [publicAddress],
    requestPage: async (url) => ({
      statusCode: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: Buffer.from("<html><head><title>Field Fellowship</title><script>privateText()</script></head><body><h1>Field Fellowship</h1><p>This program supports undergraduate research in environmental health.</p><p>Applications are reviewed by the program team.</p></body></html>"),
    }),
  });
  assert.equal(page.finalUrl, "https://example.org/fellowship");
  assert.equal(page.title, "Field Fellowship");
  assert.equal(page.domain, "example.org");
  assert.match(page.textContent, /undergraduate research in environmental health/);
  assert.doesNotMatch(page.textContent, /privateText/);
  assert.ok(page.retrievedAt instanceof Date);
});

test("conditional retrieval sends validators and accepts a matching 304 without inventing content", async () => {
  const previous = {
    finalUrl: "https://example.org/fellowship",
    title: "Field Fellowship",
    domain: "example.org",
    retrievedAt: new Date("2026-11-01T00:00:00.000Z"),
    textContent: "This program supports undergraduate research in environmental health.",
    links: [],
    publication: { declaredPublisher: "Example University" },
    httpStatus: 200,
    contentType: "text/html",
    etag: '"version-1"',
    lastModified: "Mon, 02 Nov 2026 00:00:00 GMT",
  };
  let sent;
  const page = await fetchReadablePage(previous.finalUrl, {
    validators: { etag: previous.etag, lastModified: previous.lastModified },
    previousPage: previous,
    resolveAddresses: async () => [publicAddress],
    requestPage: async (_url, _addresses, _timeoutMs, _maxBytes, validators) => {
      sent = validators;
      return { statusCode: 304, headers: { etag: '"version-1"' }, body: Buffer.alloc(0) };
    },
  });
  assert.deepEqual(sent, { etag: '"version-1"', lastModified: "Mon, 02 Nov 2026 00:00:00 GMT" });
  assert.equal(page.notModified, true);
  assert.equal(page.httpStatus, 304);
  assert.equal(page.textContent, previous.textContent);
  assert.deepEqual(page.publication, previous.publication);
  assert.ok(page.retrievedAt > previous.retrievedAt);
});

test("a 304 without a matching stored representation is refused", async () => {
  await assert.rejects(
    fetchReadablePage("https://example.org/fellowship", {
      validators: { etag: '"version-1"' },
      resolveAddresses: async () => [publicAddress],
      requestPage: async () => ({ statusCode: 304, headers: {}, body: Buffer.alloc(0) }),
    }),
    (error) => error instanceof SourcePageError && error.status === 304 && /without a matching reusable representation/.test(error.message),
  );
});

test("redirects are revalidated and do not inherit another URL's validators", async () => {
  const requests = [];
  await assert.rejects(
    fetchReadablePage("https://example.org/start", {
      validators: { etag: '"version-1"' },
      previousPage: {
        finalUrl: "https://example.org/start", title: "Start", domain: "example.org",
        retrievedAt: new Date(), textContent: "A previously stored representation with enough readable text.", links: [],
      },
      resolveAddresses: async () => [publicAddress],
      requestPage: async (url, _addresses, _timeoutMs, _maxBytes, validators) => {
        requests.push({ url: url.toString(), validators });
        return url.pathname === "/start"
          ? { statusCode: 302, headers: { location: "/next" }, body: Buffer.alloc(0) }
          : { statusCode: 304, headers: {}, body: Buffer.alloc(0) };
      },
    }),
    (error) => error instanceof SourcePageError && error.status === 304,
  );
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].validators, { etag: '"version-1"', lastModified: null });
  assert.equal(requests[1].validators, undefined);
});

test("successful responses retain only valid HTTP validators", async () => {
  const page = await fetchReadablePage("https://example.org/fellowship", {
    resolveAddresses: async () => [publicAddress],
    requestPage: async () => ({
      statusCode: 200,
      headers: {
        "content-type": "text/html",
        etag: '"safe-version"',
        "last-modified": "not a date",
      },
      body: Buffer.from("<html><head><title>Field Fellowship</title></head><body><p>This program supports undergraduate research in environmental health.</p></body></html>"),
    }),
  });
  assert.equal(page.etag, '"safe-version"');
  assert.equal(page.lastModified, null);
  assert.equal(page.notModified, false);
});

test("fetched pages retain valid JSON-LD for evidence validation", async () => {
  const structuredData = { "@type": "Course", offers: { price: "0", priceCurrency: "EUR" } };
  const page = await fetchReadablePage("https://example.org/structured", {
    resolveAddresses: async () => [publicAddress],
    requestPage: async () => ({
      statusCode: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from(`<html><head><title>Structured Fellowship</title>
        <script type="application/ld+json">${JSON.stringify(structuredData)}</script>
      </head><body><p>This fellowship provides enough readable text for retrieval.</p></body></html>`),
    }),
  });
  assert.deepEqual(page.structuredData, structuredData);
});

test("rejects an unsafe redirect target before requesting it", async () => {
  let requests = 0;
  await assert.rejects(
    fetchReadablePage("https://example.org/start", {
      resolveAddresses: async () => [publicAddress],
      requestPage: async () => {
        requests += 1;
        return {
          statusCode: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
          body: Buffer.alloc(0),
        };
      },
    }),
    (error) => error instanceof SourcePageError && /Private and local/.test(error.message),
  );
  assert.equal(requests, 1);
});

test("rejects unavailable and unreadable pages with specific messages", async (t) => {
  await t.test("unavailable HTTP response", async () => {
    await assert.rejects(
      fetchReadablePage("https://example.org/unavailable", {
        resolveAddresses: async () => [publicAddress],
        requestPage: async () => ({
          statusCode: 503,
          headers: { "content-type": "text/html" },
          body: Buffer.from("temporarily unavailable"),
        }),
      }),
      (error) => error instanceof SourcePageError && error.message === "Source page returned HTTP 503.",
    );
  });
  await t.test("empty page content", async () => {
    await assert.rejects(
      fetchReadablePage("https://example.org/empty", {
        resolveAddresses: async () => [publicAddress],
        requestPage: async () => ({
          statusCode: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from("<html><script>nothing readable</script></html>"),
        }),
      }),
      (error) => error instanceof SourcePageError && error.message === "Source page does not contain enough readable text.",
    );
  });
});

test("extracts title and text without promoting search snippets to page evidence", () => {
  const parsed = extractReadablePage("<html><head><title>A &amp; B</title></head><body><p>Readable content &mdash; from this page.</p></body></html>", "fallback");
  assert.equal(parsed.title, "A & B");
  assert.equal(parsed.textContent, "Readable content — from this page.");
});

test("extracts focused page text and relevant program links while removing navigation and cookie content", () => {
  const html = `<html><head><title>Research Opportunities</title></head><body>
    <header><a href="/programs/nav">Navigation fellowship</a></header>
    <main><nav><a href="/programs/menu">Menu research program</a></nav>
      <h1>Research Opportunities</h1>
      <p>Explore programs for high-school students interested in science.</p>
      <a href="/programs/summer-ai">Summer AI program</a>
      <a href="/apply?utm_source=directory">Apply to the research internship</a>
      <a href="/eligibility">Student eligibility information</a>
      <a href="/about">About the organization</a>
      <div class="cookie-banner">Cookie consent and unrelated tracking text.</div>
    </main><footer>Footer scholarship navigation</footer>
  </body></html>`;

  const page = extractReadablePage(html, "fallback", "https://example.org/opportunities");
  assert.match(page.textContent, /high-school students interested in science/);
  assert.doesNotMatch(page.textContent, /Navigation fellowship|Cookie consent|Footer scholarship/);
  assert.equal(page.links.length, 3);
  assert.deepEqual(page.links.map((link) => link.url), [
    "https://example.org/programs/summer-ai",
    "https://example.org/apply?utm_source=directory",
    "https://example.org/eligibility",
  ]);
  assert.equal(classifySourcePage({
    title: page.title,
    url: "https://example.org/opportunities",
    text: page.textContent,
    relevantLinkCount: page.links.length,
  }), "directory");
});

test("a boilerplate exclusion is a whole class or id token, never a substring of one", () => {
  const html = `<!doctype html><html><head><title>Scholarship programme</title></head><body>
    <div class="row pre-sidebar"><p>Applications close on March 1, 2027 for this fellowship.</p></div>
    <section class="col-sm-12 col-md-9 has-sidebar">
      <p>Eligibility: rising juniors in biomedical sciences.</p>
      <div class="sidebar"><div class="inner"><ul class="menu"><li>Sidebar: other scholarships</li></ul></div>
        <p>Sidebar advertisement for a partner bank.</p></div>
      <ul class="menu sidebar-nav"><li>An element named after a prefix, not the sidebar token</li></ul>
    </section>
    <div class="navigation"><p>Site navigation with a login link.</p></div>
    <div id="sidebar-2"><p>A prefixed id keeps its prose.</p></div>
  </body></html>`;

  const page = extractReadablePage(html, "fallback", "https://example.org/fellowship");
  assert.match(page.textContent, /Applications close on March 1, 2027/);
  assert.match(page.textContent, /Eligibility: rising juniors in biomedical sciences/);
  assert.match(page.textContent, /An element named after a prefix, not the sidebar token/);
  assert.match(page.textContent, /A prefixed id keeps its prose/);
  assert.doesNotMatch(page.textContent, /other scholarships|Sidebar advertisement|Site navigation with a login/);
});

test("a real sidebar ends at its own closing tag, not at the first nested container", () => {
  const html = `<!doctype html><html><head><title>Programme</title></head><body>
    <main><p>The internship runs for ten paid weeks in the summer.</p>
      <div class="sidebar"><div><div><p>Deeply nested sidebar promotion.</p></div></div></div>
    </main>
  </body></html>`;

  const page = extractReadablePage(html, "fallback", "https://example.org/internship");
  assert.match(page.textContent, /ten paid weeks/);
  assert.doesNotMatch(page.textContent, /Deeply nested sidebar promotion/);
});

test("text nested inside main, and an article inside main, is primary content", () => {
  const html = `<!doctype html><html><head><title>Summer research</title></head><body>
    <header><p>University header: search, give, contact.</p></header>
    <main class="site-main">
      <div class="region region-content"><div class="row"><div class="col">
        <h1>Summer Undergraduate Research</h1>
        <p>The program pairs students with faculty mentors.</p>
        <div class="content-sidebar-wrapper"><article><p>An article nested inside the main column.</p></article></div>
      </div></div></div>
    </main>
    <footer class="site-footer"><p>Copyright notice and cookie consent.</p></footer>
  </body></html>`;

  const page = extractReadablePage(html, "fallback", "https://example.org/research");
  assert.match(page.textContent, /pairs students with faculty mentors/);
  assert.match(page.textContent, /An article nested inside the main column/);
  assert.doesNotMatch(page.textContent, /University header|Copyright notice|cookie consent/);
});

test("a wrapper article is not cut short by an article nested inside it", () => {
  const html = `<!doctype html><html><head><title>CanSUR</title></head><body>
    <article class="three-column-page"><p>Opening prose of the page.</p>
      <article about="/cancer/node/3411" role="article"><div class="field"><p>Body field prose inside the inner article.</p></div></article>
      <p>Trailing prose that follows the inner article.</p>
    </article>
  </body></html>`;

  const page = extractReadablePage(html, "fallback", "https://example.org/cansur");
  assert.match(page.textContent, /Opening prose of the page/);
  assert.match(page.textContent, /Body field prose inside the inner article/);
  assert.match(page.textContent, /Trailing prose that follows the inner article/);
});

const CWRU_FIXTURES = {
  SURP: {
    html: readFileSync(new URL("./test/fixtures/case-edu-surp.html", import.meta.url), "utf8"),
    url: "https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program",
  },
  CanSUR: {
    html: readFileSync(new URL("./test/fixtures/case-edu-cansur.html", import.meta.url), "utf8"),
    url: "https://case.edu/cancer/training-education/cansur",
  },
};

test("the captured SURP page yields the program prose the shipped reader threw away", () => {
  const fixture = CWRU_FIXTURES.SURP;
  const page = extractReadablePage(fixture.html, "fallback", fixture.url);

  assert.match(page.title, /^Summer Undergraduate Research Program \(SURP\)/);
  assert.match(page.textContent, /the Department of Pharmacology has sponsored a Summer Undergraduate Research Program \(SURP\)/);
  assert.match(page.textContent, /This 10-week program is sponsored by the American Society for Pharmacology and Experimental Therapeutics \(ASPET\)/);
  assert.match(page.textContent, /dedicated to rising juniors and seniors who major in biomedical sciences/);
  assert.match(page.textContent, /The program begins May 24th, 2027 and ends July 31th, 2027/);
  assert.match(page.textContent, /Applications will be accepted Nov\. 1st, 2026 - Jan\. 15th, 2027/);
  assert.match(page.textContent, /Application Deadline Jan\. 15th, 2027/);
  assert.match(page.textContent, /The application itself is electronic and automatically sent/);
  assert.match(page.textContent, /Two reference letters need to be sent/);
  assert.match(page.textContent, /Transcripts must be mailed to/);
  assert.doesNotMatch(page.textContent, /Skip to main content|Go to case\.edu/);
  assert.doesNotMatch(page.textContent, /mxg149@/);

  assert.deepEqual(page.links, [
    { title: "Apply Now!", url: "https://med-ed.case.edu/SURP/Default/LogIn", domain: "med-ed.case.edu" },
  ]);
});

test("the SURP page states no cost or funding, so the reader keeps it absent rather than inventing it", () => {
  const page = extractReadablePage(CWRU_FIXTURES.SURP.html, "fallback", CWRU_FIXTURES.SURP.url);

  assert.doesNotMatch(page.textContent, /stipend|salary|paid|tuition|\$\s?\d/u);
});

test("the captured CanSUR page yields description, eligibility, dates, deadline and funding", () => {
  const fixture = CWRU_FIXTURES.CanSUR;
  const page = extractReadablePage(fixture.html, "fallback", fixture.url);

  assert.match(page.textContent, /Cancer-focused Summer Undergraduate Research \(CanSUR\) gives you the chance/);
  assert.match(page.textContent, /as long as you are a U\.S\. Citizen or permanent resident/);
  assert.match(page.textContent, /designed for undergraduate students/);
  assert.match(page.textContent, /Undergraduates are accepted from colleges and universities nationwide/);
  assert.match(page.textContent, /Applications for 2027 are open until January 15, 2027/);
  assert.match(page.textContent, /supports 32 undergraduates for a 10-week period from June through August/);
  assert.match(page.textContent, /Students receive a \$5,000 stipend for the program/);
  assert.match(page.textContent, /housing and travel allowances are available for select appointees/);
  assert.match(page.textContent, /National Institutes of Health \(NIH\) -funded program/);
  assert.match(page.textContent, /Case Comprehensive Cancer Center \(Case CCC\) researchers at Case Western Reserve University/);
  assert.match(page.textContent, /Launch Application Portal/);
  assert.doesNotMatch(page.textContent, /Skip to main content|Go to case\.edu/);
  assert.doesNotMatch(page.textContent, /gnb15@|lrh84@/);

  assert.deepEqual(page.links.map((link) => `${link.domain} ${link.title}`), [
    "cwru.infoready4.com Launch Application Portal",
    "case.edu Explore Research Mentors",
    "case.edu View Application Instructions",
  ]);
});

test("source classification does not call a discovered page official", () => {
  assert.equal(classifySourcePage({
    title: "Summer AI Program",
    url: "https://example.org/programs/summer-ai",
    text: "Applications are reviewed by program staff.",
    relevantLinkCount: 1,
    discoveredFromDirectory: true,
  }), "program_candidate");
  assert.equal(classifySourcePage({
    title: "Top summer opportunities for students",
    url: "https://example.org/blog/top-programs",
    text: "A list of programs.",
    relevantLinkCount: 2,
  }), "secondary_source");
});

test("canonical URLs remove fragments and tracking parameters without dropping meaningful query values", () => {
  assert.equal(
    canonicalizeSourceUrl("https://Example.org/program/?b=2&utm_source=directory&a=1#apply"),
    "https://example.org/program?a=1&b=2",
  );
});

test("evidence excerpts prefer a source sentence about the program", () => {
  const excerpt = selectEvidenceExcerpt("Home | About | Search. Applications for high-school students open each spring. Contact us for more information.");
  assert.equal(excerpt, "Applications for high-school students open each spring.");
});

test("enforces redirect-count and response-size limits", async (t) => {
  await t.test("redirect count", async () => {
    await assert.rejects(
      fetchReadablePage("https://example.org/start", {
        maxRedirects: 1,
        resolveAddresses: async () => [publicAddress],
        requestPage: async (url) => ({
          statusCode: 302,
          headers: { location: `${url.pathname}/next` },
          body: Buffer.alloc(0),
        }),
      }),
      (error) => error instanceof SourcePageError && error.message === "Source page exceeded the redirect limit.",
    );
  });
  await t.test("response size", async () => {
    await assert.rejects(
      fetchReadablePage("https://example.org/large", {
        maxBytes: 16,
        resolveAddresses: async () => [publicAddress],
        requestPage: async () => ({
          statusCode: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from("<p>this page is too long</p>"),
        }),
      }),
      (error) => error instanceof SourcePageError && /response-size limit/.test(error.message),
    );
  });
});

/** The markup a real approved host served when asked for one of its pages. */
const CHALLENGE_HTML = [
  "<html><head><title>Client Challenge</title></head><body>",
  '<div class="page-content"><p>A required part of this site couldn’t load.',
  "If that's unexpected, please double-check your browser settings to make sure",
  "JavaScript and cookies are enabled.</p></div>",
  "</body></html>",
].join(" ");

test("a machine-check interstitial is refused instead of read as the page", async () => {
  const challenge = extractReadablePage(CHALLENGE_HTML, "fallback", "https://example.org/programmes");
  assert.equal(challenge.title, "Client Challenge");
  assert.equal(isInterstitialChallengePage(challenge), true, "the whole document is the challenge itself");

  await assert.rejects(
    fetchReadablePage("https://example.org/programmes", {
      resolveAddresses: async () => [publicAddress],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(CHALLENGE_HTML),
      }),
    }),
    (error) => error instanceof SourcePageError && /machine-check interstitial/.test(error.message),
  );

  assert.equal(
    isInterstitialChallengePage({
      title: "Summer Research Program | Students & Residents",
      textContent: "Applications open in October. Eligibility details for students.".padEnd(300, " Programme deadlines and stipends. "),
    }),
    false,
    "a titled page with ordinary content is read even if it mentions eligibility",
  );
  assert.equal(
    isInterstitialChallengePage({
      title: "Accessibility Services",
      textContent: `Please enable JavaScript in your browser to use the captioned video library. ${
        "The office supports students with documentation of a disability. ".repeat(40)}`,
    }),
    false,
    "a page that tells a human to enable JavaScript is not a challenge page",
  );
});

test("Tavily response mapping rejects malformed response envelopes", () => {
  assert.throws(() => mapTavilyResults({ results: "not-an-array" }), ResearchProviderError);
});
