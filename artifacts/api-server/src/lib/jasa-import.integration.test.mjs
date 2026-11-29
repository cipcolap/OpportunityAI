import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
register("./test/ts-extension-hooks.mjs", import.meta.url);
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);
const NOW = new Date("2026-11-28T08:10:00.000Z");
const ENV = {
  JASA_INGESTION_APPROVED: "true",
  JASA_DISPLAY_APPROVED: "true",
  JASA_AUTHORIZATION_DATE: "2026-11-28T00:00:00+05:00",
};

function archiveRecord(suffix, overrides = {}) {
  return {
    id: `jasa-test-${suffix}`,
    dedup_key: `test-${suffix}`,
    original_title: `Test Program ${suffix}`,
    standardized_title: `Test Program ${suffix}`,
    description: "A deterministic JASA import fixture.",
    organizer: "Example Foundation",
    category: "Summer Schools & Educational Programs",
    opportunity_type: "summer_school",
    application_deadline: "2027-03-31",
    event_start_date: "2027-06-01",
    canonical_url: `https://example.org/jasa-${suffix}`,
    jasa_reference_url: `https://t.me/s/jasa_project?archive=${suffix}`,
    application_status: "OPEN_NOW",
    jasa_published_at: "28.11.2026",
    last_verified_at: "2026-11-28T13:10:00+05:00",
    eligibility_requirements: "Undergraduate students.",
    kazakhstan_eligible: "Yes",
    ...overrides,
  };
}

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const importer = await import("./jasa-import.ts");
  const revocation = await import("./provenance/revocation.ts");
  const notifications = await import("./notifications.ts");
  return { ...dbModule, ...importer, ...revocation, ...notifications };
}

async function cleanup(m, suffix, opportunityIds) {
  const documentIds = (await m.db.select({ id: m.sourceDocumentsTable.id }).from(m.sourceDocumentsTable)
    .where(like(m.sourceDocumentsTable.id, `jasa:document:jasa-test-${suffix}%`))).map((row) => row.id);
  if (opportunityIds.length) {
    const sourceIds = m.db.select({ id: m.opportunitySourcesTable.id }).from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.opportunityId, opportunityIds));
    await m.db.delete(m.sourceEventsTable).where(inArray(m.sourceEventsTable.sourceId, sourceIds));
    await m.db.delete(m.evidenceRecordsTable).where(inArray(m.evidenceRecordsTable.opportunityId, opportunityIds));
    await m.db.delete(m.opportunityRequirementsTable).where(inArray(m.opportunityRequirementsTable.opportunityId, opportunityIds));
    await m.db.delete(m.opportunityEligibilityTable).where(inArray(m.opportunityEligibilityTable.opportunityId, opportunityIds));
    await m.db.delete(m.opportunityIdentityDecisionsTable).where(or(
      inArray(m.opportunityIdentityDecisionsTable.createdOpportunityId, opportunityIds),
      inArray(m.opportunityIdentityDecisionsTable.matchedOpportunityId, opportunityIds),
    ));
    const planIds = m.db.select({ id: m.applicationPlansTable.id }).from(m.applicationPlansTable)
      .where(inArray(m.applicationPlansTable.opportunityId, opportunityIds));
    await m.db.delete(m.applicationTasksTable).where(inArray(m.applicationTasksTable.planId, planIds));
    await m.db.delete(m.applicationPlansTable).where(inArray(m.applicationPlansTable.opportunityId, opportunityIds));
    await m.db.delete(m.savedOpportunitiesTable).where(inArray(m.savedOpportunitiesTable.opportunityId, opportunityIds));
    await m.db.delete(m.opportunitySourcesTable).where(inArray(m.opportunitySourcesTable.opportunityId, opportunityIds));
    await m.db.delete(m.opportunitiesTable).where(inArray(m.opportunitiesTable.id, opportunityIds));
  }
  if (documentIds.length) await m.db.delete(m.sourceDocumentsTable).where(inArray(m.sourceDocumentsTable.id, documentIds));
  await m.db.delete(m.usersTable).where(eq(m.usersTable.id, `jasa-test-user-${suffix}`));
}

