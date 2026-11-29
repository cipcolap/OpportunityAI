import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { eq } from "drizzle-orm";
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

/**
 * Every case here drives `PUT /api/profile` through the shipped Express router
 * over a loopback socket and reads the result as a client would. Nothing calls
 * the repository in place of the request; database reads are used only to prove
 * what a refused request left behind.
 */
async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const zodModule = await import("@workspace/api-zod");
  return Object.assign({}, dbModule, zodModule);
}

function profileBody(overrides = {}) {
  return {
    displayName: "Programme Tester",
    age: 27,
    dateOfBirth: "2000-02-29",
    citizenship: "Indonesia",
    graduationYear: 2024,
    country: "Indonesia",
    educationLevel: "undergraduate",
    fields: ["Biomedical sciences"],
    careerInterests: ["Clinical research"],
    skills: ["Python"],
    languages: ["English"],
    languageProficiency: [{ language: "English", level: "advanced" }],
    goals: ["Research career"],
    preferredTypes: ["Summer internship"],
    preferredCountries: ["United States"],
    participationPreference: "hybrid",
    budgetPreference: "funded",
    deadlinePreference: "flexible",
    timezone: "Asia/Almaty",
    ...overrides,
  };
}

test("PR1. PUT /profile answers a valid update with the declared response shape", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "profileput", suffix);
  try {
    const response = await api.request("PUT", "/profile", { userId, body: profileBody({ displayName: `First ${suffix}` }) });
    assert.equal(response.status, 200, `expected a successful write, got ${response.status}: ${response.text}`);
    // The declared contract parses the bytes that actually came off the wire.
    const parsed = m.UpsertProfileResponse.parse(response.json);
    assert.equal(parsed.displayName, `First ${suffix}`);
    assert.equal(parsed.deadlinePreference, "flexible");
    assert.deepEqual(Object.keys(response.json).sort(), Object.keys(m.UpsertProfileResponse.shape).sort(),
      "the response carries exactly the keys the contract declares, so the frontend shape is unchanged");

    const [row] = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.userId, userId));
    assert.equal(row.displayName, `First ${suffix}`);
    assert.equal(row.userId, userId);
  } finally {
    await cleanup(m, { userIds: [userId] });
    await api.close();
  }
});

test("PR2. a profile written over HTTP reads back through GET /profile and a second PUT", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "profileread", suffix);
  try {
    const created = await api.request("PUT", "/profile", { userId, body: profileBody({ displayName: `Stored ${suffix}`, age: 21 }) });
    assert.equal(created.status, 200);
    const readBack = await api.request("GET", "/profile", { userId });
    assert.equal(readBack.status, 200);
    assert.equal(readBack.json.displayName, `Stored ${suffix}`);
    assert.equal(readBack.json.age, 21);
    assert.equal(readBack.json.dateOfBirth, "2000-02-29T00:00:00.000Z");
    assert.equal(readBack.json.citizenship, "Indonesia");
    assert.deepEqual(readBack.json.languageProficiency, [{ language: "English", level: "advanced" }]);
    assert.deepEqual(readBack.json.fields, ["Biomedical sciences"]);
    assert.equal(readBack.json.id, created.json.id, "the row is updated in place, not duplicated per write");

    const updated = await api.request("PUT", "/profile", {
      userId,
      body: profileBody({ displayName: `Revised ${suffix}`, age: 22, deadlinePreference: "within-3-months" }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.id, created.json.id);
    const afterUpdate = await api.request("GET", "/profile", { userId });
    assert.equal(afterUpdate.json.displayName, `Revised ${suffix}`);
    assert.equal(afterUpdate.json.deadlinePreference, "within-3-months");
    const rows = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.userId, userId));
    assert.equal(rows.length, 1, "one profile row per user, as the unique index requires");
    assert.equal(rows[0].dateOfBirth, "2000-02-29", "the date-only column never receives an ISO timestamp");
  } finally {
    await cleanup(m, { userIds: [userId] });
    await api.close();
  }
});

