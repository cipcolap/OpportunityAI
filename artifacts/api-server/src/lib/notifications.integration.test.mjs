import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { and, eq, inArray, isNull } from "drizzle-orm";

register(new URL("./test/ts-extension-hooks.mjs", import.meta.url));
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

const NOW = new Date("2000-11-10T10:00:00.000Z");

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const notifications = await import("./notifications.ts");
  const workspace = await import("./application-workspace.ts");
  const domain = await import("./domain.ts");
  const worker = await import("./research-engine/worker.ts");
  return { ...dbModule, ...notifications, ...workspace, ...domain, ...worker };
}

async function cleanup(m, fixture) {
  await m.db.delete(m.researchJobsTable).where(and(
    isNull(m.researchJobsTable.runId),
    eq(m.researchJobsTable.kind, "notification"),
  ));
  if (fixture.userIds.length) await m.db.delete(m.usersTable).where(inArray(m.usersTable.id, fixture.userIds));
  if (fixture.opportunityIds.length) await m.db.delete(m.opportunitiesTable).where(inArray(m.opportunitiesTable.id, fixture.opportunityIds));
}

async function seed(m, preferences = {}) {
  const suffix = randomUUID();
  const userId = `notification_user_${suffix}`;
  const opportunityId = `notification_opportunity_${suffix}`;
  const fixture = { userIds: [userId], opportunityIds: [opportunityId] };
  await m.db.insert(m.usersTable).values({ id: userId, email: `user-${suffix}@example.com` });
  await m.db.insert(m.opportunitiesTable).values({
    id: opportunityId,
    title: "Notification Test Fellowship",
    slug: `notification-test-${suffix}`,
    type: "fellowship",
    description: "A notification integration fixture.",
    organizerName: "Example Foundation",
    officialUrl: `https://example.com/${suffix}`,
    deadline: new Date("2000-11-11T08:00:00.000Z"),
    deadlineType: "fixed",
    eligibilityStatus: "unknown",
    availabilityStatus: "open",
  });
  if (Object.keys(preferences).length > 0) {
    await m.db.insert(m.notificationPreferencesTable).values({
      userId,
      inAppEnabled: true,
      emailEnabled: false,
      frequency: "immediate",
      deadlineReminderDays: [1],
      categories: ["deadlines", "applications", "tasks", "opportunities"],
      timezone: "UTC",
      ...preferences,
    });
  }
  return { ...fixture, userId, opportunityId };
}

async function seedTask(m, fixture, dueDate = new Date("2000-11-10T09:00:00.000Z")) {
  const planId = randomUUID();
  const taskId = randomUUID();
  await m.db.insert(m.applicationPlansTable).values({
    id: planId,
    userId: fixture.userId,
    opportunityId: fixture.opportunityId,
    title: "Application plan",
    summary: "Notification test plan",
    status: "preparing",
  });
  await m.db.insert(m.applicationTasksTable).values({
    id: taskId,
    planId,
    title: "Complete statement",
    description: "Write the application statement.",
    status: "todo",
    dueDate,
  });
  return { planId, taskId };
}

async function deliveriesFor(m, userId) {
  return m.db
    .select({
      notificationId: m.notificationsTable.id,
      kind: m.notificationsTable.kind,
      notificationStatus: m.notificationsTable.status,
      channel: m.notificationDeliveriesTable.channel,
      status: m.notificationDeliveriesTable.status,
      attempts: m.notificationDeliveriesTable.attempts,
      nextAttemptAt: m.notificationDeliveriesTable.nextAttemptAt,
      deliveredAt: m.notificationDeliveriesTable.deliveredAt,
      lastError: m.notificationDeliveriesTable.lastError,
    })
    .from(m.notificationDeliveriesTable)
    .innerJoin(m.notificationsTable, eq(m.notificationsTable.id, m.notificationDeliveriesTable.notificationId))
    .where(eq(m.notificationsTable.userId, userId));
}

