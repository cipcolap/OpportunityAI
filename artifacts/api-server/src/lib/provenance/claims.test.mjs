import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAIM_EXTRACTOR_VERSION,
  extractDeterministicClaims,
  isFactKey,
  normalizeByRule,
  normalizeIsoDate,
  validateClaimCandidate,
} from "./claims.ts";

const observedAt = new Date("2026-10-31T00:00:00Z");

function candidate(overrides = {}) {
  return {
    factKey: "deadline",
    originalValue: "31 October 2026",
    normalizedValue: "2026-10-31",
    quote: "Applications close on 31 October 2026.",
    locator: { paragraph: 0, charStart: 0, charEnd: 38, selector: "text_span" },
    claimStatus: "stated",
    confidence: 0.7,
    extractionMethod: "deterministic_rule",
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
    normalizationRule: "iso-date-v1",
    observedAt,
    extractedAt: observedAt,
    ...overrides,
  };
}

const documentText = "Applications close on 31 October 2026. The fellowship is free of charge.";

test("the fact vocabulary is closed", () => {
  assert.equal(isFactKey("deadline"), true);
  assert.equal(isFactKey("requirements.transcript"), true);
  assert.equal(isFactKey("made.up"), false);
  assert.equal(isFactKey("requirements."), false);
});

test("a verbatim quote and a covering locator are accepted", () => {
  const result = validateClaimCandidate(candidate(), { documentText, currentCycle: true });
  assert.equal(result.status, "accepted");
  const quote = "Applications close on 31 October 2026.";
  const start = documentText.indexOf(quote);
  assert.equal(result.claim.claimStatus, "stated");
  assert.equal(result.claim.normalizedValue, "2026-10-31");
  assert.equal(result.claim.locator.charStart, 0);
  assert.equal(result.claim.locator.charEnd, start + quote.length);
});

test("a paraphrase or invented value is rejected, not normalized silently", () => {
  assert.equal(validateClaimCandidate(
    candidate({ quote: "Applications close on the last day of October 2026." }),
    { documentText, currentCycle: true },
  ).status, "rejected");

  assert.equal(validateClaimCandidate(
    candidate({ originalValue: "30 October 2026", normalizedValue: "2026-10-30" }),
    { documentText, currentCycle: true },
  ).reason, "value_not_in_quote");
});

test("locators must resolve inside the document or structured data", () => {
  assert.equal(validateClaimCandidate(
    candidate({ locator: { paragraph: 0, charStart: 120, charEnd: 160, selector: "text_span" } }),
    { documentText, currentCycle: true },
  ).reason, "locator_invalid");

  assert.equal(validateClaimCandidate(
    candidate({ locator: { selector: "jsonld:offers.price" } }),
    { documentText, currentCycle: true },
  ).reason, "locator_invalid");
});

test("structured data claims are accepted only when the selector resolves", () => {
  const structuredData = { offers: { price: "0", currency: "EUR" } };
  const accepted = validateClaimCandidate({
    factKey: "cost.amount_total",
    originalValue: "0",
    normalizedValue: "0.00",
    quote: null,
    locator: { selector: "jsonld:offers.price" },
    claimStatus: "stated",
    confidence: 0.9,
    extractionMethod: "structured_data",
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
    normalizationRule: "decimal-amount-v1",
    observedAt,
    extractedAt: observedAt,
  }, { documentText, structuredData, currentCycle: true });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.claim.normalizedValue, "0.00");

  const rejected = validateClaimCandidate({
    factKey: "cost.currency",
    originalValue: "USD",
    normalizedValue: "USD",
    quote: null,
    locator: { selector: "jsonld:offers.price" },
    claimStatus: "stated",
    confidence: 0.9,
    extractionMethod: "structured_data",
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
    normalizationRule: "iso-currency-v1",
    observedAt,
    extractedAt: observedAt,
  }, { documentText, structuredData, currentCycle: true });
  assert.equal(rejected.reason, "value_not_in_quote");
});