test("JASA import is idempotent, auditable, and preserves user application data", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix);
  const opportunityId = `jasa:${fixture.id}`;
  const sourceId = `jasa:source:${fixture.id}`;
  try {
    const first = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(first.inserted, 1);
    assert.equal(first.updated, 0);
    assert.equal(first.rejected, 0);
    assert.equal(first.publicSources, 1);

    const [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    assert.equal(opportunity.availabilityStatus, "OPEN_NOW");
    assert.equal(opportunity.deadline.toISOString(), "2027-03-31T18:59:59.000Z");
    const [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(source.visibility, "public");
    assert.equal(source.reusePolicy, "excerpt");
    assert.equal(source.independenceStatus, "unknown");
    const firstSeenAt = source.firstSeenAt;

    const userId = `jasa-test-user-${suffix}`;
    const planId = randomUUID();
    const taskId = randomUUID();
    await m.db.insert(m.usersTable).values({ id: userId });
    await m.db.insert(m.savedOpportunitiesTable).values({ id: randomUUID(), userId, opportunityId });
    await m.db.insert(m.applicationPlansTable).values({
      id: planId, userId, opportunityId, title: "Saved plan", summary: "Must survive re-import.",
    });
    await m.db.insert(m.applicationTasksTable).values({
      id: taskId, planId, title: "Prepare documents", description: "Incomplete task", status: "todo",
    });

    const counts = async () => {
      const [opportunities] = await m.db.select({ value: sql`count(*)::int` }).from(m.opportunitiesTable)
        .where(eq(m.opportunitiesTable.id, opportunityId));
      const [sources] = await m.db.select({ value: sql`count(*)::int` }).from(m.opportunitySourcesTable)
        .where(eq(m.opportunitySourcesTable.id, sourceId));
      const [documents] = await m.db.select({ value: sql`count(*)::int` }).from(m.sourceDocumentsTable)
        .where(like(m.sourceDocumentsTable.id, `jasa:document:${fixture.id}:%`));
      const [evidence] = await m.db.select({ value: sql`count(*)::int` }).from(m.evidenceRecordsTable)
        .where(eq(m.evidenceRecordsTable.opportunityId, opportunityId));
      return { opportunities: opportunities.value, sources: sources.value, documents: documents.value, evidence: evidence.value };
    };
    const before = await counts();

    const second = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 0);
    assert.equal(second.skipped, 1);
    assert.deepEqual(await counts(), before);

    const withdrawn = await m.importJasaArchive([fixture], {
      env: { ...ENV, JASA_DISPLAY_APPROVED: "false" }, now: NOW, reconcileRemovals: false,
    });
    assert.equal(withdrawn.updated, 1);
    assert.equal(withdrawn.privateSources, 1);
    const [privateSource] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(privateSource.visibility, "run_private");
    assert.equal(privateSource.firstSeenAt.getTime(), firstSeenAt.getTime());
    const events = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, sourceId), eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
    assert.ok(events.some((event) => event.details.ruleId === "operator_catalog_withdrawn"));
    assert.ok(events.some((event) => event.details.visibilityAfter === "run_private"));
    assert.ok(events.some((event) => event.details.publicationAction === "suspended"));

    const restored = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(restored.updated, 1);
    assert.equal(restored.publicSources, 1);
    const [restoredSource] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(restoredSource.visibility, "public");
    const restoredEvents = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, sourceId), eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
    assert.equal(restoredEvents.length, 3);
    assert.ok(restoredEvents.some((event) => event.details.publicationAction === "granted"
      && event.details.visibilityBefore === "run_private" && event.details.visibilityAfter === "public"));

    const [saved] = await m.db.select().from(m.savedOpportunitiesTable).where(and(
      eq(m.savedOpportunitiesTable.userId, userId), eq(m.savedOpportunitiesTable.opportunityId, opportunityId),
    ));
    const [task] = await m.db.select().from(m.applicationTasksTable).where(eq(m.applicationTasksTable.id, taskId));
    assert.ok(saved);
    assert.equal(task.status, "todo");
  } finally {
    await cleanup(m, suffix, [opportunityId]);
  }
});

