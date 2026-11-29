import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;

// In CI REQUIRE_DB_TESTS=1 turns a rejected configuration into a suite failure
// instead of a silent skip.
enforceRequiredTestDatabase(guard, process.env);

async function loadModules() {
  if (!guard.ok) {
    throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  }
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const domain = await import("./domain.ts");
  const auth = await import("./auth.ts");
  const researchResults = await import("./research-run-results.ts");
  return { ...dbModule, ...domain, ...auth, ...researchResults };
}

// @clerk/express marks its auth handler with this global-brand symbol; without
// it getAuth() throws and ensureUser() behaves as an unauthenticated request.
const CLERK_AUTH_BRAND = Symbol.for("@clerk/express.auth");

function fakeRequest(userId, claims = {}) {
  const authObject = {
    tokenType: "session_token",
    isAuthenticated: true,
    userId,
    sessionId: `sess_${userId}`,
    orgId: null,
    orgRole: null,
    orgSlug: null,
    orgPermissions: null,
    has: () => false,
    getToken: async () => null,
    debug: () => ({}),
    sessionClaims: claims,
  };
  const authHandler = () => authObject;
  authHandler[CLERK_AUTH_BRAND] = true;
  return { auth: authHandler, headers: {} };
}

test("A. two users cannot see each other's run-linked opportunities", { skip }, async () => {
  const {
    db, usersTable, opportunitiesTable, opportunitySourcesTable, agentRunsTable,
    researchRunOpportunitiesTable, listOpportunityViews, countOpportunityViews, isOpportunityVisible,
  } = await loadModules();

  const suffix = randomUUID().slice(0, 8);
  const userA = `test_user_a_${suffix}`;
  const userB = `test_user_b_${suffix}`;
  const oppA = randomUUID();
  const oppB = randomUUID();
  const sourceA = randomUUID();
  const sourceB = randomUUID();
  const runA = randomUUID();
  const runB = randomUUID();
  const linkA = randomUUID();
  const linkB = randomUUID();

  try {
    await db.insert(usersTable).values([{ id: userA }, { id: userB }]);
    await db.insert(opportunitiesTable).values([
      {
        id: oppA, title: `Isolation A ${suffix}`, slug: `isolation-a-${suffix}`, type: "internship",
        description: "User A source-backed opportunity.", organizerName: "Example A",
        officialUrl: "https://example.org/a", deadlineType: "unknown",
        eligibilityStatus: "unknown", availabilityStatus: "unverified",
      },
      {
        id: oppB, title: `Isolation B ${suffix}`, slug: `isolation-b-${suffix}`, type: "grant",
        description: "User B source-backed opportunity.", organizerName: "Example B",
        officialUrl: "https://example.org/b", deadlineType: "unknown",
        eligibilityStatus: "unknown", availabilityStatus: "unverified",
      },
    ]);
    await db.insert(opportunitySourcesTable).values([
      { id: sourceA, opportunityId: oppA, url: `https://example.org/a/${suffix}`, title: "A", domain: "example.org", sourceType: "discovery", sourceRole: "discovery", retrievedAt: new Date() },
      { id: sourceB, opportunityId: oppB, url: `https://example.org/b/${suffix}`, title: "B", domain: "example.org", sourceType: "discovery", sourceRole: "discovery", retrievedAt: new Date() },
    ]);
    await db.insert(agentRunsTable).values([
      { id: runA, userId: userA, goal: "A", status: "completed", providerStatus: "available" },
      { id: runB, userId: userB, goal: "B", status: "completed", providerStatus: "available" },
    ]);
    await db.insert(researchRunOpportunitiesTable).values([
      { id: linkA, runId: runA, opportunityId: oppA, sourceId: sourceA, discoveryUrl: `https://example.org/a/${suffix}` },
      { id: linkB, runId: runB, opportunityId: oppB, sourceId: sourceB, discoveryUrl: `https://example.org/b/${suffix}` },
    ]);

    const listA = await listOpportunityViews(userA, { limit: 50, q: suffix });
    const listB = await listOpportunityViews(userB, { limit: 50, q: suffix });
    assert.deepEqual(listA.map((item) => item.id), [oppA]);
    assert.deepEqual(listB.map((item) => item.id), [oppB]);
    assert.equal(await countOpportunityViews(userA, { limit: 50, q: suffix }), 1);
    assert.equal(await isOpportunityVisible(userB, oppA), false);
    assert.equal(await isOpportunityVisible(userA, oppB), false);
  } finally {
    const { inArray } = await import("drizzle-orm");
    await db.delete(researchRunOpportunitiesTable).where(inArray(researchRunOpportunitiesTable.id, [linkA, linkB]));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.id, [sourceA, sourceB]));
    await db.delete(opportunitiesTable).where(inArray(opportunitiesTable.id, [oppA, oppB]));
    await db.delete(agentRunsTable).where(inArray(agentRunsTable.id, [runA, runB]));
    await db.delete(usersTable).where(inArray(usersTable.id, [userA, userB]));
  }
});