test("normalized values must be reproducible from the original value", () => {
  assert.equal(validateClaimCandidate(
    candidate({ normalizedValue: "2027-10-31" }),
    { documentText, currentCycle: true },
  ).reason, "normalization_untraceable");

  assert.equal(validateClaimCandidate(
    candidate({ factKey: "cost.amount_total", normalizedValue: "2026.00", normalizationRule: "decimal-amount-v1", originalValue: "31 October 2026" }),
    { documentText, currentCycle: true },
  ).reason, "normalization_untraceable");
});

test("ambiguous claims carry no normalized value", () => {
  const ambiguousText = `${documentText} Applications close in Spring 2026.`;
  const quote = "Applications close in Spring 2026.";
  const start = ambiguousText.indexOf(quote);
  assert.equal(validateClaimCandidate(
    candidate({
      originalValue: "Spring 2026",
      normalizedValue: "2026-03-01",
      quote,
      locator: { paragraph: 1, charStart: start, charEnd: start + quote.length, selector: "text_span" },
      claimStatus: "ambiguous",
      normalizationRule: "iso-date-v1",
    }),
    { documentText: ambiguousText, currentCycle: true },
  ).reason, "normalization_untraceable");
});

test("time-sensitive facts from an unknown cycle become ambiguous", () => {
  const result = validateClaimCandidate(candidate(), { documentText, currentCycle: "unknown" });
  assert.equal(result.status, "ambiguous");
  assert.equal(result.reason, "out_of_cycle");
  assert.equal(result.claim.claimStatus, "ambiguous");
  assert.equal(result.claim.normalizedValue, null);
});

test("unsupported fact keys and schemas are rejected", () => {
  assert.equal(validateClaimCandidate(
    candidate({ factKey: "deadline.probability" }),
    { documentText, currentCycle: true },
  ).reason, "unsupported_fact_key");

  assert.equal(validateClaimCandidate(
    candidate({ confidence: 1.4 }),
    { documentText, currentCycle: true },
  ).reason, "schema_invalid");
});