test("due notification generation is idempotent and read marking is owner-scoped", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { frequency: "immediate" });
  try {
    await m.db.insert(m.savedOpportunitiesTable).values({
      id: randomUUID(), userId: fixture.userId, opportunityId: fixture.opportunityId,
    });
    const { planId } = await seedTask(m, fixture);
    await m.db.update(m.applicationPlansTable).set({ interviewAt: new Date("2000-11-11T02:00:00.000Z") }).where(eq(m.applicationPlansTable.id, planId));

    await m.generateDueNotifications(NOW);
    let listed = await m.listNotifications(fixture.userId, 10, NOW);
    assert.equal(listed.length, 3);
    const notificationIds = new Set(listed.map((item) => item.id));
    await m.generateDueNotifications(NOW);
    listed = await m.listNotifications(fixture.userId, 10, NOW);
    assert.deepEqual(new Set(listed.map((item) => item.id)), notificationIds);
    assert.deepEqual(new Set(listed.map((item) => item.kind)), new Set(["deadline_reminder", "task_due", "interview_reminder"]));
    assert.equal(listed.every((item) => item.scheduledFor.toISOString() === NOW.toISOString()), true);

    const first = listed[0];
    const read = await m.markNotificationRead(fixture.userId, first.id);
    assert.ok(read?.readAt);
    const readAgain = await m.markNotificationRead(fixture.userId, first.id);
    assert.equal(readAgain.readAt.toISOString(), read.readAt.toISOString());
    assert.equal(await m.markNotificationRead(`other_${fixture.userId}`, first.id), null);
  } finally {
    await cleanup(m, fixture);
  }
});

test("category and channel preferences suppress generation", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: [], inAppEnabled: false, emailEnabled: true });
  try {
    await m.db.insert(m.savedOpportunitiesTable).values({
      id: randomUUID(), userId: fixture.userId, opportunityId: fixture.opportunityId,
    });
    assert.equal(await m.generateDueNotifications(NOW), 0);
    await m.updateNotificationPreferences(fixture.userId, {
      inAppEnabled: false,
      emailEnabled: false,
      frequency: "immediate",
      deadlineReminderDays: [1],
      categories: ["deadlines"],
      timezone: "UTC",
      locale: "en",
    });
    assert.equal(await m.generateDueNotifications(NOW), 0);
  } finally {
    await cleanup(m, fixture);
  }
});

test("all intermediate application status transitions generate idempotent notifications", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["applications"], locale: "ru" });
  try {
    const { planId } = await seedTask(m, fixture);
    await m.db.insert(m.applicationStatusHistoryTable).values([
      {
        id: randomUUID(),
        planId,
        fromStatus: "preparing",
        toStatus: "submitted",
        changedAt: new Date(NOW.getTime() - 60_000),
      },
      {
        id: randomUUID(),
        planId,
        fromStatus: "submitted",
        toStatus: "interview",
        changedAt: NOW,
      },
    ]);
    assert.equal(await m.generateDueNotifications(NOW), 2);
    assert.equal(await m.generateDueNotifications(NOW), 0);
    const listed = await m.listNotifications(fixture.userId, 10);
    assert.equal(listed.length, 2);
    assert.deepEqual(
      new Set(listed.map((item) => item.title)),
      new Set(["Статус заявки: подано", "Статус заявки: собеседование"]),
    );
  } finally {
    await cleanup(m, fixture);
  }
});

test("initial and future application status records do not generate early notifications", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["applications"] });
  try {
    const { planId } = await seedTask(m, fixture);
    await m.db.insert(m.applicationStatusHistoryTable).values([
      {
        id: randomUUID(),
        planId,
        fromStatus: null,
        toStatus: "interested",
        changedAt: new Date(NOW.getTime() - 120_000),
      },
      {
        id: randomUUID(),
        planId,
        fromStatus: "preparing",
        toStatus: "submitted",
        changedAt: new Date(NOW.getTime() + 60_000),
      },
    ]);
    assert.equal(await m.generateDueNotifications(NOW), 0);
    assert.equal((await m.listNotifications(fixture.userId, 10)).length, 0);
    const later = new Date(NOW.getTime() + 60_000);
    assert.equal(await m.generateDueNotifications(later), 1);
    const [notification] = await m.listNotifications(fixture.userId, 10, later);
    assert.equal(notification.title, "Application status: submitted");
  } finally {
    await cleanup(m, fixture);
  }
});