test("PR3. a legal body that omits the optional deadline preference is stored and answered, not a 500", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "profileomit", suffix);
  try {
    const { deadlinePreference: _omitted, ...body } = profileBody({ displayName: `No preference ${suffix}` });
    assert.equal("deadlinePreference" in body, false, "the body really leaves the field out, which the request schema allows");
    const response = await api.request("PUT", "/profile", { userId, body });
    assert.equal(response.status, 200,
      "SHIPPED DEFECT REPAIRED: this same request used to answer 500, because the route validated the response against the request echo instead of the stored row");
    assert.equal(response.json.deadlinePreference, null, "the stored column is null, which is what the response contract declares");
    m.UpsertProfileResponse.parse(response.json);

    const readBack = await api.request("GET", "/profile", { userId });
    assert.equal(readBack.status, 200);
    assert.equal(readBack.json.deadlinePreference, null);
  } finally {
    await cleanup(m, { userIds: [userId] });
    await api.close();
  }
});

test("PR4. an invalid body is refused with 400 and writes nothing", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "profileinvalid", suffix);
  try {
    const missingName = await api.request("PUT", "/profile", { userId, body: profileBody({ displayName: "" }) });
    assert.equal(missingName.status, 400);
    assert.equal(typeof missingName.json.error, "string");

    const ageOutOfRange = await api.request("PUT", "/profile", { userId, body: profileBody({ age: 7 }) });
    assert.equal(ageOutOfRange.status, 400, "the declared 10-100 range is enforced on the way in");

    const notAnArray = await api.request("PUT", "/profile", { userId, body: profileBody({ fields: "Biomedical sciences" }) });
    assert.equal(notAnArray.status, 400);

    const rejected = await api.request("GET", "/profile", { userId });
    assert.equal(rejected.status, 404, "none of the refused requests created a profile");
    const rows = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.userId, userId));
    assert.equal(rows.length, 0);

    const accepted = await api.request("PUT", "/profile", { userId, body: profileBody({ displayName: `After refusals ${suffix}` }) });
    assert.equal(accepted.status, 200, "and the refusals leave the route usable for the next valid request");
  } finally {
    await cleanup(m, { userIds: [userId] });
    await api.close();
  }
});

test("PR5. a PUT /profile without authentication is 401 and stores nothing", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  try {
    const anonymous = await api.request("PUT", "/profile", { body: profileBody() });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.json.error, "Authentication required");
    const rows = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.displayName, "Programme Tester"));
    assert.equal(rows.length, 0, "the anonymous request never reached the profile table");

    const anonymousRead = await api.request("GET", "/profile");
    assert.equal(anonymousRead.status, 401, "and the same holds for reading a profile back");
  } finally {
    await api.close();
  }
});

test("PR6. a write the database rejects is a clean 500 that leaves no half-saved profile", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const freshId = await seedUser(m, "profilefailfresh", suffix);
  const storedId = await seedUser(m, "profilefailstored", suffix);
  const nulDisplayName = ["Kept", "\u0000", `${suffix}`].join("");
  try {
    const stored = await api.request("PUT", "/profile", { userId: storedId, body: profileBody({ displayName: `Kept ${suffix}` }) });
    assert.equal(stored.status, 200);

    // Postgres rejects NUL inside a text value and the request schema says
    // nothing about it, so this is a real storage-layer failure, not a stub.
    const failedNew = await api.request("PUT", "/profile", { userId: freshId, body: profileBody({ displayName: nulDisplayName }) });
    assert.equal(failedNew.status, 500);
    assert.deepEqual(failedNew.json, { error: "Profile could not be saved." },
      "a rejected write answers with a plain error body, not a stack trace and not a success shape");
    const freshRows = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.userId, freshId));
    assert.equal(freshRows.length, 0, "the rejected insert was rolled back, so no profile exists for that user");

    const failedUpdate = await api.request("PUT", "/profile", { userId: storedId, body: profileBody({ displayName: nulDisplayName }) });
    assert.equal(failedUpdate.status, 500);
    const readBack = await api.request("GET", "/profile", { userId: storedId });
    assert.equal(readBack.status, 200);
    assert.equal(readBack.json.displayName, `Kept ${suffix}`,
      "SHIPPED DEFECT REPAIRED: the refused update left the previously stored profile intact instead of mutating it and then failing");
    const [row] = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.userId, storedId));
    assert.equal(row.displayName, `Kept ${suffix}`);

    const usable = await api.request("PUT", "/profile", { userId: storedId, body: profileBody({ displayName: `Saved again ${suffix}` }) });
    assert.equal(usable.status, 200, "the failed write did not poison the row or the route");
  } finally {
    await cleanup(m, { userIds: [freshId, storedId] });
    await api.close();
  }
});