test("deterministic extraction records explicit facts only", () => {
  const text = [
    "The 2026 Climate Fellowship supports graduate study.",
    "Applications close on 31 October 2026.",
    "The participation fee is €5.000.",
    "Lunch is free of charge.",
  ].join(" ");
  const extracted = extractDeterministicClaims({
    text,
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  const byKey = new Map(extracted.map((claim) => [claim.factKey, claim]));
  assert.equal(byKey.get("deadline").normalizedValue, "2026-10-31");
  assert.equal(byKey.get("deadline").claimStatus, "stated");
  assert.equal(byKey.get("cost.amount_total").normalizedValue, "5000.00");
  assert.equal(byKey.get("cost.amount_total").currency, "EUR");
  assert.equal(byKey.get("cost.is_free").normalizedValue, "true");
  assert.equal(byKey.get("description").normalizedValue, "The 2026 Climate Fellowship supports graduate study.");

  for (const claim of extracted) {
    const validation = validateClaimCandidate(claim, { documentText: text, currentCycle: true });
    assert.equal(validation.status, "accepted", `${claim.factKey}: ${validation.reason ?? ""}`);
  }
});

test("extraction never invents a deadline from a season", () => {
  const text = "This programme runs in Spring 2026 and welcomes applications.";
  const extracted = extractDeterministicClaims({
    text,
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  const deadline = extracted.find((claim) => claim.factKey === "deadline");
  assert.equal(deadline, undefined);
});

test("application URLs need the literal URL in the page text", () => {
  const links = [{ title: "Apply now", url: "https://example.org/apply?utm_source=news" }];
  const withoutText = extractDeterministicClaims({
    text: "Apply through the official portal.",
    retrievedAt: observedAt,
    links,
  });
  assert.equal(withoutText.some((claim) => claim.factKey === "application.url"), false);

  const text = "Submit your application at https://example.org/apply?utm_source=news before the deadline.";
  const withText = extractDeterministicClaims({ text, retrievedAt: observedAt, links });
  const claim = withText.find((item) => item.factKey === "application.url");
  assert.ok(claim);
  const validation = validateClaimCandidate(claim, { documentText: text, currentCycle: true });
  assert.equal(validation.status, "accepted");
  assert.equal(validation.claim.normalizedValue, "https://example.org/apply");
});

test("normalizers handle documented regional formats", () => {
  assert.equal(normalizeIsoDate("31 October 2026"), "2026-10-31");
  assert.equal(normalizeIsoDate("October 31, 2026"), "2026-10-31");
  assert.equal(normalizeIsoDate("2026/10/31"), "2026-10-31");
  assert.equal(normalizeIsoDate("31 February 2026"), null);
  assert.equal(normalizeByRule("decimal-amount-v1", "€5.000"), "5000.00");
  assert.equal(normalizeByRule("decimal-amount-v1", "5,000.50"), "5000.50");
  assert.equal(normalizeByRule("iso-currency-v1", "€"), "EUR");
  assert.equal(normalizeByRule("explicit-boolean-v1", "no fee"), "true");
  assert.equal(normalizeByRule("location-mode-v1", "on campus"), "on_site");
});

/**
 * P0.5.2 §2 — the date phrasings the live Case Western pages actually use. Every
 * one of these was read as no deadline at all before the repair: the sentence
 * splitter cut "Jan. 15th" in half at the abbreviation, and the deadline rule
 * knew neither "open until" nor an acceptance range.
 */
const DEADLINE_PHRASINGS = [
  "Application Deadline Jan. 15th, 2027.",
  "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027.",
  "Applications for 2027 are open until January 15, 2027.",
  "Apply by January 15, 2027.",
  "Application closes January 15, 2027.",
];

function onlyDeadline(text) {
  const extracted = extractDeterministicClaims({
    text,
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  return { extracted, deadlines: extracted.filter((claim) => claim.factKey === "deadline") };
}

test("every phrasing the live pages use yields the same stated deadline", () => {
  for (const text of DEADLINE_PHRASINGS) {
    const { deadlines } = onlyDeadline(text);
    assert.equal(deadlines.length, 1, text);
    assert.equal(deadlines[0].normalizedValue, "2027-01-15", text);
    assert.equal(deadlines[0].claimStatus, "stated", text);
    assert.equal(deadlines[0].extractionMethod, "deterministic_rule", text);
    assert.equal(deadlines[0].extractorVersion, CLAIM_EXTRACTOR_VERSION, text);
    assert.ok(text.includes(deadlines[0].quote), "the quote is a real span of the page");
    assert.equal(
      text.slice(deadlines[0].locator.charStart, deadlines[0].locator.charEnd),
      deadlines[0].quote,
      "the locator covers the quote it carries",
    );
    const validation = validateClaimCandidate(deadlines[0], { documentText: text, currentCycle: true });
    assert.equal(validation.status, "accepted", `${text}: ${validation.reason ?? ""}`);
  }
});

test("an acceptance range is due on its last day, never on its first", () => {
  const { deadlines } = onlyDeadline(DEADLINE_PHRASINGS[1]);
  assert.equal(deadlines[0].originalValue, "Jan. 15th, 2027", "the closing day, not the opening day");
  assert.equal(deadlines[0].quote, "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027.",
    "and the abbreviation did not cut the statement in two");
  assert.equal(deadlines[0].normalizedValue, "2027-01-15");
});

/**
 * A page states four kinds of date and only one of them has a fact key. The
 * others stay in the prose: an opening day, a programme start or a programme end
 * filed as a deadline would be a wrong fact no later phase can safely undo.
 */
test("only the application deadline is extracted, and the other dates are not mistaken for it", () => {
  const text = [
    "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027.",
    "The program begins May 24th, 2027 and ends July 31th, 2027.",
    "Orientation starts June 1st, 2027.",
  ].join("\n");
  const { extracted, deadlines } = onlyDeadline(text);
  assert.equal(deadlines.length, 1, "one deadline, from the application window");
  assert.equal(deadlines[0].normalizedValue, "2027-01-15");
  assert.equal(deadlines[0].valueJson.role, "application_deadline");
  for (const date of ["2026-11-01", "2027-05-24", "2027-07-31", "2027-06-01"]) {
    assert.equal(
      extracted.filter((claim) => claim.normalizedValue === date).length,
      0,
      `${date} is an opening, start or end date and belongs to no fact key`,
    );
  }
});

test("two different closing dates are reported as ambiguous, not as one deadline", () => {
  const text = "Application deadline Jan. 15, 2027. Applications close Feb. 2, 2027.";
  const { deadlines } = onlyDeadline(text);
  assert.equal(deadlines.length, 1, "one deadline claim, so one fact is stored");
  assert.equal(deadlines[0].claimStatus, "ambiguous");
  assert.equal(deadlines[0].normalizedValue, null, "a contested date is never normalized into a fact");
  assert.deepEqual(deadlines[0].valueJson.candidates, ["Jan. 15, 2027", "Feb. 2, 2027"]);
  const validation = validateClaimCandidate(deadlines[0], { documentText: text, currentCycle: true });
  assert.equal(validation.status, "accepted");
  assert.equal(validation.claim.claimStatus, "ambiguous");
});

test("a date that cannot be pinned to a day states no confirmed deadline", () => {
  const { deadlines } = onlyDeadline("Applications are accepted until Summer 2027.");
  assert.equal(deadlines.length, 1);
  assert.equal(deadlines[0].claimStatus, "ambiguous");
  assert.equal(deadlines[0].normalizedValue, null);
});

test("no deadline is invented when the page states no date", () => {
  const { deadlines } = onlyDeadline("The program supports undergraduates each summer.");
  assert.equal(deadlines.length, 0);
});

test("abbreviations normalize only when a month stands there", () => {
  assert.equal(normalizeIsoDate("Jan. 15th, 2027"), "2027-01-15");
  assert.equal(normalizeIsoDate("Sept. 2nd, 2026"), "2026-09-02");
  assert.equal(normalizeIsoDate("15 Jan. 2027"), "2027-01-15");
  assert.equal(normalizeIsoDate("Foo. 15th, 2027"), null, "a made-up month names no date");
  assert.equal(normalizeIsoDate("Jan. 32, 2027"), null, "and a day that month does not have is no date");
});

/**
 * P0.5.2 §6 — money moving to a participant is not a cost. A `cost.*` fact is
 * read only where the page names a fee, and a funding word in the same statement
 * vetoes it, because this schema has no funding amount and a stipend filed as a
 * price is a fact no later phase can safely correct.
 */
test("a stipend is never filed as a cost", () => {
  const text = [
    "The CanSUR program supports 32 undergraduates for a 10-week period.",
    "Receive a $5,000 stipend for participating in the program.",
    "Students also receive a housing allowance and travel funds.",
  ].join(" ");
  const extracted = extractDeterministicClaims({ text, retrievedAt: observedAt, extractorVersion: CLAIM_EXTRACTOR_VERSION });
  assert.equal(extracted.filter((claim) => claim.factKey.startsWith("cost.")).length, 0,
    "the funding sentence produces no cost claim at all");
  assert.ok(text.includes("$5,000"), "and the sentence itself stays the page's own evidence");
});

test("a fee the page names as a fee is still read", () => {
  const text = "The participation fee is €5.000. A $50 application fee is due on January 15, 2027.";
  const extracted = extractDeterministicClaims({ text, retrievedAt: observedAt, extractorVersion: CLAIM_EXTRACTOR_VERSION });
  const cost = extracted.filter((claim) => claim.factKey === "cost.amount_total");
  assert.equal(cost.length, 1);
  assert.equal(cost[0].normalizedValue, "5000.00");
  assert.equal(cost[0].currency, "EUR");
});

test("an amount with no fee named around it states no cost", () => {
  const extracted = extractDeterministicClaims({
    text: "The department runs 12 labs and 4 core facilities.",
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  assert.equal(extracted.some((claim) => claim.factKey.startsWith("cost.")), false);
});

/** P0.5.2 §3 — eligibility and requirements, on the existing fact keys only. */
test("the audience a page names becomes education and fields", () => {
  const text = "This program is dedicated to rising juniors and seniors who major in biomedical sciences,"
    + " including but not limited to chemistry, biology, biochemistry, biomedical engineering, and others.";
  const extracted = extractDeterministicClaims({ text, retrievedAt: observedAt, extractorVersion: CLAIM_EXTRACTOR_VERSION });
  const byKey = new Map(extracted.map((claim) => [claim.factKey, claim]));
  assert.equal(byKey.get("eligibility.education").normalizedValue, "rising juniors and seniors");
  assert.equal(byKey.get("eligibility.fields").normalizedValue, "biomedical sciences",
    "the illustrative list the page opens with `including but not limited to` is not read as a closed set");
  for (const claim of [byKey.get("eligibility.education"), byKey.get("eligibility.fields")]) {
    assert.equal(claim.claimStatus, "stated");
    assert.equal(validateClaimCandidate(claim, { documentText: text, currentCycle: true }).status, "accepted");
  }
});

test("what a program is for is not who it is for", () => {
  const extracted = extractDeterministicClaims({
    text: "For nearly 40 years, the Department has sponsored a program designed to introduce college students"
      + " to basic laboratory research.",
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  assert.equal(extracted.some((claim) => claim.factKey.startsWith("eligibility.")), false,
    "a purpose clause names no eligibility value");
});

test("countries and languages are never guessed", () => {
  const extracted = extractDeterministicClaims({
    text: "Applicants from any country may apply and materials are in English only. Applications close Jan. 15, 2027.",
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  assert.equal(
    extracted.some((claim) => /^(?:eligibility\.countries|eligibility\.languages)$/.test(claim.factKey)),
    false,
    "no deterministic rule claims a country or language list",
  );
});

test("a requirements list becomes its own keys, one item at a time", () => {
  const text = [
    "Two reference letters need to be sent directly to the department.",
    "Transcripts must be mailed to:",
    "1400 Examples Ave, Cleveland, OH.",
    "A copy of your transcripts",
    "Responses to three application essay questions",
    "Due to National Institutes of Health (NIH) guidelines, applicants must be:",
    "U.S. citizens, or",
    "Permanent residents of the United States",
  ].join("\n");
  const extracted = extractDeterministicClaims({ text, retrievedAt: observedAt, extractorVersion: CLAIM_EXTRACTOR_VERSION });
  const byKey = new Map(extracted.map((claim) => [claim.factKey, claim]));
  assert.equal(byKey.get("requirements.reference-letters").normalizedValue, "Two reference letters");
  assert.equal(byKey.get("requirements.transcripts").normalizedValue, "Transcripts");
  assert.equal(byKey.get("requirements.essay-questions").normalizedValue,
    "Responses to three application essay questions");
  assert.equal(byKey.get("requirements.citizenship").normalizedValue, "U.S. citizens, or Permanent residents",
    "an item the page broke across two lines is quoted as the one item it is");
  for (const claim of extracted) {
    if (!claim.factKey.startsWith("requirements.")) continue;
    assert.match(claim.factKey, /^requirements\.[a-z0-9][a-z0-9-]{0,63}$/);
    const validation = validateClaimCandidate(claim, { documentText: text, currentCycle: true });
    assert.equal(validation.status, "accepted", `${claim.factKey}: ${validation.reason ?? ""}`);
  }
});

test("a topic that mentions a document is not a requirement", () => {
  const extracted = extractDeterministicClaims({
    text: "Students in the lab study transcripts of gene expression during mitosis.",
    retrievedAt: observedAt,
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
  });
  assert.equal(extracted.some((claim) => claim.factKey.startsWith("requirements.")), false);
});

test("extraction stays inside the approved fact vocabulary", () => {
  const text = [
    "This program is dedicated to rising juniors and seniors who major in biomedical sciences.",
    "Applications will be accepted Nov. 1st, 2026 - Jan. 15th, 2027.",
    "The program begins May 24th, 2027 and ends July 31th, 2027.",
    "Two reference letters need to be sent directly to the department.",
    "Receive a $5,000 stipend for participating in the program.",
  ].join("\n");
  const extracted = extractDeterministicClaims({ text, retrievedAt: observedAt, extractorVersion: CLAIM_EXTRACTOR_VERSION });
  assert.ok(extracted.length > 0);
  for (const claim of extracted) assert.equal(isFactKey(claim.factKey), true, claim.factKey);
  assert.deepEqual(
    [...new Set(extracted.map((claim) => claim.factKey))].sort(),
    ["deadline", "description", "eligibility.education", "eligibility.fields", "requirements.reference-letters"],
    "the whole set of keys this page produces, with no new vocabulary",
  );
});