test("deadline, reopened, matching, and application-status hooks are idempotent", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m);
  try {
    await m.db.insert(m.savedOpportunitiesTable).values({
      id: randomUUID(), userId: fixture.userId, opportunityId: fixture.opportunityId,
    });
    const { planId } = await seedTask(m, fixture);
    await m.db.update(m.applicationPlansTable).set({ status: "interview" }).where(eq(m.applicationPlansTable.id, planId));
    const historyId = randomUUID();
    await m.db.insert(m.applicationStatusHistoryTable).values({
      id: historyId,
      planId,
      fromStatus: "preparing",
      toStatus: "submitted",
      changedAt: NOW,
    });
    await m.db.insert(m.matchResultsTable).values({
      id: randomUUID(),
      userId: fixture.userId,
      opportunityId: fixture.opportunityId,
      score: null,
      scoreStatus: "eligible",
    });

    assert.equal(await m.notifyDeadlineChanged({ opportunityId: fixture.opportunityId, version: "deadline-v1", now: NOW }), 1);
    assert.equal(await m.notifyDeadlineChanged({ opportunityId: fixture.opportunityId, version: "deadline-v1", now: NOW }), 0);
    assert.equal(await m.notifyReopened({ opportunityId: fixture.opportunityId, version: "open-v1", now: NOW }), 1);
    assert.equal(await m.notifyReopened({ opportunityId: fixture.opportunityId, version: "open-v1", now: NOW }), 0);
    assert.equal(await m.notifyNewMatching({ opportunityId: fixture.opportunityId, version: "match-v1", now: NOW }), 1);
    assert.equal(await m.notifyNewMatching({ opportunityId: fixture.opportunityId, version: "match-v1", now: NOW }), 0);
    assert.equal(await m.notifyApplicationStatus({
      planId,
      version: historyId,
      now: new Date(NOW.getTime() - 60_000),
    }), 0);
    assert.equal(await m.notifyApplicationStatus({ planId, version: historyId, now: NOW }), 1);
    assert.equal(await m.notifyApplicationStatus({ planId, version: historyId, now: NOW }), 0);
    assert.equal(await m.notifyApplicationStatus({ planId, version: "missing-history", now: NOW }), 0);
    assert.equal((await m.listNotifications(fixture.userId, 10)).length, 4);
    const statusNotification = (await m.listNotifications(fixture.userId, 10))
      .find((item) => item.kind === "application_status");
    assert.equal(statusNotification.title, "Application status: submitted");
  } finally {
    await cleanup(m, fixture);
  }
});

test("unavailable email stays pending with persisted retry timing and no send attempt", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["tasks"], inAppEnabled: false, emailEnabled: true });
  try {
    await seedTask(m, fixture);
    assert.equal(await m.generateDueNotifications(NOW), 1);
    assert.equal(await m.deliverPendingNotifications(NOW, { emailProvider: null }), 0);
    const rows = await deliveriesFor(m, fixture.userId);
    assert.equal(rows.length, 2);
    const inApp = rows.find((row) => row.channel === "in_app");
    const email = rows.find((row) => row.channel === "email");
    assert.equal(inApp.status, "skipped");
    assert.equal(email.status, "pending");
    assert.equal(email.notificationStatus, "pending");
    assert.equal(email.attempts, 0);
    assert.equal(email.nextAttemptAt.toISOString(), "2000-11-10T10:15:00.000Z");
    assert.equal(email.deliveredAt, null);
    assert.match(email.lastError, /no email provider is configured/);
  } finally {
    await cleanup(m, fixture);
  }
});

test("successful in-app delivery marks the notification delivered while unavailable email stays pending", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["tasks"], inAppEnabled: true, emailEnabled: true });
  try {
    await seedTask(m, fixture);
    assert.equal(await m.generateDueNotifications(NOW), 1);
    assert.equal(await m.deliverPendingNotifications(NOW, { emailProvider: null }), 1);
    const rows = await deliveriesFor(m, fixture.userId);
    const inApp = rows.find((row) => row.channel === "in_app");
    const email = rows.find((row) => row.channel === "email");
    assert.equal(inApp.status, "delivered");
    assert.equal(inApp.attempts, 1);
    assert.ok(inApp.deliveredAt);
    assert.equal(email.status, "pending");
    assert.equal(email.attempts, 0);
    assert.equal(email.deliveredAt, null);
    assert.equal(email.nextAttemptAt.toISOString(), "2000-11-10T10:15:00.000Z");
    assert.equal(rows.every((row) => row.notificationStatus === "delivered"), true);
  } finally {
    await cleanup(m, fixture);
  }
});

