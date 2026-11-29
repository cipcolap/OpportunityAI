import assert from "node:assert/strict";
import test from "node:test";

/**
 * `@workspace/db` builds its pool at import time and the projection module sits
 * behind it, so a placeholder on a closed port is required. Nothing here opens a
 * connection: any accidental query would fail rather than reach a database.
 */
process.env.DATABASE_URL = "postgres://nobody:nobody@127.0.0.1:1/opportunityai_unit_placeholder";

const {
  FACT_KEYS, isFactKey, isCurrentFactKey, validateClaimCandidate, CLAIM_EXTRACTOR_VERSION,
} = await import("./claims.ts");
const { evaluateFactAuthority, authorityRank } = await import("./authority.ts");
const {
  PROJECTED_FACT_KEY_LIST, ELIGIBILITY_FACT_KEY_LIST, NON_PROJECTED_FACT_KEYS,
} = await import("./fact-projection.ts");

const ALL_FACT_KEYS = [...FACT_KEYS];
const CYCLE_VALUES = [false, "unknown"];

test("every projected fact key is a key the claim contract can actually store", () => {
  assert.ok(PROJECTED_FACT_KEY_LIST.length > 0, "the projection maps at least one fact");
  assert.deepEqual(
    PROJECTED_FACT_KEY_LIST.filter((factKey) => !isFactKey(factKey)),
    [],
    "the projection invents no fact key",
  );
  assert.equal(
    new Set(PROJECTED_FACT_KEY_LIST).size,
    PROJECTED_FACT_KEY_LIST.length,
    "no fact key is mapped twice",
  );
});

test("the claim contract is fully accounted for, mapped or refused with a reason", () => {
  const unprojected = Object.keys(NON_PROJECTED_FACT_KEYS);
  assert.deepEqual(
    PROJECTED_FACT_KEY_LIST.filter((factKey) => FACT_KEYS.has(factKey) && unprojected.includes(factKey)),
    [],
    "a fact key is never both mapped and refused",
  );
  assert.deepEqual(
    ALL_FACT_KEYS.filter((factKey) => !PROJECTED_FACT_KEY_LIST.includes(factKey) && !unprojected.includes(factKey)),
    [],
    "no fact key is silently unmapped",
  );
  assert.equal(
    PROJECTED_FACT_KEY_LIST.filter((factKey) => FACT_KEYS.has(factKey)).length + unprojected.length,
    FACT_KEYS.size,
    "mapped and refused together cover the contract exactly",
  );
  for (const [factKey, reason] of Object.entries(NON_PROJECTED_FACT_KEYS)) {
    assert.ok(reason?.trim().length > 20, `${factKey} needs a stated reason`);
  }
});

test("the fields ingestion owns are never rewritten from a claim", () => {
  for (const factKey of ["description", "official.url", "organizer.name"]) {
    assert.equal(
      PROJECTED_FACT_KEY_LIST.includes(factKey),
      false,
      `${factKey} stays out of the projection`,
    );
  }
});

test("time-sensitivity has one definition, shared by validation and authority", () => {
  for (const factKey of ALL_FACT_KEYS) {
    for (const currentCycle of CYCLE_VALUES) {
      const evaluation = evaluateFactAuthority({
        authority: "third_party_structured",
        factKey,
        factExplicitlySupported: true,
        currentCycle,
      });
      assert.equal(
        evaluation.ruleId === "out_of_cycle",
        isCurrentFactKey(factKey),
        `${factKey} is classified the same way by isCurrentFactKey and evaluateFactAuthority`,
      );
    }
  }
  assert.equal(isCurrentFactKey("deadline"), true);
  assert.equal(isCurrentFactKey("cost.is_free"), true);
  assert.equal(isCurrentFactKey("application.url"), true);
  assert.equal(isCurrentFactKey("eligibility.countries"), false);
});

test("an unsupported fact has no authority at any tier", () => {
  for (const tier of ["official_primary", "official_secondary", "third_party_structured", "unknown"]) {
    const evaluation = evaluateFactAuthority({
      authority: tier,
      factKey: "deadline",
      factExplicitlySupported: false,
      currentCycle: true,
    });
    assert.equal(evaluation.ruleId, "fact_not_supported");
    assert.equal(evaluation.authority, "unknown", `${tier} cannot vouch for a fact it does not state`);
    assert.equal(authorityRank(evaluation.authority), 0);
  }
});

test("the eligibility keys that set the status are a subset of the keys written", () => {
  assert.deepEqual(
    ELIGIBILITY_FACT_KEY_LIST.filter((factKey) => !PROJECTED_FACT_KEY_LIST.includes(factKey)),
    [],
    "no eligibility fact decides a status the projection never wrote",
  );
  assert.ok(ELIGIBILITY_FACT_KEY_LIST.includes("eligibility.countries"));
});

test("validation and the projection refuse an out-of-cycle fact the same way", () => {
  const deadlineText = "Applications close on 31 October 2026.";
  const countriesText = "Open to applicants from Indonesia and Vietnam.";
  const candidate = (factKey, originalValue, normalizedValue, normalizationRule, quote) => ({
    factKey,
    originalValue,
    normalizedValue,
    valueText: originalValue,
    quote,
    locator: { paragraph: 0, charStart: 0, charEnd: quote.length, selector: "text_span" },
    claimStatus: "stated",
    confidence: 0.7,
    extractionMethod: "deterministic_rule",
    extractorVersion: CLAIM_EXTRACTOR_VERSION,
    normalizationRule,
    observedAt: new Date("2026-10-31T10:00:00Z"),
    extractedAt: new Date("2026-10-31T10:00:00Z"),
    lastConfirmedAt: new Date("2026-10-31T10:00:00Z"),
  });

  const outOfCycle = validateClaimCandidate(
    candidate("deadline", "31 October 2026", "2026-10-31", "iso-date-v1", deadlineText),
    { documentText: deadlineText, currentCycle: "unknown" },
  );
  assert.equal(outOfCycle.status, "ambiguous");
  assert.equal(outOfCycle.reason, "out_of_cycle");
  assert.equal(outOfCycle.claim.normalizedValue, null, "an expired value is not carried forward");

  const inCycle = validateClaimCandidate(
    candidate("deadline", "31 October 2026", "2026-10-31", "iso-date-v1", deadlineText),
    { documentText: deadlineText, currentCycle: true },
  );
  assert.equal(inCycle.status, "accepted");

  const timeless = validateClaimCandidate(
    candidate("eligibility.countries", "Indonesia and Vietnam", "indonesia,vietnam", "lowercase-list-v1", countriesText),
    { documentText: countriesText, currentCycle: "unknown" },
  );
  assert.equal(timeless.status, "accepted", "a fact that does not expire survives an unknown cycle");
});