test("B. direct ID access is denied without a run link or save", { skip }, async () => {
  const {
    db, usersTable, opportunitiesTable, opportunitySourcesTable, evidenceRecordsTable,
    agentRunsTable, researchRunOpportunitiesTable, isOpportunityVisible, getOpportunityDetail,
    listOpportunityViews,
  } = await loadModules();

  const suffix = randomUUID().slice(0, 8);
  const owner = `test_owner_${suffix}`;
  const stranger = `test_stranger_${suffix}`;
  const opportunityId = randomUUID();
  const sourceId = randomUUID();
  const runId = randomUUID();
  const linkId = randomUUID();

  try {
    await db.insert(usersTable).values([{ id: owner }, { id: stranger }]);
    await db.insert(opportunitiesTable).values({
      id: opportunityId, title: `Direct ID ${suffix}`, slug: `direct-id-${suffix}`, type: "internship",
      description: "Private discovery result.", organizerName: "Example",
      officialUrl: "https://example.org/private", deadlineType: "unknown",
      eligibilityStatus: "unknown", availabilityStatus: "unverified",
    });
    await db.insert(opportunitySourcesTable).values({
      id: sourceId, opportunityId, url: `https://example.org/private/${suffix}`,
      title: "Private", domain: "example.org", sourceType: "discovery",
      sourceRole: "discovery", retrievedAt: new Date(), reusePolicy: "excerpt",
    });
    await db.insert(agentRunsTable).values({ id: runId, userId: owner, goal: "private", status: "completed", providerStatus: "available" });
    await db.insert(researchRunOpportunitiesTable).values({
      id: linkId, runId, opportunityId, sourceId, discoveryUrl: `https://example.org/private/${suffix}`,
    });
    await db.insert(evidenceRecordsTable).values({
      id: randomUUID(), opportunityId, sourceId, field: "description", value: "excerpt",
      sourceUrl: `https://example.org/private/${suffix}`, sourceTitle: "Private",
      sourceType: "discovery", retrievedAt: new Date(), confidence: "0.700",
      evidenceStatus: "source_supported",
    });

    assert.equal(await isOpportunityVisible(stranger, opportunityId), false);
    assert.equal(await isOpportunityVisible(owner, opportunityId), true);

    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, opportunityId));
    const ownerDetail = await getOpportunityDetail(owner, row);
    const strangerDetail = await getOpportunityDetail(stranger, row);
    assert.equal(ownerDetail.sources.length, 1);
    assert.equal(ownerDetail.evidence.length, 1);
    const ownerSearch = await listOpportunityViews(owner, { limit: 50, q: "excerpt" });
    assert.equal(ownerSearch.some((item) => item.id === opportunityId), true,
      "a run owner can search their own source-specific prose even when the shared row differs");
    // The read model gates itself: a caller that skips the route-level check
    // gets nothing to serialize rather than an empty-but-real opportunity.
    assert.equal(strangerDetail, null, "a stranger gets no detail object at all");
    assert.doesNotMatch(JSON.stringify(strangerDetail ?? null), /Private discovery result|excerpt/);
  } finally {
    const { inArray } = await import("drizzle-orm");
    await db.delete(evidenceRecordsTable).where(inArray(evidenceRecordsTable.opportunityId, [opportunityId]));
    await db.delete(researchRunOpportunitiesTable).where(inArray(researchRunOpportunitiesTable.id, [linkId]));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.id, [sourceId]));
    await db.delete(opportunitiesTable).where(inArray(opportunitiesTable.id, [opportunityId]));
    await db.delete(agentRunsTable).where(inArray(agentRunsTable.id, [runId]));
    await db.delete(usersTable).where(inArray(usersTable.id, [owner, stranger]));
  }
});