test("email retries increment attempts and persist sanitized errors before failing", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["tasks"], inAppEnabled: false, emailEnabled: true });
  const secret = "integration-super-secret";
  let sends = 0;
  const provider = {
    isEmailDeliveryAvailable: () => true,
    send: async () => {
      sends += 1;
      throw new Error(`Provider rejected API_KEY=${secret} and Bearer provider-token`);
    },
  };
  try {
    await seedTask(m, fixture);
    assert.equal(await m.generateDueNotifications(NOW), 1);
    assert.equal(await m.deliverPendingNotifications(NOW, { emailProvider: provider }), 1);
    let row = (await deliveriesFor(m, fixture.userId)).find((delivery) => delivery.channel === "email");
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 1);
    assert.equal(row.nextAttemptAt.toISOString(), "2000-11-10T10:02:00.000Z");

    const secondAttempt = new Date("2000-11-10T10:02:00.000Z");
    assert.equal(await m.deliverPendingNotifications(secondAttempt, { emailProvider: provider }), 1);
    row = (await deliveriesFor(m, fixture.userId)).find((delivery) => delivery.channel === "email");
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 2);
    assert.equal(row.nextAttemptAt.toISOString(), "2000-11-10T10:06:00.000Z");

    const thirdAttempt = new Date("2000-11-10T10:06:00.000Z");
    assert.equal(await m.deliverPendingNotifications(thirdAttempt, { emailProvider: provider }), 1);
    assert.equal(await m.deliverPendingNotifications(thirdAttempt, { emailProvider: provider }), 0);
    row = (await deliveriesFor(m, fixture.userId)).find((delivery) => delivery.channel === "email");
    assert.equal(sends, 3);
    assert.equal(row.attempts, 3);
    assert.equal(row.status, "failed");
    assert.equal(row.notificationStatus, "failed");
    assert.equal(row.nextAttemptAt, null);
    assert.equal(row.deliveredAt, null);
    assert.equal(row.lastError.includes(secret), false);
    assert.equal(row.lastError.includes("provider-token"), false);
    assert.match(row.lastError, /redacted/);
  } finally {
    await cleanup(m, fixture);
  }
});

test("pending email recovers after the provider becomes available", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["tasks"], inAppEnabled: false, emailEnabled: true });
  const messages = [];
  const provider = {
    isEmailDeliveryAvailable: () => true,
    send: async (message) => {
      messages.push(message);
      return { providerMessageId: "provider-message-1" };
    },
  };
  try {
    await seedTask(m, fixture);
    assert.equal(await m.generateDueNotifications(NOW), 1);
    assert.equal(await m.deliverPendingNotifications(NOW, { emailProvider: null }), 0);
    assert.equal(await m.deliverPendingNotifications(new Date("2000-11-10T10:14:00.000Z"), { emailProvider: provider }), 0);
    assert.equal(messages.length, 0);
    assert.equal(await m.deliverPendingNotifications(new Date("2000-11-10T10:15:00.000Z"), { emailProvider: provider }), 1);
    const row = (await deliveriesFor(m, fixture.userId)).find((delivery) => delivery.channel === "email");
    assert.equal(row.status, "delivered");
    assert.equal(row.notificationStatus, "delivered");
    assert.equal(row.attempts, 1);
    assert.equal(row.nextAttemptAt, null);
    assert.ok(row.deliveredAt);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].idempotencyKey, `notification:${row.notificationId}:email`);
    assert.equal(messages[0].subject, "Task due: Complete statement");
  } finally {
    await cleanup(m, fixture);
  }
});