test("JASA matching preserves official scalars and never overwrites a colliding official source", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix, { jasa_reference_url: `https://example.org/jasa-${suffix}` });
  const opportunityId = `official-${suffix}`;
  const officialSourceId = `official-source-${suffix}`;
  try {
    await m.db.insert(m.opportunitiesTable).values({
      id: opportunityId,
      slug: `official-${suffix}`,
      title: fixture.standardized_title,
      type: "summer_school",
      description: "Stronger official description.",
      organizerName: fixture.organizer,
      officialUrl: fixture.canonical_url,
      deadlineType: "exact",
      eligibilityStatus: "verified",
      availabilityStatus: "OPEN_NOW",
      deadline: new Date("2027-04-15T18:59:59.000Z"),
      provenanceStatus: "official_supported",
    });
    await m.db.insert(m.opportunitySourcesTable).values({
      id: officialSourceId,
      opportunityId,
      url: fixture.canonical_url,
      title: "Official program page",
      sourceType: "official",
      sourceRole: "official",
      authority: "official_primary",
      reusePolicy: "excerpt",
      visibility: "public",
      retrievedAt: new Date("2026-11-20T00:00:00.000Z"),
    });

    const report = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(report.rejected, 0);
    assert.equal(report.matchedExisting, 1);
    assert.equal(report.protectedOfficial, 1);
    const [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    assert.equal(opportunity.description, "Stronger official description.");
    assert.equal(opportunity.deadline.toISOString(), "2027-04-15T18:59:59.000Z");
    assert.equal(opportunity.eligibilityStatus, "verified");
    const [officialSource] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, officialSourceId));
    assert.equal(officialSource.title, "Official program page");
    const [jasaSource] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, `jasa:source:${fixture.id}`));
    assert.equal(jasaSource.opportunityId, opportunityId);
    assert.equal(jasaSource.reusePolicy, "link_only");
    assert.match(jasaSource.url, /^https:\/\/www\.jasa\.dev\/opportunities\?archive_id=/);
    const [evidence] = await m.db.select().from(m.evidenceRecordsTable).where(eq(m.evidenceRecordsTable.id, `jasa:evidence:${fixture.id}:description`));
    assert.equal(evidence.opportunityId, opportunityId);
    const second = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(second.skipped, 1);
    assert.equal(second.rejected, 0);
    const [anchoredSource] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, `jasa:source:${fixture.id}`));
    assert.equal(anchoredSource.opportunityId, opportunityId);
  } finally {
    await cleanup(m, suffix, [opportunityId]);
  }
});

test("JASA matching links a translated official title only through specific page and organizer identity", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix, {
    standardized_title: "Research Summer School",
    official_website_url: `https://example.org/foundation-${suffix}`,
    organizer: "Пример Фонд",
  });
  const opportunityId = `official-translated-${suffix}`;
  const officialSourceId = `official-translated-source-${suffix}`;
  try {
    await m.db.insert(m.opportunitiesTable).values({
      id: opportunityId,
      slug: `official-translated-${suffix}`,
      title: "Летняя исследовательская школа",
      type: "summer_school",
      description: "Official translated description.",
      organizerName: "Example Foundation",
      organizerWebsite: fixture.official_website_url,
      officialUrl: fixture.canonical_url,
      deadlineType: "unknown",
      eligibilityStatus: "unverified",
      availabilityStatus: "OPEN_NOW",
      provenanceStatus: "official_supported",
    });
    await m.db.insert(m.opportunitySourcesTable).values({
      id: officialSourceId,
      opportunityId,
      url: fixture.canonical_url,
      title: "Official translated program page",
      sourceType: "official",
      sourceRole: "official",
      authority: "official_primary",
      reusePolicy: "excerpt",
      visibility: "public",
      retrievedAt: new Date("2026-11-20T00:00:00.000Z"),
    });

    const report = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(report.matchedExisting, 1);
    assert.equal(report.protectedOfficial, 1);
    const [source] = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.id, `jasa:source:${fixture.id}`));
    assert.equal(source.opportunityId, opportunityId);
    const [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    assert.equal(opportunity.title, "Летняя исследовательская школа");
    assert.equal(opportunity.description, "Official translated description.");
  } finally {
    await cleanup(m, suffix, [opportunityId]);
  }
});

test("JASA-owned opportunities never fuzzy-match other archive records", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const first = archiveRecord(`${suffix}-first`, {
    standardized_title: `Shared Program ${suffix}`,
    canonical_url: `https://example.org/shared-${suffix}`,
    jasa_reference_url: `https://t.me/s/shared-${suffix}`,
  });
  const second = archiveRecord(`${suffix}-second`, {
    id: `jasa-test-${suffix}-second`,
    dedup_key: `test-${suffix}-second`,
    standardized_title: first.standardized_title,
    canonical_url: first.canonical_url,
    jasa_reference_url: first.jasa_reference_url,
  });
  const opportunityIds = [`jasa:${first.id}`, `jasa:${second.id}`];
  try {
    const report = await m.importJasaArchive([first, second], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(report.inserted, 2);
    assert.equal(report.matchedExisting, 0);
    assert.equal(report.rejected, 0);
    for (const fixture of [first, second]) {
      const [source] = await m.db.select().from(m.opportunitySourcesTable)
        .where(eq(m.opportunitySourcesTable.id, `jasa:source:${fixture.id}`));
      assert.equal(source.opportunityId, `jasa:${fixture.id}`);
    }
    const secondRun = await m.importJasaArchive([first, second], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(secondRun.inserted, 0);
    assert.equal(secondRun.updated, 0);
    assert.equal(secondRun.skipped, 2);
    assert.equal(secondRun.rejected, 0);
  } finally {
    await cleanup(m, suffix, opportunityIds);
  }
});

test("explicit JASA publication revocation survives synchronization until operator re-approval", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix);
  const opportunityId = `jasa:${fixture.id}`;
  const sourceId = `jasa:source:${fixture.id}`;
  try {
    const first = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(first.publicSources, 1);
    await m.revokeSourcePublication(m.db, {
      sourceId,
      initiatedBy: `operator:jasa-test-${suffix}`,
      reason: "Operator revoked the catalog publication.",
      initiatedAt: NOW,
    });

    const locked = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(locked.privateSources, 1);
    let [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(source.visibility, "run_private");

    await m.reapproveSourcePublication(m.db, {
      sourceId,
      initiatedBy: `operator:jasa-test-${suffix}`,
      reason: "Operator re-approved the catalog publication after review.",
      initiatedAt: NOW,
    });
    const restored = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(restored.publicSources, 1);
    [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, sourceId));
    assert.equal(source.visibility, "public");
  } finally {
    await cleanup(m, suffix, [opportunityId]);
  }
});

