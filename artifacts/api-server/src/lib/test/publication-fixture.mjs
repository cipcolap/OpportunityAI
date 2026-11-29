import { canonicalizeSourceUrl } from "../research-source.ts";
import { extractPagePublicationSignals } from "../sources/page-metadata.ts";

/**
 * Markup of a page that declares its own publisher, canonical URL and legal
 * entity, plus the publication date it states for itself. This is what the
 * official-page adapter reads on a real fetch, so fixtures build it and run it
 * through the real extractor instead of asserting ownership or visibility:
 * page → adapter signal shape → persist → central publication policy is
 * exercised end to end.
 *
 * `publishedAt: null` produces a page that declares who it belongs to but never
 * says when it was published, which is the undated-page case.
 */
export function declaringPageHtml(input) {
  const origin = new URL(input.url).origin;
  const publishedAt = input.publishedAt ? new Date(input.publishedAt).toISOString() : null;
  const organization = {
    "@type": "Organization",
    name: input.publisher,
    url: `${origin}/`,
    "@id": `${origin}/#organization`,
  };
  return [
    "<!doctype html><html><head>",
    `<title>${input.title ?? "Program"}</title>`,
    `<meta property="og:site_name" content="${input.publisher}">`,
    ...(publishedAt ? [`<meta property="article:published_time" content="${publishedAt}">`] : []),
    `<link rel="canonical" href="${input.url}">`,
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Program",
      name: input.title ?? "Program",
      ...(publishedAt ? { datePublished: publishedAt } : {}),
      publisher: organization,
    })}</script>`,
    "</head><body>",
    input.text ?? "<p>The programme is open to applicants.</p>",
    `<footer>© ${input.publisher}. Registered charity.</footer>`,
    "</body></html>",
  ].join("");
}

/** The publication signals a real fetch of a self-declaring page would yield. */
export function pagePublicationSignals(input) {
  return extractPagePublicationSignals({
    html: input.html ?? declaringPageHtml(input),
    host: new URL(input.url).hostname,
    canonicalUrl: canonicalizeSourceUrl(input.url),
    now: input.now,
  });
}

/** A page that publishes nothing about itself: no metadata, no identity, no date. */
export function silentPageHtml(input) {
  return `<!doctype html><html><head><title>${input.title ?? "Program"}</title></head><body>${
    input.text ?? "<p>The programme is open to applicants.</p>"
  }</body></html>`;
}