test("future scheduled notifications are hidden and cannot be read early", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m);
  const notificationId = randomUUID();
  const scheduledFor = new Date("2000-11-10T10:05:00.000Z");
  try {
    await m.db.insert(m.notificationsTable).values({
      id: notificationId,
      userId: fixture.userId,
      kind: "task_due",
      category: "tasks",
      title: "Scheduled task",
      body: "This notification is not visible yet.",
      dedupeKey: `future-visibility:${notificationId}`,
      scheduledFor,
      createdAt: NOW,
    });
    assert.equal((await m.listNotifications(fixture.userId, 10, NOW)).length, 0);
    assert.equal(await m.markNotificationRead(fixture.userId, notificationId, NOW), null);
    const [visible] = await m.listNotifications(fixture.userId, 10, scheduledFor);
    assert.equal(visible.id, notificationId);
    const read = await m.markNotificationRead(fixture.userId, notificationId, scheduledFor);
    assert.equal(read.readAt.toISOString(), scheduledFor.toISOString());
  } finally {
    await cleanup(m, fixture);
  }
});

test("generated notification text supports English, Russian, and Kazakh", { skip }, async () => {
  const m = await loadModules();
  const fixtures = [];
  const expected = [
    { locale: "en", title: "Task due: Complete statement", body: /Your incomplete application task/ },
    { locale: "ru", title: "Задача требует внимания: Complete statement", body: /Незавершённая задача/ },
    { locale: "kk", title: "Тапсырмаға назар аударыңыз: Complete statement", body: /аяқталмаған өтінім тапсырмасы/ },
  ];
  try {
    for (const item of expected) {
      const fixture = await seed(m, { categories: ["tasks"], locale: item.locale });
      fixtures.push(fixture);
      await seedTask(m, fixture);
    }
    assert.equal(await m.generateDueNotifications(NOW), 3);
    for (const [index, item] of expected.entries()) {
      const [notification] = await m.listNotifications(fixtures[index].userId, 10, NOW);
      assert.equal(notification.title, item.title);
      assert.match(notification.body, item.body);
    }
  } finally {
    await cleanup(m, { userIds: fixtures.flatMap((fixture) => fixture.userIds), opportunityIds: fixtures.flatMap((fixture) => fixture.opportunityIds) });
  }
});

test("new matching notifications are eligibility-filtered and can be scoped to one user", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["opportunities"], frequency: "immediate" });
  const otherEligibleId = `notification_eligible_${randomUUID()}`;
  const notEligibleId = `notification_not_eligible_${randomUUID()}`;
  const insufficientId = `notification_insufficient_${randomUUID()}`;
  fixture.userIds.push(otherEligibleId, notEligibleId, insufficientId);
  try {
    await m.db.insert(m.usersTable).values([
      { id: otherEligibleId, email: `${otherEligibleId}@example.com` },
      { id: notEligibleId, email: `${notEligibleId}@example.com` },
      { id: insufficientId, email: `${insufficientId}@example.com` },
    ]);
    await m.db.insert(m.notificationPreferencesTable).values({
      userId: otherEligibleId,
      inAppEnabled: true,
      emailEnabled: false,
      frequency: "immediate",
      deadlineReminderDays: [1],
      categories: ["opportunities"],
      timezone: "UTC",
      locale: "en",
    });
    await m.db.insert(m.matchResultsTable).values([
      { id: randomUUID(), userId: fixture.userId, opportunityId: fixture.opportunityId, score: null, scoreStatus: "eligible", updatedAt: NOW },
      { id: randomUUID(), userId: otherEligibleId, opportunityId: fixture.opportunityId, score: null, scoreStatus: "potentially_eligible", updatedAt: NOW },
      { id: randomUUID(), userId: notEligibleId, opportunityId: fixture.opportunityId, score: null, scoreStatus: "not_eligible", updatedAt: NOW },
      { id: randomUUID(), userId: insufficientId, opportunityId: fixture.opportunityId, score: null, scoreStatus: "insufficient_information", updatedAt: NOW },
    ]);
    assert.equal(await m.notifyNewMatching({ opportunityId: fixture.opportunityId, version: "all-matches", now: NOW }), 2);
    assert.equal(await m.notifyNewMatching({ opportunityId: fixture.opportunityId, version: "all-matches", now: NOW }), 0);
    assert.equal(await m.notifyNewMatching({
      opportunityId: fixture.opportunityId,
      userId: otherEligibleId,
      version: "scoped-match",
      now: NOW,
    }), 1);
    assert.equal((await m.listNotifications(fixture.userId, 10, NOW)).length, 1);
    assert.equal((await m.listNotifications(otherEligibleId, 10, NOW)).length, 2);
    assert.equal((await m.listNotifications(notEligibleId, 10, NOW)).length, 0);
    assert.equal((await m.listNotifications(insufficientId, 10, NOW)).length, 0);
  } finally {
    await cleanup(m, fixture);
  }
});

