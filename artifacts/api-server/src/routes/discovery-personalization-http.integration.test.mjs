import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../lib/test-db-guard.mjs";
import { startApi } from "../lib/test/http-api.mjs";
import { cleanup, seedUser } from "../lib/test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const zodModule = await import("@workspace/api-zod");
  return Object.assign({}, dbModule, zodModule);
}

async function seedOpportunity(m, suffix, key, overrides = {}) {
  const opportunityId = `personalized-${key}-${suffix}`;
  const sourceId = `personalized-source-${key}-${suffix}`;
  await m.db.insert(m.opportunitiesTable).values({
    id: opportunityId,
    slug: opportunityId,
    title: `${key} ${suffix}`,
    type: "fellowship",
    description: "Personalization fixture.",
    organizerName: "Example Foundation",
    officialUrl: `https://example.org/${suffix}/${key}`,
    countries: ["Kazakhstan"],
    fields: ["Biology"],
    languages: ["English"],
    deadline: new Date("2027-01-15T18:59:59.000Z"),
    deadlineType: "application",
    isFree: true,
    eligibilityStatus: "unknown",
    availabilityStatus: "OPEN_NOW",
    ...overrides,
  });
  await m.db.insert(m.opportunitySourcesTable).values({
    id: sourceId,
    opportunityId,
    url: `https://example.org/${suffix}/${key}/source`,
    title: "Official fixture source",
    domain: "example.org",
    sourceType: "official_website",
    authority: "official_primary",
    reusePolicy: "link_only",
    visibility: "public",
    isActive: true,
    retrievedAt: new Date("2026-11-28T08:00:00.000Z"),
  });
  return opportunityId;
}

test("Discovery deadline and recommended sorting use real profile criteria without percentage scores", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "personalized", suffix);
  const prefix = `PERSONALIZED_${suffix}`;
  const opportunityIds = [];
  try {
    const profile = await api.request("PUT", "/profile", {
      userId,
      body: {
        displayName: "Personalized Tester",
        age: 22,
        citizenship: "Kazakhstan",
        country: "Kazakhstan",
        educationLevel: "high school",
        fields: ["Biology"],
        careerInterests: ["Research"],
        skills: ["Python"],
        languages: ["English"],
        goals: ["Research experience"],
        preferredTypes: ["fellowship"],
        preferredCountries: ["Kazakhstan"],
        participationPreference: "offline",
        budgetPreference: "free only",
        deadlinePreference: "within 30 days",
        timezone: "Asia/Almaty",
      },
    });
    assert.equal(profile.status, 200, profile.text);

    const add = async (key, overrides) => {
      const id = await seedOpportunity(m, suffix, key, {
        title: `${prefix} ${key}`,
        ...overrides,
      });
      opportunityIds.push(id);
      return id;
    };

    const eligible = await add("eligible", {
      ageMin: 18,
      ageMax: 30,
      deadline: new Date("2027-01-15T18:59:59.000Z"),
      eligibilityModel: {
        ageMin: 18,
        ageMax: 30,
        citizenship: ["Kazakhstan"],
        residenceCountries: ["Kazakhstan"],
        educationLevels: ["high school"],
        enrollmentRequired: false,
        participationModes: ["offline"],
        evidenceIds: [],
      },
    });
    const ageMismatch = await add("age-mismatch", {
      ageMin: 30,
      deadline: new Date("2027-01-01T18:59:59.000Z"),
      eligibilityModel: { ageMin: 30, enrollmentRequired: false, evidenceIds: [] },
    });
    const enrollmentMismatch = await add("enrollment-mismatch", {
      deadline: new Date("2026-12-01T18:59:59.000Z"),
      eligibilityModel: {
        ageMin: 18,
        citizenship: ["Kazakhstan"],
        residenceCountries: ["Kazakhstan"],
        educationLevels: ["university"],
        enrollmentRequired: true,
        evidenceIds: [],
      },
    });
    const unknown = await add("unknown", {
      deadline: null,
      countries: [],
      fields: ["Biology"],
      eligibilityModel: { evidenceIds: [] },
    });

    const deadlineResponse = await api.request("GET", `/opportunities?limit=20&q=${encodeURIComponent(prefix)}&sort=deadline`, { userId });
    assert.equal(deadlineResponse.status, 200, deadlineResponse.text);
    m.ListOpportunitiesResponse.parse(deadlineResponse.json);
    assert.deepEqual(deadlineResponse.json.items.map((item) => item.id), [enrollmentMismatch, ageMismatch, eligible, unknown]);

    const recommendedResponse = await api.request("GET", `/opportunities?limit=20&q=${encodeURIComponent(prefix)}&sort=recommended`, { userId });
    assert.equal(recommendedResponse.status, 200, recommendedResponse.text);
    m.ListOpportunitiesResponse.parse(recommendedResponse.json);
    const recommendedIds = recommendedResponse.json.items.map((item) => item.id);
    assert.equal(recommendedIds[0], eligible, "the fully evaluated matching opportunity ranks first");
    assert.equal(recommendedIds.indexOf(unknown) > recommendedIds.indexOf(eligible), true, "unknown eligibility ranks below a known match");
    assert.equal(recommendedIds.indexOf(unknown) < recommendedIds.indexOf(ageMismatch), true, "hard mismatches rank last");
    assert.equal(recommendedIds.indexOf(unknown) < recommendedIds.indexOf(enrollmentMismatch), true, "hard mismatches rank last");
    assert.equal(recommendedResponse.json.items.every((item) => item.match.score === null), true);
    assert.equal(recommendedResponse.json.items.find((item) => item.id === eligible).match.eligibility, "eligible");
    assert.equal(recommendedResponse.json.items.find((item) => item.id === ageMismatch).match.eligibility, "not_eligible");
    assert.equal(recommendedResponse.json.items.find((item) => item.id === enrollmentMismatch).match.eligibility, "not_eligible");
    assert.equal(recommendedResponse.json.items.find((item) => item.id === unknown).match.eligibility, "insufficient_information");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, userIds: [userId] });
  }
});

