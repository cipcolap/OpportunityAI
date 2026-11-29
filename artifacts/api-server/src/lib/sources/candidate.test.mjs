import assert from "node:assert/strict";
import test from "node:test";
import { candidateRetrievalMethod, inferOpportunityType, normalizeCandidate } from "./candidate.ts";

function raw(overrides = {}) {
  return {
    title: "  Global   Climate Fellowship  ",
    url: "https://example.org/fellowship?utm_source=newsletter&b=2&a=1",
    snippet: "A funded fellowship for students.",
    domain: "example.org",
    sourceKey: "tavily",
    rawMetadata: { retrievalMethod: "web_search" },
    ...overrides,
  };
}

test("candidates are normalized without inventing fields", () => {
  const normalized = normalizeCandidate(raw());
  assert.equal(normalized.title, "Global Climate Fellowship");
  assert.equal(normalized.type, "fellowship");
  assert.equal(normalized.canonicalUrl, "https://example.org/fellowship?a=1&b=2");
  assert.equal(normalized.url, "https://example.org/fellowship?utm_source=newsletter&b=2&a=1");
  assert.equal(normalized.domain, "example.org");
  assert.equal(normalized.sourceKey, "tavily");
});

test("candidate status is not implied by normalization", () => {
  const normalized = normalizeCandidate(raw());
  assert.equal("status" in normalized, false);
  assert.equal("eligibility" in normalized, false);
  assert.equal("deadline" in normalized, false);
});

test("invalid candidates are rejected instead of guessed", () => {
  assert.equal(normalizeCandidate(raw({ title: "   " })), null);
  assert.equal(normalizeCandidate(raw({ url: "javascript:alert(1)" })), null);
  assert.equal(normalizeCandidate(raw({ url: "not a url" })), null);
});

test("type inference stays conservative", () => {
  assert.equal(inferOpportunityType("Summer research internship"), "internship");
  assert.equal(inferOpportunityType("Ocean grant for early researchers"), "grant");
  assert.equal(inferOpportunityType("Community meetup"), "other");
  assert.equal(normalizeCandidate(raw({ sourceKey: "ted" })).type, "procurement");
});

test("persistence keeps explicit official retrieval provenance", () => {
  assert.equal(candidateRetrievalMethod({ discoveredFromDirectory: true, retrievalMethod: "official_rss" }), "directory_link");
  assert.equal(candidateRetrievalMethod({ retrievalMethod: "official_api" }), "official_api");
  assert.equal(candidateRetrievalMethod({ retrievalMethod: "official_rss" }), "official_rss");
  assert.equal(candidateRetrievalMethod({ retrievalMethod: "approved_page" }), "approved_page");
  assert.equal(candidateRetrievalMethod({ retrievalMethod: "web_search" }), "web_search");
  assert.equal(candidateRetrievalMethod({ retrievalMethod: "unknown" }), "web_search");
});
