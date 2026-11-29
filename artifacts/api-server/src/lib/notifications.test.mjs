import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./test/ts-extension-hooks.mjs", import.meta.url));

// Pure helpers must be importable without a live database. The pool is lazy;
// these tests never execute a query.
process.env.DATABASE_URL ??= "postgresql://notification_unit:notification_unit@127.0.0.1:1/notification_unit";

const {
  NotificationValidationError,
  buildNotificationDedupeKey,
  isValidNotificationTimezone,
  nextNotificationSchedule,
  updateNotificationPreferences,
} = await import("./notifications.ts");

test("notification dedupe keys are deterministic and scoped by user, kind, entity, date, and version", () => {
  const input = {
    userId: "user-1",
    kind: "deadline_reminder",
    entity: "opportunity:opp-1",
    date: "2026-11-10",
    version: "2026-11-17T08:00:00.000Z:1",
  };
  const key = buildNotificationDedupeKey(input);
  assert.equal(key, buildNotificationDedupeKey({ ...input }));
  assert.equal(JSON.parse(key)[0], "user-1");
  for (const changed of [
    { userId: "user-2" },
    { kind: "deadline_changed" },
    { entity: "opportunity:opp-2" },
    { date: "2026-11-11" },
    { version: "2026-11-18T08:00:00.000Z:1" },
  ]) {
    assert.notEqual(key, buildNotificationDedupeKey({ ...input, ...changed }));
  }
});

test("immediate scheduling preserves the supplied instant", () => {
  const now = new Date("2026-11-10T10:00:00.123Z");
  assert.equal(nextNotificationSchedule(now, "Asia/Almaty", "immediate").toISOString(), now.toISOString());
});

test("daily Almaty digests use the next local 09:00", () => {
  assert.equal(
    nextNotificationSchedule(new Date("2026-11-10T02:00:00Z"), "Asia/Almaty", "daily").toISOString(),
    "2026-11-10T04:00:00.000Z",
  );
  assert.equal(
    nextNotificationSchedule(new Date("2026-11-10T05:00:00Z"), "Asia/Almaty", "daily").toISOString(),
    "2026-11-11T04:00:00.000Z",
  );
});

test("weekly digests use Monday local 09:00, including after Monday's digest", () => {
  assert.equal(
    nextNotificationSchedule(new Date("2026-11-09T02:00:00Z"), "Asia/Almaty", "weekly").toISOString(),
    "2026-11-09T04:00:00.000Z",
  );
  assert.equal(
    nextNotificationSchedule(new Date("2026-11-09T05:00:00Z"), "Asia/Almaty", "weekly").toISOString(),
    "2026-11-16T04:00:00.000Z",
  );
  assert.equal(
    nextNotificationSchedule(new Date("2026-11-11T12:00:00Z"), "Asia/Almaty", "weekly").toISOString(),
    "2026-11-16T04:00:00.000Z",
  );
});

test("scheduling follows IANA DST transitions rather than a fixed UTC offset", () => {
  const before = nextNotificationSchedule(new Date("2026-03-08T08:00:00Z"), "America/New_York", "daily");
  const after = nextNotificationSchedule(new Date("2026-03-08T14:00:00Z"), "America/New_York", "daily");
  assert.equal(before.toISOString(), "2026-03-08T13:00:00.000Z");
  assert.equal(after.toISOString(), "2026-03-09T13:00:00.000Z");
  for (const value of [before, after]) {
    const hour = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(value);
    assert.equal(hour, "09");
  }
});

test("timezone validation accepts IANA names and rejects invented zones and offsets", () => {
  assert.equal(isValidNotificationTimezone("Asia/Almaty"), true);
  assert.equal(isValidNotificationTimezone("America/New_York"), true);
  assert.equal(isValidNotificationTimezone("UTC"), true);
  assert.equal(isValidNotificationTimezone("Mars/Olympus"), false);
  assert.equal(isValidNotificationTimezone("UTC+5"), false);
  assert.equal(isValidNotificationTimezone(""), false);
});

test("preference updates reject an invalid IANA timezone before touching the database", async () => {
  await assert.rejects(
    updateNotificationPreferences("user-1", {
      inAppEnabled: true,
      emailEnabled: false,
      frequency: "daily",
      deadlineReminderDays: [7, 1],
      categories: ["deadlines"],
      timezone: "Mars/Olympus",
      locale: "en",
    }),
    NotificationValidationError,
  );
});