test("Discovery recommended sorting uses exact structured career interests and goals without changing eligibility", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "personalizedinterests", suffix);
  const prefix = `INTERESTS_${suffix}`;
  const opportunityIds = [];
  try {
    const profile = await api.request("PUT", "/profile", {
      userId,
      body: {
        displayName: "Interest Tester",
        age: 22,
        citizenship: "Kazakhstan",
        country: "Kazakhstan",
        educationLevel: "high school",
        fields: [],
        careerInterests: ["Research"],
        skills: [],
        languages: [],
        goals: ["Research experience"],
        preferredTypes: [],
        preferredCountries: [],
        participationPreference: "no_preference",
        fundingPreference: "no_preference",
        budgetPreference: "No preference",
        deadlinePreference: "flexible",
        timezone: "Asia/Almaty",
      },
    });
    assert.equal(profile.status, 200, profile.text);

    const add = async (key, fields) => {
      const id = await seedOpportunity(m, suffix, key, {
        title: `${prefix} ${key}`,
        fields,
        countries: [],
        eligibilityModel: { evidenceIds: [] },
      });
      opportunityIds.push(id);
      return id;
    };
    const baseline = await add("baseline", ["Biology"]);
    const interest = await add("interest", ["Biology", "Research"]);
    const goal = await add("goal", ["Biology", "Research experience"]);
    const both = await add("both", ["Biology", "Research", "Research experience"]);

    const response = await api.request("GET", `/opportunities?limit=20&q=${encodeURIComponent(prefix)}&sort=recommended`, { userId });
    assert.equal(response.status, 200, response.text);
    m.ListOpportunitiesResponse.parse(response.json);
    assert.deepEqual(response.json.items.map((item) => item.id), [both, interest, goal, baseline]);
    assert.equal(response.json.items.every((item) => item.match.score === null), true);
    assert.equal(response.json.items.every((item) => item.match.eligibility === "insufficient_information"), true,
      "preference ordering must not invent eligibility evidence");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, userIds: [userId] });
  }
});