test("C. results of two runs are not mixed", { skip }, async () => {
  const {
    db, usersTable, opportunitiesTable, opportunitySourcesTable, agentRunsTable,
    researchRunOpportunitiesTable, getOpportunityIdsForRun, agentEventsTable,
  } = await loadModules();

  const suffix = randomUUID().slice(0, 8);
  const userId = `test_runner_${suffix}`;
  const firstRun = randomUUID();
  const secondRun = randomUUID();
  const firstOpportunity = randomUUID();
  const secondOpportunity = randomUUID();
  const firstSource = randomUUID();
  const secondSource = randomUUID();

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(opportunitiesTable).values([
      { id: firstOpportunity, title: `Run one ${suffix}`, slug: `run-one-${suffix}`, type: "internship", description: "one", organizerName: "Org", officialUrl: "https://example.org/one", deadlineType: "unknown", eligibilityStatus: "unknown", availabilityStatus: "unverified" },
      { id: secondOpportunity, title: `Run two ${suffix}`, slug: `run-two-${suffix}`, type: "grant", description: "two", organizerName: "Org", officialUrl: "https://example.org/two", deadlineType: "unknown", eligibilityStatus: "unknown", availabilityStatus: "unverified" },
    ]);
    await db.insert(opportunitySourcesTable).values([
      { id: firstSource, opportunityId: firstOpportunity, url: `https://example.org/one/${suffix}`, title: "one", domain: "example.org", sourceType: "discovery", sourceRole: "discovery", retrievedAt: new Date() },
      { id: secondSource, opportunityId: secondOpportunity, url: `https://example.org/two/${suffix}`, title: "two", domain: "example.org", sourceType: "discovery", sourceRole: "discovery", retrievedAt: new Date() },
    ]);
    await db.insert(agentRunsTable).values([
      { id: firstRun, userId, goal: "one", status: "completed", providerStatus: "available" },
      { id: secondRun, userId, goal: "two", status: "completed", providerStatus: "available" },
    ]);
    await db.insert(researchRunOpportunitiesTable).values([
      { id: randomUUID(), runId: firstRun, opportunityId: firstOpportunity, sourceId: firstSource, discoveryUrl: `https://example.org/one/${suffix}` },
      { id: randomUUID(), runId: secondRun, opportunityId: secondOpportunity, sourceId: secondSource, discoveryUrl: `https://example.org/two/${suffix}` },
    ]);

    const { eq } = await import("drizzle-orm");
    const firstLinks = await db.select().from(researchRunOpportunitiesTable).where(eq(researchRunOpportunitiesTable.runId, firstRun));
    const secondLinks = await db.select().from(researchRunOpportunitiesTable).where(eq(researchRunOpportunitiesTable.runId, secondRun));
    assert.deepEqual(firstLinks.map((link) => link.opportunityId), [firstOpportunity]);
    assert.deepEqual(secondLinks.map((link) => link.opportunityId), [secondOpportunity]);

    const legacyEvents = [
      { runId: firstRun, kind: "persist_source", metadata: { opportunityId: firstOpportunity } },
      { runId: secondRun, kind: "persist_source", metadata: { opportunityId: secondOpportunity } },
    ];
    assert.deepEqual(getOpportunityIdsForRun(legacyEvents, firstRun), [firstOpportunity]);
    void agentEventsTable;
  } finally {
    const { inArray } = await import("drizzle-orm");
    await db.delete(researchRunOpportunitiesTable).where(inArray(researchRunOpportunitiesTable.runId, [firstRun, secondRun]));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.id, [firstSource, secondSource]));
    await db.delete(opportunitiesTable).where(inArray(opportunitiesTable.id, [firstOpportunity, secondOpportunity]));
    await db.delete(agentRunsTable).where(inArray(agentRunsTable.id, [firstRun, secondRun]));
    await db.delete(usersTable).where(inArray(usersTable.id, [userId]));
  }
});

