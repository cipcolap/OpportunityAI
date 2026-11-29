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

function preferences(locale = "en") {
  return {
    inAppEnabled: true,
    emailEnabled: false,
    frequency: "immediate",
    deadlineReminderDays: [7, 1],
    categories: ["deadlines", "applications", "tasks", "opportunities"],
    timezone: "Asia/Almaty",
    locale,
  };
}

async function seedNotification(m, userId, suffix, scheduledFor = new Date(0)) {
  const notificationId = `notification-http-${suffix}`;
  await m.db.insert(m.notificationsTable).values({
    id: notificationId,
    userId,
    kind: "task_due",
    category: "tasks",
    title: `Task due ${suffix}`,
    body: `Complete the application task for ${suffix}.`,
    dedupeKey: `notification-http:${suffix}`,
    status: "delivered",
    scheduledFor,
    createdAt: scheduledFor,
  });
  await m.db.insert(m.notificationDeliveriesTable).values([
    {
      id: `notification-http-in-app-${suffix}`,
      notificationId,
      channel: "in_app",
      status: "delivered",
      attempts: 1,
      deliveredAt: scheduledFor,
    },
    {
      id: `notification-http-email-${suffix}`,
      notificationId,
      channel: "email",
      status: "skipped",
      attempts: 0,
      lastError: "Email delivery is disabled for this fixture.",
    },
  ]);
  return notificationId;
}

