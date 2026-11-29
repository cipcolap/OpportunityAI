import assert from "node:assert/strict";
import test from "node:test";
import { calculateEligibility } from "./eligibility.ts";

const now = new Date("2026-11-28T00:00:00.000Z");
const profile = {
  age: 20,
  dateOfBirth: null,
  citizenship: "Kazakhstan",
  country: "United States",
  educationLevel: "undergraduate",
  fields: ["Biology"],
  languages: ["English"],
  languageProficiency: [{ language: "English", level: "advanced" }],
  preferredTypes: ["research_program"],
};
const opportunity = {
  ageMin: 18,
  ageMax: null,
  countries: [],
  fields: ["Biology"],
  languages: ["English"],
  type: "research_program",
  eligibilityModel: {
    citizenship: ["Kazakhstan"],
    residenceCountries: ["United States"],
    ageMin: 18,
    ageMax: null,
    educationLevels: ["undergraduate"],
    enrollmentRequired: true,
    gradeLevels: [],
    academicRequirements: [],
    previousExperience: [],
    participationModes: [],
    evidenceIds: ["evidence-1", "evidence-1"],
  },
};

test("eligibility has no percentage and returns insufficient information when requirements are absent", () => {
  const result = calculateEligibility(profile, {
    ...opportunity,
    ageMin: null,
    fields: [],
    languages: [],
    eligibilityModel: { evidenceIds: [] },
  }, now);
  assert.equal(result.eligibility, "insufficient_information");
  assert.equal(result.score, null);
  assert.equal(result.scoreStatus, "insufficient_information");
  assert.ok(result.unknownFactors.includes("Age"));
  assert.ok(result.unknownFactors.includes("Country"));
  assert.deepEqual(result.blockers, []);
});

test("one-sided age limits and distinct citizenship/residence requirements can establish eligibility", () => {
  const result = calculateEligibility(profile, opportunity, now);
  assert.equal(result.eligibility, "eligible");
  assert.equal(result.score, null);
  assert.ok(result.matchedFactors.includes("Age"));
  assert.ok(result.matchedFactors.includes("Country"));
  assert.deepEqual(result.evidenceIds, ["evidence-1"]);
});

test("a secondary-school student is not eligible when current university enrollment is explicitly required", () => {
  const result = calculateEligibility({ ...profile, age: 17, educationLevel: "high_school" }, {
    ...opportunity,
    ageMin: null,
    eligibilityModel: { ...opportunity.eligibilityModel, ageMin: null },
  }, now);
  assert.equal(result.eligibility, "not_eligible");
  assert.ok(result.blockers.some((item) => item.includes("university enrollment")));
  assert.ok(result.mismatchedFactors.includes("Enrollment"));
});

test("citizenship and residence are checked independently", () => {
  const result = calculateEligibility({ ...profile, citizenship: "Russia" }, opportunity, now);
  assert.equal(result.eligibility, "not_eligible");
  assert.ok(result.blockers.some((item) => item.includes("citizenship")));
});

test("ambiguous legacy country lists do not create a hard blocker", () => {
  const result = calculateEligibility({ ...profile, citizenship: "Russia", country: "France" }, {
    ...opportunity,
    ageMin: null,
    countries: ["Japan"],
    eligibilityModel: { evidenceIds: [] },
  }, now);
  assert.equal(result.eligibility, "insufficient_information");
  assert.ok(result.unknownFactors.includes("Country"));
  assert.deepEqual(result.blockers, []);
});

test("date of birth supplies age when the optional age field is absent", () => {
  const result = calculateEligibility({ ...profile, age: null, dateOfBirth: "2006-11-29" }, opportunity, now);
  assert.equal(result.eligibility, "eligible");
  assert.ok(result.matchedFactors.includes("Age"));
});

test("missing profile language is unknown rather than a mismatch", () => {
  const result = calculateEligibility({ ...profile, languages: [], languageProficiency: [] }, opportunity, now);
  assert.ok(result.unknownFactors.includes("Language"));
  assert.equal(result.mismatchedFactors.includes("Language"), false);
});