test("committed application status changes notify once and plan creation stays silent", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["applications"], frequency: "immediate" });
  try {
    const [opportunity] = await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, fixture.opportunityId));
    const plan = await m.createPlan(fixture.userId, opportunity);
    assert.equal((await m.listNotifications(fixture.userId, 10, new Date())).length, 0);

    const updated = await m.updatePlan(fixture.userId, plan.id, { status: "submitted" });
    assert.equal(updated.status, "submitted");
    let notifications = await m.listNotifications(fixture.userId, 10, new Date());
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].kind, "application_status");
    assert.equal(notifications[0].title, "Application status: submitted");

    await m.updatePlan(fixture.userId, plan.id, { status: "submitted", notes: "No second transition." });
    notifications = await m.listNotifications(fixture.userId, 10, new Date());
    assert.equal(notifications.length, 1);
  } finally {
    await cleanup(m, fixture);
  }
});

test("persisted conservative match transitions notify without repeating unchanged refreshes", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["opportunities"], frequency: "immediate" });
  const eligibleModel = {
    ageMin: 18,
    ageMax: 30,
    citizenship: ["Kazakhstan"],
    educationLevels: ["undergraduate"],
    enrollmentRequired: false,
  };
  try {
    await m.db.update(m.opportunitiesTable)
      .set({ eligibilityModel: eligibleModel })
      .where(eq(m.opportunitiesTable.id, fixture.opportunityId));
    await m.db.insert(m.userProfilesTable).values({
      id: randomUUID(),
      userId: fixture.userId,
      displayName: "Notification student",
      age: 22,
      citizenship: "Kazakhstan",
      country: "Kazakhstan",
      educationLevel: "undergraduate",
      budgetPreference: "free",
    });

    assert.equal((await m.calculateAndPersistMatch(fixture.userId, fixture.opportunityId)).scoreStatus, "eligible");
    assert.equal((await m.listNotifications(fixture.userId, 10, new Date())).length, 1);
    assert.equal((await m.calculateAndPersistMatch(fixture.userId, fixture.opportunityId)).scoreStatus, "eligible");
    assert.equal((await m.listNotifications(fixture.userId, 10, new Date())).length, 1);

    await m.db.update(m.opportunitiesTable)
      .set({ eligibilityModel: { ...eligibleModel, educationLevels: ["graduate"] } })
      .where(eq(m.opportunitiesTable.id, fixture.opportunityId));
    assert.equal((await m.calculateAndPersistMatch(fixture.userId, fixture.opportunityId)).scoreStatus, "not_eligible");
    assert.equal((await m.listNotifications(fixture.userId, 10, new Date())).length, 1);

    await m.db.update(m.opportunitiesTable)
      .set({ eligibilityModel: eligibleModel })
      .where(eq(m.opportunitiesTable.id, fixture.opportunityId));
    assert.equal((await m.calculateAndPersistMatch(fixture.userId, fixture.opportunityId)).scoreStatus, "eligible");
    assert.equal((await m.listNotifications(fixture.userId, 10, new Date())).length, 2);
  } finally {
    await cleanup(m, fixture);
  }
});