test("notification preferences, localized settings, visibility, and read ownership work over HTTP", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID();
  const ownerId = await seedUser(m, "notificationowner", suffix);
  const strangerId = await seedUser(m, "notificationstranger", suffix);
  const ownerNotificationId = await seedNotification(m, ownerId, `${suffix}-owner`);
  const futureNotificationId = await seedNotification(
    m,
    ownerId,
    `${suffix}-future`,
    new Date("2999-01-01T00:00:00.000Z"),
  );
  const strangerNotificationId = await seedNotification(m, strangerId, `${suffix}-stranger`);
  try {
    const anonymousPreferences = await api.request("GET", "/notification-preferences");
    assert.equal(anonymousPreferences.status, 401);
    const anonymousUpdate = await api.request("PUT", "/notification-preferences", {
      body: preferences(),
    });
    assert.equal(anonymousUpdate.status, 401);
    const anonymousList = await api.request("GET", "/notifications");
    assert.equal(anonymousList.status, 401);
    const anonymousRead = await api.request("POST", `/notifications/${ownerNotificationId}/read`);
    assert.equal(anonymousRead.status, 401);

    const initial = await api.request("GET", "/notification-preferences", { userId: ownerId });
    assert.equal(initial.status, 200, initial.text);
    const initialPreferences = m.GetNotificationPreferencesResponse.parse(initial.json);
    assert.equal(initialPreferences.locale, "en");
    assert.equal(initialPreferences.frequency, "daily");
    assert.equal(initialPreferences.inAppEnabled, true);
    assert.equal(initialPreferences.emailEnabled, false);
    assert.deepEqual(initialPreferences.deadlineReminderDays, [1, 7]);
    assert.equal(initialPreferences.timezone, "Asia/Almaty");
    assert.equal(typeof initialPreferences.emailDeliveryAvailable, "boolean");

    for (const locale of ["en", "ru", "kk"]) {
      const updated = await api.request("PUT", "/notification-preferences", {
        userId: ownerId,
        body: preferences(locale),
      });
      assert.equal(updated.status, 200, updated.text);
      const parsed = m.UpdateNotificationPreferencesResponse.parse(updated.json);
      assert.equal(parsed.locale, locale);
      assert.equal(parsed.frequency, "immediate");
      assert.equal(parsed.timezone, "Asia/Almaty");

      const readBack = await api.request("GET", "/notification-preferences", { userId: ownerId });
      assert.equal(readBack.status, 200, readBack.text);
      assert.equal(m.GetNotificationPreferencesResponse.parse(readBack.json).locale, locale);
    }

    const strangerPreferences = await api.request("GET", "/notification-preferences", { userId: strangerId });
    assert.equal(strangerPreferences.status, 200, strangerPreferences.text);
    assert.equal(m.GetNotificationPreferencesResponse.parse(strangerPreferences.json).locale, "en");

    const invalidTimezone = await api.request("PUT", "/notification-preferences", {
      userId: ownerId,
      body: { ...preferences("ru"), timezone: "Mars/Olympus_Mons" },
    });
    assert.equal(invalidTimezone.status, 400);
    assert.match(invalidTimezone.json.error, /valid IANA timezone/);

    const { locale: _locale, ...missingLocale } = preferences();
    const invalidBody = await api.request("PUT", "/notification-preferences", {
      userId: ownerId,
      body: missingLocale,
    });
    assert.equal(invalidBody.status, 400);

    const preserved = await api.request("GET", "/notification-preferences", { userId: ownerId });
    assert.equal(preserved.status, 200, preserved.text);
    assert.equal(m.GetNotificationPreferencesResponse.parse(preserved.json).locale, "kk");

    const ownerList = await api.request("GET", "/notifications?limit=1", { userId: ownerId });
    assert.equal(ownerList.status, 200, ownerList.text);
    const ownerNotifications = m.GetNotificationsResponse.parse(ownerList.json);
    assert.equal(ownerNotifications.length, 1);
    assert.equal(ownerNotifications[0].id, ownerNotificationId);
    assert.equal(ownerNotifications.some((item) => item.id === futureNotificationId), false);
    assert.equal(ownerNotifications.some((item) => item.id === strangerNotificationId), false);
    assert.deepEqual(
      ownerNotifications[0].deliveries.map((delivery) => [delivery.channel, delivery.status]),
      [["email", "skipped"], ["in_app", "delivered"]],
    );

    const strangerList = await api.request("GET", "/notifications", { userId: strangerId });
    assert.equal(strangerList.status, 200, strangerList.text);
    const strangerNotifications = m.GetNotificationsResponse.parse(strangerList.json);
    assert.deepEqual(strangerNotifications.map((item) => item.id), [strangerNotificationId]);

    for (const limit of [0, 101]) {
      const invalidList = await api.request("GET", `/notifications?limit=${limit}`, { userId: ownerId });
      assert.equal(invalidList.status, 400);
    }

    const missingRead = await api.request("POST", `/notifications/${randomUUID()}/read`, { userId: ownerId });
    assert.equal(missingRead.status, 404);
    const foreignRead = await api.request("POST", `/notifications/${ownerNotificationId}/read`, {
      userId: strangerId,
    });
    assert.equal(foreignRead.status, 404);
    const futureRead = await api.request("POST", `/notifications/${futureNotificationId}/read`, {
      userId: ownerId,
    });
    assert.equal(futureRead.status, 404);

    const read = await api.request("POST", `/notifications/${ownerNotificationId}/read`, { userId: ownerId });
    assert.equal(read.status, 200, read.text);
    const readNotification = m.MarkNotificationReadResponse.parse(read.json);
    assert.equal(readNotification.id, ownerNotificationId);
    assert.ok(readNotification.readAt);
    assert.equal(readNotification.deliveries.length, 2);

    const repeatedRead = await api.request("POST", `/notifications/${ownerNotificationId}/read`, {
      userId: ownerId,
    });
    assert.equal(repeatedRead.status, 200, repeatedRead.text);
    const repeatedNotification = m.MarkNotificationReadResponse.parse(repeatedRead.json);
    assert.equal(repeatedNotification.readAt.toISOString(), readNotification.readAt.toISOString());

    const afterRead = await api.request("GET", "/notifications", { userId: ownerId });
    assert.equal(afterRead.status, 200, afterRead.text);
    const afterReadNotification = m.GetNotificationsResponse.parse(afterRead.json)[0];
    assert.equal(afterReadNotification.id, ownerNotificationId);
    assert.equal(afterReadNotification.readAt.toISOString(), readNotification.readAt.toISOString());
  } finally {
    await api.close();
    await cleanup(m, { userIds: [ownerId, strangerId] });
  }
});