test("PR7. a failed first profile write leaves neither an empty user nor a profile", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = `profileatomic_${suffix}`;
  const nulDisplayName = ["Rejected", "\u0000", suffix].join("");
  try {
    const failed = await api.request("PUT", "/profile", { userId, body: profileBody({ displayName: nulDisplayName }) });
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.json, { error: "Profile could not be saved." });
    const users = await m.db.select({ id: m.usersTable.id }).from(m.usersTable).where(eq(m.usersTable.id, userId));
    const profiles = await m.db.select({ id: m.userProfilesTable.id }).from(m.userProfilesTable)
      .where(eq(m.userProfilesTable.userId, userId));
    assert.deepEqual(users, [], "user synchronization rolls back with the rejected profile insert");
    assert.deepEqual(profiles, []);

    const accepted = await api.request("PUT", "/profile", { userId, body: profileBody({ displayName: `Accepted ${suffix}` }) });
    assert.equal(accepted.status, 200, "the rolled-back request does not poison the next write");
    const [storedUser] = await m.db.select({ id: m.usersTable.id }).from(m.usersTable).where(eq(m.usersTable.id, userId));
    assert.ok(storedUser, "a successful first write creates the user and profile together");
  } finally {
    await cleanup(m, { userIds: [userId] });
    await api.close();
  }
});

test("PR8. funding preference defaults safely, persists valid choices, and refuses unknown values", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "profilefunding", suffix);
  try {
    const omitted = await api.request("PUT", "/profile", {
      userId,
      body: profileBody({ displayName: `Default funding ${suffix}` }),
    });
    assert.equal(omitted.status, 200, omitted.text);
    assert.equal(omitted.json.fundingPreference, "no_preference");
    m.UpsertProfileResponse.parse(omitted.json);

    const valid = await api.request("PUT", "/profile", {
      userId,
      body: profileBody({ displayName: `Funded ${suffix}`, fundingPreference: "fully_funded" }),
    });
    assert.equal(valid.status, 200, valid.text);
    assert.equal(valid.json.fundingPreference, "fully_funded");

    const { fundingPreference: _omitted, ...withoutFunding } = profileBody({ displayName: `Preserved ${suffix}` });
    const preserved = await api.request("PUT", "/profile", { userId, body: withoutFunding });
    assert.equal(preserved.status, 200, preserved.text);
    assert.equal(preserved.json.fundingPreference, "fully_funded", "omitting the optional input preserves the stored choice");

    const invalid = await api.request("PUT", "/profile", {
      userId,
      body: profileBody({ displayName: `Invalid ${suffix}`, fundingPreference: "grant" }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(typeof invalid.json.error, "string");
    const readBack = await api.request("GET", "/profile", { userId });
    assert.equal(readBack.status, 200);
    assert.equal(readBack.json.fundingPreference, "fully_funded", "the refused update leaves the stored choice intact");
    const [row] = await m.db.select().from(m.userProfilesTable).where(eq(m.userProfilesTable.userId, userId));
    assert.equal(row.fundingPreference, "fully_funded");
  } finally {
    await cleanup(m, { userIds: [userId] });
    await api.close();
  }
});
