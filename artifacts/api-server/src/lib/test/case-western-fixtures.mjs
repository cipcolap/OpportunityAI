import { NOW } from "./discovery-fixtures.mjs";

/**
 * Fixtures for the operator approval of one university host.
 *
 * Two kinds of page are built here and they are not the same evidence. The
 * `LIVE_*` values are what a real Case Western page actually served on the day
 * recorded in `docs/P0_5_CWRU_DISCOVERY_REPORT.md`, kept byte for byte so a test
 * can replay it and assert what the shipped policy does with it. `caseServedPageHtml`
 * then constructs the conditions a live page did not meet, which is how the
 * mechanism itself gets proved without claiming the university serves them.
 */
export const CWRU_HOST = "case.edu";
export const CWRU_ORGANIZER = "Case Western Reserve University";
export const CWRU_APPROVAL = `${CWRU_HOST}=${CWRU_ORGANIZER}`;

/** The `og:site_name` the live SURP page served, byte for byte. */
export const LIVE_SURP_SITE_NAME = "Pharmacology | School of Medicine | Case Western Reserve University";
/** The `og:site_name` the live CanSUR page served, byte for byte. */
export const LIVE_CANSUR_SITE_NAME = "Case Comprehensive Cancer Center | School of Medicine | Case Western Reserve University";
/** The `<title>` the live SURP page served. */
export const LIVE_SURP_TITLE = `Summer Undergraduate Research Program (SURP) | Pharmacology | School of Medicine | ${CWRU_ORGANIZER}`;
/** The `<title>` the live CanSUR page served. */
export const LIVE_CANSUR_TITLE = "Cancer-focused Summer Undergraduate Research (CanSUR) | Case Comprehensive Cancer Center";
/**
 * Every character the pre-fix reader kept of the live SURP page: the skip link
 * and the site header. The program prose was in the served HTML all along — the
 * reader deleted it by matching the class token `sidebar` inside `pre-sidebar` —
 * so this is the before-picture, and **C10** replays the captured bytes to show
 * the after-picture.
 */
export const LIVE_SURP_TEXT = "Skip to main content\n\nGo to case.edu\n\nSchool of Medicine\n\nPharmacology";
/** Every character the pre-fix reader kept of the live CanSUR page. */
export const LIVE_CANSUR_TEXT = "The CanSUR Program supports 32 undergraduates for a 10-week period from June through August to work in labs with Case Comprehensive Cancer Center (Case CCC) researchers at Case Western Reserve University in Cleveland, Ohio. Students receive a $5,000 stipend for the program, and housing and travel allowances are available for select appointees.";
/** The `article:published_time` each live page declared, exactly as served. */
export const LIVE_SURP_PUBLISHED_AT_DECLARED = "2026-10-26T16:35:55-04:00";
export const LIVE_CANSUR_PUBLISHED_AT_DECLARED = "2026-11-02T13:44:35-05:00";
/** The same two instants, as the reader normalizes them. */
export const LIVE_SURP_PUBLISHED_AT = new Date("2026-10-26T20:35:55Z");
export const LIVE_CANSUR_PUBLISHED_AT = new Date("2026-11-02T18:44:35Z");
/** A sponsor named on a Case page: never the organizer the operator approved. */
export const ASPET = "American Society for Pharmacology and Experimental Therapeutics";

/** The two pages the live checks fetched, at the exact URLs they were served from. */
export const LIVE_SURP_URL = "https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program";
export const LIVE_CANSUR_URL = "https://case.edu/cancer/training-education/cansur";

/**
 * P0.5.2 §1 — the one publisher alias the operator approved on 2026-11-05: the
 * Department of Pharmacology's own publications, on the exact host `case.edu`,
 * resolving to the university the host record already names. It is a narrowing of
 * that record and nothing else, and it is deliberately a single entry: CanSUR, the
 * cancer center, University Hospitals and the Cleveland Clinic are not in it.
 */