test("notification cycles return the earliest future schedule and persist retry rescheduling", { skip }, async () => {
  const m = await loadModules();
  const scheduledFixture = await seed(m, { categories: [] });
  const retryFixture = await seed(m, { categories: ["tasks"], inAppEnabled: false, emailEnabled: true });
  const scheduledId = randomUUID();
  const retryId = randomUUID();
  const scheduledFor = new Date(NOW.getTime() + 5 * 60_000);
  const firstRetryAt = new Date(NOW.getTime() + 15 * 60_000);
  const secondRetryAt = new Date(NOW.getTime() + 30 * 60_000);

  try {
    await m.db.insert(m.notificationsTable).values([
      {
        id: scheduledId,
        userId: scheduledFixture.userId,
        kind: "task_due",
        category: "tasks",
        title: "Scheduled cycle",
        body: "A future notification controls the next cycle.",
        dedupeKey: `cycle-schedule:${scheduledId}`,
        scheduledFor,
        createdAt: NOW,
      },
      {
        id: retryId,
        userId: retryFixture.userId,
        kind: "task_due",
        category: "tasks",
        title: "Retry cycle",
        body: "An unavailable email controls the retry cycle.",
        dedupeKey: `cycle-retry:${retryId}`,
        scheduledFor: NOW,
        createdAt: NOW,
      },
    ]);
    await m.db.insert(m.notificationDeliveriesTable).values({
      id: randomUUID(),
      notificationId: retryId,
      channel: "email",
      status: "pending",
      attempts: 0,
      nextAttemptAt: firstRetryAt,
      lastError: "No email provider is configured.",
    });

    const first = await m.processNotificationCycle(NOW);
    assert.equal(first.delivered, 0);
    assert.equal(first.nextAt.toISOString(), scheduledFor.toISOString());

    const second = await m.processNotificationCycle(scheduledFor);
    assert.equal(second.delivered, 0);
    assert.equal(second.nextAt.toISOString(), firstRetryAt.toISOString());

    const third = await m.processNotificationCycle(firstRetryAt);
    assert.equal(third.delivered, 1);
    assert.equal(third.nextAt.toISOString(), secondRetryAt.toISOString());
    const [email] = await m.db.select().from(m.notificationDeliveriesTable)
      .where(and(
        eq(m.notificationDeliveriesTable.notificationId, retryId),
        eq(m.notificationDeliveriesTable.channel, "email"),
      ));
    assert.equal(email.status, "pending");
    assert.equal(email.attempts, 0);
    assert.equal(email.nextAttemptAt.toISOString(), secondRetryAt.toISOString());
  } finally {
    await cleanup(m, {
      userIds: [...scheduledFixture.userIds, ...retryFixture.userIds],
      opportunityIds: [...scheduledFixture.opportunityIds, ...retryFixture.opportunityIds],
    });
  }
});

test("the running research worker claims and completes notification delivery jobs", { skip }, async () => {
  const m = await loadModules();
  const fixture = await seed(m, { categories: ["tasks"], inAppEnabled: true, emailEnabled: false });
  const notificationId = randomUUID();
  const jobId = randomUUID();
  const previousSyncSetting = process.env.JASA_SYNC_ENABLED;
  process.env.JASA_SYNC_ENABLED = "false";

  try {
    await m.db.insert(m.notificationsTable).values({
      id: notificationId,
      userId: fixture.userId,
      kind: "task_due",
      category: "tasks",
      title: "Worker delivery",
      body: "The worker must materialize and deliver this notification.",
      dedupeKey: `worker-delivery:${notificationId}`,
      scheduledFor: new Date(0),
      createdAt: NOW,
    });
    await m.db.insert(m.researchJobsTable).values({
      id: jobId,
      runId: null,
      kind: "notification",
      sourceKey: "notifications",
      status: "queued",
      attempts: 0,
      maxAttempts: 3,
      availableAt: new Date(0),
    });
    assert.equal(m.startResearchWorker(), true);

    const deadline = Date.now() + 8_000;
    let job;
    let deliveries = [];
    while (Date.now() < deadline) {
      [job] = await m.db.select().from(m.researchJobsTable)
        .where(eq(m.researchJobsTable.id, jobId));
      deliveries = await deliveriesFor(m, fixture.userId);
      if (job?.status === "completed" && deliveries.some((row) => row.channel === "in_app" && row.status === "delivered")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.equal(job?.status, "completed");
    assert.equal(job.attempts, 1);
    assert.equal(job.lockedBy, null);
    assert.ok(job.finishedAt);
    const inApp = deliveries.find((row) => row.channel === "in_app");
    const email = deliveries.find((row) => row.channel === "email");
    assert.equal(inApp?.status, "delivered");
    assert.equal(inApp?.attempts, 1);
    assert.ok(inApp?.deliveredAt);
    assert.equal(email?.status, "skipped");
    assert.equal(email?.attempts, 0);
    assert.equal(inApp?.notificationStatus, "delivered");
  } finally {
    await m.stopResearchWorker();
    if (previousSyncSetting === undefined) delete process.env.JASA_SYNC_ENABLED;
    else process.env.JASA_SYNC_ENABLED = previousSyncSetting;
    await cleanup(m, fixture);
  }
});