test("D. a missing local user row is created before dependent writes with verified Clerk identity", { skip }, async () => {
  const { db, usersTable, ensureUser } = await loadModules();
  const userId = `test_sync_${randomUUID().slice(0, 8)}`;
  const identity = {
    name: `Clerk User ${userId}`,
    email: `${userId}@example.org`,
    picture: `https://example.org/avatar/${userId}.png`,
  };
  try {
    const created = await ensureUser(fakeRequest(userId, identity));
    assert.equal(created?.id, userId);
    assert.equal(created?.name, identity.name);
    assert.equal(created?.email, identity.email);
    assert.equal(created?.avatarUrl, identity.picture);
    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    assert.equal(row?.id, userId);
    assert.equal(row?.name, identity.name);
    assert.equal(row?.email, identity.email);
    assert.equal(row?.avatarUrl, identity.picture);
  } finally {
    const { eq } = await import("drizzle-orm");
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  }
});

test("E. multiple discovery sources are retained and official provenance is not overwritten", { skip }, async () => {
  const {
    db, usersTable, opportunitiesTable, opportunitySourcesTable, agentRunsTable,
    researchRunOpportunitiesTable, getOpportunityDetail,
  } = await loadModules();

  const suffix = randomUUID().slice(0, 8);
  const userId = `test_sources_${suffix}`;
  const opportunityId = randomUUID();
  const runId = randomUUID();
  const discoveryOne = randomUUID();
  const discoveryTwo = randomUUID();
  const official = randomUUID();

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(opportunitiesTable).values({
      id: opportunityId, title: `Sources ${suffix}`, slug: `sources-${suffix}`, type: "fellowship",
      description: "Provenance test.", organizerName: "Example", officialUrl: "https://example.org/official",
      deadlineType: "unknown", eligibilityStatus: "unknown", availabilityStatus: "unverified",
    });
    await db.insert(opportunitySourcesTable).values([
      { id: discoveryOne, opportunityId, url: `https://catalog-one.example/${suffix}`, title: "Catalog one", domain: "catalog-one.example", sourceType: "discovery", sourceRole: "discovery", retrievedAt: new Date() },
      { id: discoveryTwo, opportunityId, url: `https://catalog-two.example/${suffix}`, title: "Catalog two", domain: "catalog-two.example", sourceType: "discovery", sourceRole: "discovery", retrievedAt: new Date() },
      // Visibility is the SQL gate introduced by 0003; a directly inserted
      // public official source must say so explicitly.
      { id: official, opportunityId, url: `https://example.org/official/${suffix}`, title: "Official", domain: "example.org", sourceType: "official", sourceRole: "official", visibility: "public", retrievedAt: new Date() },
    ]);
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "sources", status: "completed", providerStatus: "available" });
    await db.insert(researchRunOpportunitiesTable).values([
      { id: randomUUID(), runId, opportunityId, sourceId: discoveryOne, discoveryUrl: `https://catalog-one.example/${suffix}` },
      { id: randomUUID(), runId, opportunityId, sourceId: discoveryTwo, discoveryUrl: `https://catalog-two.example/${suffix}` },
    ]);

    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, opportunityId));
    const detail = await getOpportunityDetail(userId, row);
    const roles = detail.sources.map((source) => source.sourceRole).sort();
    assert.deepEqual(roles, ["discovery", "discovery", "official"]);
    assert.equal(detail.sources.length, 3);
  } finally {
    const { inArray } = await import("drizzle-orm");
    await db.delete(researchRunOpportunitiesTable).where(inArray(researchRunOpportunitiesTable.runId, [runId]));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.id, [discoveryOne, discoveryTwo, official]));
    await db.delete(opportunitiesTable).where(inArray(opportunitiesTable.id, [opportunityId]));
    await db.delete(agentRunsTable).where(inArray(agentRunsTable.id, [runId]));
    await db.delete(usersTable).where(inArray(usersTable.id, [userId]));
  }
});