export const CWRU_SURP_ALIAS = {
  host: CWRU_HOST,
  declaredPublisher: LIVE_SURP_SITE_NAME,
  canonicalOrganizer: CWRU_ORGANIZER,
  scope: "Publications of the Department of Pharmacology, School of Medicine, on the exact host case.edu",
};
/** The same single record in the format the environment carries it in. */
export const CWRU_ALIAS_LIST = JSON.stringify([CWRU_SURP_ALIAS]);

/**
 * P0.5.3 §1 — the operator's ownership confirmation, granted 2026-11-06 for one
 * page. The alias above answers "is this publisher name the university's?"; this
 * answers "does this page belong to the university?", which the SURP page cannot
 * answer for itself because its JSON-LD organization node points away from the
 * host it is served from.
 *
 * It is one record naming one canonical URL, and it carries the operator's own
 * account of the approval so the audit trail can say who confirmed what, when,
 * and how far it reaches. CanSUR is deliberately not in it.
 */
export const CWRU_SURP_OWNERSHIP = {
  host: CWRU_HOST,
  canonicalUrl: LIVE_SURP_URL,
  declaredPublisher: LIVE_SURP_SITE_NAME,
  canonicalOrganizer: CWRU_ORGANIZER,
  scope: "One page: the SURP program page at this exact canonical URL. No other Pharmacology page, "
    + "no other CWRU unit, not the Cancer Center, CanSUR, University Hospitals or the Cleveland Clinic.",
  rationale: "The operator confirmed that the Department of Pharmacology name this page declares represents "
    + "Case Western Reserve University, the organizer the case.edu host record already names.",
  appliedAt: "2026-11-06T00:00:00Z",
  approvalSource: "Operator brief P0.5.3 §1, granted 2026-11-06",
  policyVersion: "operator-ownership-v1",
};
/** The same single record in the format the environment carries it in. */
export const CWRU_OWNERSHIP_LIST = JSON.stringify([CWRU_SURP_OWNERSHIP]);

/**
 * Markup shaped like what Case Western actually serves: a breadcrumb
 * `og:site_name`, a Drupal `article:published_time`, a self canonical link and a
 * JSON-LD Organization node. `hostBound` decides whether that node points back at
 * the served host, which is the difference between a page naming an organization
 * and a page binding its identity to this site.
 */
export function caseServedPageHtml(input) {
  const origin = new URL(input.url).origin;
  return [
    "<!doctype html><html lang=\"en\"><head>",
    `<title>${input.title}</title>`,
    `<meta property="og:site_name" content="${input.siteName}">`,
    ...(input.publishedAt ? [`<meta property="article:published_time" content="${input.publishedAt}">`] : []),
    `<link rel="canonical" href="${input.url}">`,
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "CollegeOrUniversity",
      name: input.jsonLdName ?? input.siteName,
      ...(input.hostBound
        ? { url: `${origin}/`, "@id": `${origin}/#organization` }
        : { url: "https://example.edu/", "@id": "https://example.edu/#organization" }),
    })}</script>`,
    "</head><body>",
    `<div class="region region-content"><p>${input.text}</p></div>`,
    "<footer>&copy; Trustees of Case Western Reserve University. All rights reserved.</footer>",
    "</body></html>",
  ].join("");
}

/**
 * Prose long enough that a real sentence, not the skip link, is what the reader
 * keeps. The closing-date sentence is phrased the way the shipped
 * `DEADLINE_PATTERN` can read it; a live Case page that wraps the year between
 * the verb and the date is not, which is recorded in the discovery report.
 */
export function caseProgramText(title, suffix) {
  const year = NOW.getUTCFullYear() + 1;
  return [
    `${title} supports undergraduates for a 10-week period during the summer.`,
    `Applications close on January 15, ${year}.`,
    "Students receive a $5,000 stipend for the program, and housing allowances are available for select appointees.",
    `PROSE_MARKER_${suffix} appears in the prose of the page a reader actually sees.`,
    "The department has run this program for nearly forty years with partner institutions across the region.".repeat(4),
  ].join(" ");
}