test("Discovery recommended sorting treats funding separately from applicant cost", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "personalizedfunding", suffix);
  const prefix = `FUNDING_${suffix}`;
  const opportunityIds = [];
  try {
    const profile = await api.request("PUT", "/profile", {
      userId,
      body: {
        displayName: "Funding Tester",
        age: 22,
        citizenship: "Kazakhstan",
        country: "Kazakhstan",
        educationLevel: "high school",
        fields: [],
        careerInterests: [],
        skills: [],
        languages: [],
        goals: [],
        preferredTypes: [],
        preferredCountries: [],
        participationPreference: "no_preference",
        fundingPreference: "fully_funded",
        budgetPreference: "No preference",
        deadlinePreference: "flexible",
        timezone: "Asia/Almaty",
      },
    });
    assert.equal(profile.status, 200, profile.text);

    const add = async (key, overrides) => {
      const id = await seedOpportunity(m, suffix, key, {
        title: `${prefix} ${key}`,
        eligibilityModel: { evidenceIds: [] },
        ...overrides,
      });
      opportunityIds.push(id);
      return id;
    };
    const fullyFunded = await add("fully-funded", { fundingType: "fully_funded", isFree: false });
    const partiallyFunded = await add("partially-funded", { fundingType: "partially_funded", isFree: false });
    const tuitionFree = await add("tuition-free", { fundingType: "tuition_free", isFree: true });
    const paid = await add("paid", { fundingType: "paid", isFree: true });
    const unknown = await add("unknown", { fundingType: "unknown", isFree: null });

    const response = await api.request("GET", `/opportunities?limit=20&q=${encodeURIComponent(prefix)}&sort=recommended`, { userId });
    assert.equal(response.status, 200, response.text);
    m.ListOpportunitiesResponse.parse(response.json);
    const items = response.json.items;
    assert.equal(items[0]?.id, fullyFunded, "structured funding outranks a free opportunity with paid funding");
    assert.deepEqual(new Set(items.map((item) => item.id)), new Set([fullyFunded, partiallyFunded, tuitionFree, paid, unknown]));
    assert.equal(items.find((item) => item.id === fullyFunded).isFree, false);
    assert.equal(items.find((item) => item.id === paid).isFree, true);
    assert.equal(items.every((item) => item.match.score === null), true);

    const requiredProfile = await api.request("PUT", "/profile", {
      userId,
      body: {
        displayName: "Funding Required Tester",
        age: 22,
        citizenship: "Kazakhstan",
        country: "Kazakhstan",
        educationLevel: "high school",
        fields: [],
        careerInterests: [],
        skills: [],
        languages: [],
        goals: [],
        preferredTypes: [],
        preferredCountries: [],
        participationPreference: "no_preference",
        fundingPreference: "funding_required",
        budgetPreference: "No preference",
        deadlinePreference: "flexible",
        timezone: "Asia/Almaty",
      },
    });
    assert.equal(requiredProfile.status, 200, requiredProfile.text);
    const requiredResponse = await api.request("GET", `/opportunities?limit=20&q=${encodeURIComponent(prefix)}&sort=recommended`, { userId });
    assert.equal(requiredResponse.status, 200, requiredResponse.text);
    m.ListOpportunitiesResponse.parse(requiredResponse.json);
    assert.deepEqual(new Set(requiredResponse.json.items.slice(0, 3).map((item) => item.id)), new Set([fullyFunded, partiallyFunded, tuitionFree]));
    assert.equal(requiredResponse.json.items.every((item) => item.match.score === null), true);
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, userIds: [userId] });
  }
});