test("expired JASA records are retained with their exact status but stay private", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix, { application_status: "EXPIRED" });
  const opportunityId = `jasa:${fixture.id}`;
  try {
    const report = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(report.inserted, 1);
    assert.equal(report.privateSources, 1);
    const [opportunity] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
    assert.equal(opportunity.availabilityStatus, "EXPIRED");
    const [source] = await m.db.select().from(m.opportunitySourcesTable).where(eq(m.opportunitySourcesTable.id, `jasa:source:${fixture.id}`));
    assert.equal(source.visibility, "run_private");
  } finally {
    await cleanup(m, suffix, [opportunityId]);
  }
});

test("committed JASA deadline changes and source recovery notify tracked users once", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const fixture = archiveRecord(suffix);
  const opportunityId = `jasa:${fixture.id}`;
  const sourceId = `jasa:source:${fixture.id}`;
  const userId = `jasa-test-user-${suffix}`;

  try {
    const first = await m.importJasaArchive([fixture], { env: ENV, now: NOW, reconcileRemovals: false });
    assert.equal(first.inserted, 1);
    await m.db.insert(m.usersTable).values({ id: userId });
    await m.db.insert(m.savedOpportunitiesTable).values({ id: randomUUID(), userId, opportunityId });
    await m.db.insert(m.notificationPreferencesTable).values({
      userId,
      inAppEnabled: true,
      emailEnabled: false,
      frequency: "immediate",
      deadlineReminderDays: [1],
      categories: ["deadlines"],
      timezone: "UTC",
      locale: "en",
    });
    const unavailableAt = new Date(NOW.getTime() + 1_000);
    await m.db.update(m.opportunitySourcesTable)
      .set({ isActive: false, unavailableAt, unavailableReason: "Fixture source outage." })
      .where(eq(m.opportunitySourcesTable.id, sourceId));
    await m.db.update(m.opportunitiesTable)
      .set({ availabilityStatus: "CLOSED" })
      .where(eq(m.opportunitiesTable.id, opportunityId));

    const recoveredFixture = archiveRecord(suffix, { application_deadline: "2027-04-30" });
    const recovered = await m.importJasaArchive([recoveredFixture], {
      env: ENV,
      now: new Date(NOW.getTime() + 2_000),
      reconcileRemovals: false,
    });
    assert.equal(recovered.updated, 1);
    assert.equal(recovered.recovered, 1);
    assert.equal(recovered.rejected, 0);
    let notifications = await m.listNotifications(userId, 10, new Date());
    assert.deepEqual(
      notifications.map((item) => item.kind).sort(),
      ["deadline_changed", "reopened"],
    );
    const notificationIds = new Set(notifications.map((item) => item.id));

    const repeated = await m.importJasaArchive([recoveredFixture], {
      env: ENV,
      now: new Date(NOW.getTime() + 3_000),
      reconcileRemovals: false,
    });
    assert.equal(repeated.skipped, 1);
    notifications = await m.listNotifications(userId, 10, new Date());
    assert.deepEqual(new Set(notifications.map((item) => item.id)), notificationIds);

    const changedFixture = archiveRecord(suffix, { application_deadline: "2027-05-31" });
    const changed = await m.importJasaArchive([changedFixture], {
      env: ENV,
      now: new Date(NOW.getTime() + 4_000),
      reconcileRemovals: false,
    });
    assert.equal(changed.updated, 1);
    assert.equal(changed.recovered, 0);
    notifications = await m.listNotifications(userId, 10, new Date());
    assert.equal(notifications.filter((item) => item.kind === "deadline_changed").length, 2);
    assert.equal(notifications.filter((item) => item.kind === "reopened").length, 1);
    assert.equal(notifications.length, 3);
  } finally {
    await cleanup(m, suffix, [opportunityId]);
  }
});