test("F. match persistence re-reads both inputs under row locks", { skip }, async () => {
  const { db, usersTable, opportunitiesTable, userProfilesTable, matchResultsTable, calculateAndPersistMatch } = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = `test_match_${suffix}`;
  const opportunityId = randomUUID();
  let releaseProfile = () => {};
  let profileLocked = () => {};
  let holdingProfile = Promise.resolve();

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(userProfilesTable).values({
      id: randomUUID(), userId, displayName: `Match ${suffix}`, age: 21, country: "Kazakhstan",
      educationLevel: "undergraduate", budgetPreference: "free", deadlinePreference: "flexible",
    });
    await db.insert(opportunitiesTable).values({
      id: opportunityId, title: `Match ${suffix}`, slug: `match-${suffix}`, type: "grant",
      description: "Match fixture", organizerName: "Example", officialUrl: "https://example.org/match",
      ageMin: 18, ageMax: 25, deadlineType: "unknown", eligibilityStatus: "unknown", availabilityStatus: "unverified",
    });
    const first = await calculateAndPersistMatch(userId, opportunityId);
    assert.equal(first.matchedFactors.includes("Age"), true);

    const locked = new Promise((resolve) => { profileLocked = resolve; });
    const release = new Promise((resolve) => { releaseProfile = resolve; });
    holdingProfile = db.transaction(async (tx) => {
      await tx.select().from(userProfilesTable).where(eq(userProfilesTable.userId, userId)).for("update");
      profileLocked();
      await release;
      await tx.update(userProfilesTable).set({ age: 44 }).where(eq(userProfilesTable.userId, userId));
    });
    await locked;
    const pendingMatch = calculateAndPersistMatch(userId, opportunityId);
    let waitingForProfile = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const blockers = await db.execute(sql`
        select 1 from pg_stat_activity
        where datname = current_database()
          and wait_event_type = 'Lock'
          and query like '%user_profiles%'
        limit 1
      `);
      if (blockers.rows.length) {
        waitingForProfile = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waitingForProfile, true, "match persistence waits on the locked profile row");
    releaseProfile();
    await holdingProfile;
    const second = await pendingMatch;
    assert.equal(second.matchedFactors.includes("Age"), false,
      "the profile is re-read after the concurrent update commits");
    const [stored] = await db.select().from(matchResultsTable)
      .where(and(eq(matchResultsTable.userId, userId), eq(matchResultsTable.opportunityId, opportunityId)));
    assert.deepEqual(stored.matchedFactors, second.matchedFactors,
      "the persisted snapshot is the one calculated from the locked inputs");
  } finally {
    releaseProfile();
    await holdingProfile;
    await db.delete(matchResultsTable).where(inArray(matchResultsTable.opportunityId, [opportunityId]));
    await db.delete(userProfilesTable).where(eq(userProfilesTable.userId, userId));
    await db.delete(opportunitiesTable).where(eq(opportunitiesTable.id, opportunityId));
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  }
});

test("G. identical opportunities link only when title, organizer, and canonical URL agree", async () => {
  const { evaluateDuplicate } = await import("./dedupe.ts");
  const base = { title: "Climate Fellowship", organizerName: "Example Org", officialUrl: "https://example.org/fellowship" };
  assert.equal(evaluateDuplicate(base, { ...base }).decision, "same");
  assert.equal(evaluateDuplicate(base, { ...base, officialUrl: "https://example.org/other" }).decision, "possible_duplicate");
  assert.equal(evaluateDuplicate(base, { ...base, organizerName: "Another Org" }).decision, "possible_duplicate");
  assert.equal(evaluateDuplicate(base, { ...base, title: "Climate Fellowship 2027" }).decision, "possible_duplicate");
  assert.equal(evaluateDuplicate(base, { title: "Ocean Grant", organizerName: "Example Org", officialUrl: "https://example.org/ocean" }).decision, "distinct");
});
