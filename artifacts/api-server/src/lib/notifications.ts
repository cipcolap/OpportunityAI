import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import {
  GetNotificationsQueryParams,
  UpdateNotificationPreferencesBody,
  type Notification,
  type NotificationCategory,
  type NotificationDelivery,
  type NotificationDeliveryChannel,
  type NotificationKind,
  type NotificationPreferences,
  type NotificationPreferencesFrequency,
  type NotificationPreferencesInput,
  type NotificationStatus,
} from "@workspace/api-zod";
import {
  applicationPlansTable,
  applicationStatusHistoryTable,
  applicationTasksTable,
  db,
  matchResultsTable,
  notificationDeliveriesTable,
  notificationPreferencesTable,
  notificationsTable,
  opportunitiesTable,
  savedOpportunitiesTable,
} from "@workspace/db";
import { deliverPendingNotifications, isEmailDeliveryAvailable } from "./notification-delivery.ts";
import { enqueueNotificationJob } from "./research-engine/queue.ts";

export {
  configureEmailDeliveryProvider,
  deliverPendingNotifications,
  enqueueNotificationJobs,
  isEmailDeliveryAvailable,
  type EmailDeliveryProvider,
} from "./notification-delivery.ts";

const DEFAULT_TIMEZONE = "Asia/Almaty";
const DEFAULT_FREQUENCY: NotificationPreferencesFrequency = "daily";
const DEFAULT_DEADLINE_DAYS = [7, 1] as const;
const DEFAULT_CATEGORIES: readonly NotificationCategory[] = [
  "deadlines",
  "applications",
  "tasks",
  "opportunities",
];
const INTERVIEW_LEAD_MS = 24 * 60 * 60 * 1_000;
const TERMINAL_PLAN_STATUSES = new Set(["accepted", "rejected", "withdrawn"]);
const CLOSED_OPPORTUNITY_STATUSES = new Set([
  "expired",
  "closed",
  "cancelled",
  "canceled",
  "inactive",
  "not_an_opportunity",
]);

type NotificationLocale = "en" | "ru" | "kk";
type NotificationMessageInput = {
  title: string;
  taskTitle?: string;
  date?: Date;
  days?: number;
  status?: string;
  deadlineRemoved?: boolean;
};
type FormattedNotificationMessageInput = Omit<NotificationMessageInput, "date" | "status"> & {
  date?: string;
  status?: string;
};
type NotificationCopy = {
  deadlineReminder: (input: FormattedNotificationMessageInput) => { title: string; body: string };
  deadlineChanged: (input: FormattedNotificationMessageInput) => { title: string; body: string };
  reopened: (input: FormattedNotificationMessageInput) => { title: string; body: string };
  taskDue: (input: FormattedNotificationMessageInput) => { title: string; body: string };
  interviewReminder: (input: FormattedNotificationMessageInput) => { title: string; body: string };
  newMatching: (input: FormattedNotificationMessageInput) => { title: string; body: string };
  applicationStatus: (input: FormattedNotificationMessageInput) => { title: string; body: string };
};

const NOTIFICATION_COPY: Record<NotificationLocale, NotificationCopy> = {
  en: {
    deadlineReminder: ({ title, date, days }) => ({
      title: `Deadline approaching: ${title}`,
      body: `Application deadline for "${title}": ${date}. Reminder offset: ${days} day(s).`,
    }),
    deadlineChanged: ({ title, date, deadlineRemoved }) => ({
      title: `Deadline changed: ${title}`,
      body: deadlineRemoved
        ? `The application deadline for "${title}" has been removed.`
        : `The application deadline for "${title}" is now ${date}.`,
    }),
    reopened: ({ title }) => ({
      title: `Opportunity reopened: ${title}`,
      body: `"${title}" is open for applications again.`,
    }),
    taskDue: ({ taskTitle, date }) => ({
      title: `Task due: ${taskTitle}`,
      body: `Your incomplete application task "${taskTitle}" is due ${date}.`,
    }),
    interviewReminder: ({ title, date }) => ({
      title: `Interview reminder: ${title}`,
      body: `Your interview for "${title}" is scheduled for ${date}.`,
    }),
    newMatching: ({ title }) => ({
      title: `New potential match: ${title}`,
      body: `"${title}" may fit your profile. Review the eligibility evidence before applying.`,
    }),
    applicationStatus: ({ title, status }) => ({
      title: `Application status: ${status}`,
      body: `Your application for "${title}" is now ${status}.`,
    }),
  },
  ru: {
    deadlineReminder: ({ title, date, days }) => ({
      title: `Приближается срок: ${title}`,
      body: `Крайний срок заявки «${title}»: ${date}. Напоминание настроено за ${days} дн.`,
    }),
    deadlineChanged: ({ title, date, deadlineRemoved }) => ({
      title: `Срок изменён: ${title}`,
      body: deadlineRemoved
        ? `Крайний срок заявки «${title}» удалён.`
        : `Новый крайний срок заявки «${title}»: ${date}.`,
    }),
    reopened: ({ title }) => ({
      title: `Приём заявок возобновлён: ${title}`,
      body: `«${title}» снова открыта для заявок.`,
    }),
    taskDue: ({ taskTitle, date }) => ({
      title: `Задача требует внимания: ${taskTitle}`,
      body: `Незавершённая задача по заявке «${taskTitle}» должна быть выполнена ${date}.`,
    }),
    interviewReminder: ({ title, date }) => ({
      title: `Напоминание о собеседовании: ${title}`,
      body: `Собеседование по программе «${title}» назначено на ${date}.`,
    }),
    newMatching: ({ title }) => ({
      title: `Новая возможная подходящая программа: ${title}`,
      body: `«${title}» может подойти вашему профилю. Проверьте подтверждающие требования перед подачей заявки.`,
    }),
    applicationStatus: ({ title, status }) => ({
      title: `Статус заявки: ${status}`,
      body: `Статус вашей заявки на «${title}»: ${status}.`,
    }),
  },
  kk: {
    deadlineReminder: ({ title, date, days }) => ({
      title: `Мерзім жақындап келеді: ${title}`,
      body: `«${title}» өтінімінің соңғы мерзімі: ${date}. Еске салғыш мерзімге дейін ${days} күн қалды.`,
    }),
    deadlineChanged: ({ title, date, deadlineRemoved }) => ({
      title: `Мерзім өзгерді: ${title}`,
      body: deadlineRemoved
        ? `«${title}» өтінімінің соңғы мерзімі алып тасталды.`
        : `«${title}» өтінімінің жаңа соңғы мерзімі: ${date}.`,
    }),
    reopened: ({ title }) => ({
      title: `Өтінім қабылдау қайта басталды: ${title}`,
      body: `«${title}» үшін өтінімдер қайтадан қабылданып жатыр.`,
    }),
    taskDue: ({ taskTitle, date }) => ({
      title: `Тапсырмаға назар аударыңыз: ${taskTitle}`,
      body: `«${taskTitle}» аяқталмаған өтінім тапсырмасы ${date} мерзімінде орындалуы керек.`,
    }),
    interviewReminder: ({ title, date }) => ({
      title: `Сұхбат туралы еске салғыш: ${title}`,
      body: `«${title}» бағдарламасы бойынша сұхбат ${date} күні белгіленген.`,
    }),
    newMatching: ({ title }) => ({
      title: `Жаңа ықтимал сәйкес бағдарлама: ${title}`,
      body: `«${title}» сіздің профиліңізге сәйкес келуі мүмкін. Өтінім беру алдында талаптардың растауларын тексеріңіз.`,
    }),
    applicationStatus: ({ title, status }) => ({
      title: `Өтінім мәртебесі: ${status}`,
      body: `«${title}» бағдарламасына берген өтініміңіздің мәртебесі: ${status}.`,
    }),
  },
};

const APPLICATION_STATUS_COPY: Record<NotificationLocale, Record<string, string>> = {
  en: {
    interested: "interested",
    preparing: "preparing",
    ready_to_submit: "ready to submit",
    submitted: "submitted",
    interview: "interview",
    accepted: "accepted",
    rejected: "rejected",
    withdrawn: "withdrawn",
  },
  ru: {
    interested: "интересует",
    preparing: "готовится",
    ready_to_submit: "готово к подаче",
    submitted: "подано",
    interview: "собеседование",
    accepted: "принято",
    rejected: "отклонено",
    withdrawn: "отозвано",
  },
  kk: {
    interested: "қызығушылық танытуда",
    preparing: "дайындалып жатыр",
    ready_to_submit: "тапсыруға дайын",
    submitted: "тапсырылды",
    interview: "сұхбат",
    accepted: "қабылданды",
    rejected: "қабылданбады",
    withdrawn: "қайтарып алынды",
  },
};

const LOCALE_TAGS: Record<NotificationLocale, string> = {
  en: "en-US",
  ru: "ru-RU",
  kk: "kk-KZ",
};

type StoredPreferences = typeof notificationPreferencesTable.$inferSelect;
type PreferenceInput = {
  inAppEnabled?: boolean | null;
  emailEnabled?: boolean | null;
  frequency?: string | null;
  deadlineReminderDays?: number[] | null;
  categories?: string[] | null;
  timezone?: string | null;
  locale?: string | null;
};

type PreferenceSettings = {
  inAppEnabled: boolean;
  emailEnabled: boolean;
  frequency: NotificationPreferencesFrequency;
  deadlineReminderDays: number[];
  categories: NotificationCategory[];
  timezone: string;
  locale: NotificationLocale;
};

type NotificationRow = typeof notificationsTable.$inferSelect;
type DeliveryRow = typeof notificationDeliveriesTable.$inferSelect;

type NewNotification = {
  userId: string;
  kind: NotificationKind;
  category: NotificationCategory;
  title: string;
  body: string;
  opportunityId: string | null;
  planId: string | null;
  dedupeKey: string;
  scheduledFor: Date;
  createdAt: Date;
};

export class NotificationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationValidationError";
  }
}

function checkedNow(now: Date): Date {
  if (!Number.isFinite(now.getTime())) throw new TypeError("Notification time must be a valid Date.");
  return now;
}

export function isValidNotificationTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 80 || value.trim() !== value) return false;
  try {
    // Intl validates IANA names and rejects numeric offsets and invented zones.
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function storedTimezone(value: string): string {
  return isValidNotificationTimezone(value) ? value : DEFAULT_TIMEZONE;
}

function storedLocale(value: unknown): NotificationLocale {
  return value === "ru" || value === "kk" ? value : "en";
}

function formatNotificationDate(date: Date, preferences: PreferenceSettings): string {
  return new Intl.DateTimeFormat(LOCALE_TAGS[preferences.locale], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: preferences.timezone,
  }).format(date);
}

function localizedMessage(
  kind: NotificationKind,
  input: NotificationMessageInput,
  preferences: PreferenceSettings,
): { title: string; body: string } {
  const resolved = {
    ...input,
    date: input.date ? formatNotificationDate(input.date, preferences) : undefined,
    status: input.status
      ? APPLICATION_STATUS_COPY[preferences.locale][input.status] ?? input.status.replace(/_/g, " ")
      : undefined,
  };
  const copy = NOTIFICATION_COPY[preferences.locale];
  switch (kind) {
    case "deadline_reminder": return copy.deadlineReminder(resolved);
    case "deadline_changed": return copy.deadlineChanged(resolved);
    case "reopened": return copy.reopened(resolved);
    case "task_due": return copy.taskDue(resolved);
    case "interview_reminder": return copy.interviewReminder(resolved);
    case "new_matching": return copy.newMatching(resolved);
    case "application_status": return copy.applicationStatus(resolved);
  }
}

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function zonedParts(date: Date, timezone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

function utcGuess(parts: ZonedParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** Resolve a wall-clock time in an IANA zone without relying on the host zone. */
function zonedTimeToUtc(parts: ZonedParts, timezone: string): Date {
  const desired = utcGuess(parts);
  const firstOffset = utcGuess(zonedParts(new Date(desired), timezone)) - desired;
  const candidate = desired - firstOffset;
  const secondOffset = utcGuess(zonedParts(new Date(candidate), timezone)) - candidate;
  return new Date(desired - secondOffset);
}

function localNine(date: Date, timezone: string): Date {
  const local = zonedParts(date, timezone);
  return zonedTimeToUtc({ ...local, hour: 9, minute: 0, second: 0 }, timezone);
}

function addLocalDays(date: Date, days: number, timezone: string): Date {
  const local = zonedParts(date, timezone);
  return zonedTimeToUtc({
    year: local.year,
    month: local.month,
    day: local.day + days,
    hour: 9,
    minute: 0,
    second: 0,
  }, timezone);
}

function localDateKey(date: Date, timezone: string): string {
  const local = zonedParts(date, timezone);
  return `${String(local.year).padStart(4, "0")}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
}

/**
 * Immediate notifications are due now. Digests use the next local 09:00;
 * weekly digests use Monday. The calculation is pure and host-timezone neutral.
 */
export function nextNotificationSchedule(
  now: Date,
  timezone: string,
  frequency: NotificationPreferencesFrequency,
): Date {
  checkedNow(now);
  if (!isValidNotificationTimezone(timezone)) {
    throw new NotificationValidationError("Timezone must be a valid IANA timezone.");
  }
  if (frequency !== "immediate" && frequency !== "daily" && frequency !== "weekly") {
    throw new NotificationValidationError("Notification frequency must be immediate, daily, or weekly.");
  }
  if (frequency === "immediate") return new Date(now.getTime());

  let candidate = localNine(now, timezone);
  if (frequency === "daily") {
    if (candidate < now) candidate = addLocalDays(candidate, 1, timezone);
    return candidate;
  }

  const local = zonedParts(now, timezone);
  const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
  // JavaScript weekday: Sunday=0; ISO Monday=1.
  const isoWeekday = weekday === 0 ? 7 : weekday;
  let daysUntilMonday = (8 - isoWeekday) % 7;
  if (daysUntilMonday === 0 && candidate < now) daysUntilMonday = 7;
  if (daysUntilMonday > 0) candidate = addLocalDays(candidate, daysUntilMonday, timezone);
  return candidate;
}

/** Collision-safe, deterministic identity for one user-visible event. */
export function buildNotificationDedupeKey(input: {
  userId: string;
  kind: NotificationKind;
  entity: string;
  date: string;
  version: string;
}): string {
  return JSON.stringify([input.userId, input.kind, input.entity, input.date, input.version]);
}

function normalizePreferences(row?: PreferenceInput): PreferenceSettings {
  const frequency = row?.frequency;
  const deadlineReminderDays = row?.deadlineReminderDays
    ? [...new Set(row.deadlineReminderDays.filter((days) => Number.isInteger(days) && days >= 0 && days <= 90))]
      .sort((a, b) => a - b)
      .slice(0, 8)
    : [...DEFAULT_DEADLINE_DAYS];
  const categories = row?.categories
    ? DEFAULT_CATEGORIES.filter((category) => row.categories?.includes(category))
    : [...DEFAULT_CATEGORIES];
  return {
    inAppEnabled: row?.inAppEnabled ?? true,
    emailEnabled: row?.emailEnabled ?? false,
    frequency: frequency === "immediate" || frequency === "weekly" ? frequency : DEFAULT_FREQUENCY,
    deadlineReminderDays,
    categories,
    timezone: storedTimezone(row?.timezone ?? DEFAULT_TIMEZONE),
    locale: storedLocale(row?.locale),
  };
}

function preferencesDto(row: StoredPreferences): NotificationPreferences {
  const preferences = normalizePreferences(row);
  return {
    ...preferences,
    emailDeliveryAvailable: isEmailDeliveryAvailable(),
    updatedAt: row.updatedAt,
  };
}

export async function getNotificationPreferences(userId: string): Promise<NotificationPreferences> {
  const [existing] = await db
    .select()
    .from(notificationPreferencesTable)
    .where(eq(notificationPreferencesTable.userId, userId));
  if (existing) return preferencesDto(existing);

  const defaults = normalizePreferences();
  const now = new Date();
  const [created] = await db
    .insert(notificationPreferencesTable)
    .values({ userId, ...defaults, updatedAt: now })
    .onConflictDoNothing({ target: notificationPreferencesTable.userId })
    .returning();
  if (created) return preferencesDto(created);

  // Another request initialized the defaults between the select and insert.
  const [concurrent] = await db
    .select()
    .from(notificationPreferencesTable)
    .where(eq(notificationPreferencesTable.userId, userId));
  return concurrent
    ? preferencesDto(concurrent)
    : { ...defaults, emailDeliveryAvailable: isEmailDeliveryAvailable(), updatedAt: now };
}

export async function updateNotificationPreferences(
  userId: string,
  input: NotificationPreferencesInput,
): Promise<NotificationPreferences> {
  const parsed = UpdateNotificationPreferencesBody.safeParse(input);
  if (!parsed.success) throw new NotificationValidationError("Invalid notification preferences.");
  if (!isValidNotificationTimezone(parsed.data.timezone)) {
    throw new NotificationValidationError("Timezone must be a valid IANA timezone.");
  }
  const deadlineReminderDays = [...new Set(parsed.data.deadlineReminderDays)].sort((a, b) => a - b);
  const categories = DEFAULT_CATEGORIES.filter((category) => parsed.data.categories.includes(category));
  const [row] = await db
    .insert(notificationPreferencesTable)
    .values({
      userId,
      inAppEnabled: parsed.data.inAppEnabled,
      emailEnabled: parsed.data.emailEnabled,
      frequency: parsed.data.frequency,
      deadlineReminderDays,
      categories,
      timezone: parsed.data.timezone,
      locale: parsed.data.locale,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: notificationPreferencesTable.userId,
      set: {
        inAppEnabled: parsed.data.inAppEnabled,
        emailEnabled: parsed.data.emailEnabled,
        frequency: parsed.data.frequency,
        deadlineReminderDays,
        categories,
        timezone: parsed.data.timezone,
        locale: parsed.data.locale,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("The notification preferences write returned no row.");
  return preferencesDto(row);
}

function deliveryDto(row: DeliveryRow): NotificationDelivery {
  return {
    channel: row.channel as NotificationDeliveryChannel,
    status: row.status as NotificationDelivery["status"],
    attempts: row.attempts,
    deliveredAt: row.deliveredAt,
    lastError: row.lastError,
  };
}

function notificationDto(row: NotificationRow, deliveries: DeliveryRow[]): Notification {
  return {
    id: row.id,
    kind: row.kind as NotificationKind,
    category: row.category as NotificationCategory,
    title: row.title,
    body: row.body,
    opportunityId: row.opportunityId,
    planId: row.planId,
    status: row.status as NotificationStatus,
    scheduledFor: row.scheduledFor,
    readAt: row.readAt,
    createdAt: row.createdAt,
    deliveries: deliveries.map(deliveryDto),
  };
}

async function deliveriesFor(notificationIds: string[]): Promise<Map<string, DeliveryRow[]>> {
  const grouped = new Map<string, DeliveryRow[]>();
  if (notificationIds.length === 0) return grouped;
  const rows = await db
    .select()
    .from(notificationDeliveriesTable)
    .where(inArray(notificationDeliveriesTable.notificationId, notificationIds))
    .orderBy(asc(notificationDeliveriesTable.channel));
  for (const row of rows) {
    const entries = grouped.get(row.notificationId) ?? [];
    entries.push(row);
    grouped.set(row.notificationId, entries);
  }
  return grouped;
}

export async function listNotifications(
  userId: string,
  limit = 30,
  now: Date = new Date(),
): Promise<Notification[]> {
  checkedNow(now);
  const parsedLimit = GetNotificationsQueryParams.parse({ limit }).limit;
  const rows = await db
    .select()
    .from(notificationsTable)
    .where(and(
      eq(notificationsTable.userId, userId),
      lte(notificationsTable.scheduledFor, now),
    ))
    .orderBy(desc(notificationsTable.scheduledFor), desc(notificationsTable.id))
    .limit(parsedLimit);
  const deliveries = await deliveriesFor(rows.map((row) => row.id));
  return rows.map((row) => notificationDto(row, deliveries.get(row.id) ?? []));
}

export async function markNotificationRead(
  userId: string,
  id: string,
  now: Date = new Date(),
): Promise<Notification | null> {
  checkedNow(now);
  const [row] = await db
    .update(notificationsTable)
    .set({ readAt: sql`coalesce(${notificationsTable.readAt}, ${now})` })
    .where(and(
      eq(notificationsTable.id, id),
      eq(notificationsTable.userId, userId),
      lte(notificationsTable.scheduledFor, now),
    ))
    .returning();
  if (!row) return null;
  const deliveries = await deliveriesFor([id]);
  return notificationDto(row, deliveries.get(id) ?? []);
}

function preferencesAllowCategory(preferences: PreferenceSettings, category: NotificationCategory): boolean {
  return preferences.categories.includes(category) && (preferences.inAppEnabled || preferences.emailEnabled);
}

function scheduledFor(preferences: PreferenceSettings, now: Date, notAfter?: Date): Date {
  const schedule = nextNotificationSchedule(now, preferences.timezone, preferences.frequency);
  // A digest must not arrive after the deadline, task due time, or interview.
  // Urgent catch-up reminders therefore fall back to immediate delivery.
  return notAfter && schedule > notAfter ? new Date(now.getTime()) : schedule;
}

async function insertNotifications(candidates: NewNotification[], now: Date): Promise<number> {
  if (candidates.length === 0) return 0;
  const inserted = await db
    .insert(notificationsTable)
    .values(candidates.map((candidate) => ({ ...candidate, id: randomUUID() })))
    .onConflictDoNothing({ target: [notificationsTable.userId, notificationsTable.dedupeKey] })
    .returning({ id: notificationsTable.id });
  if (inserted.length > 0) await enqueueNotificationJob({ availableAt: now });
  return inserted.length;
}

/** Generate catch-up-safe deadline, task, and interview reminders. */
export async function generateDueNotifications(now: Date = new Date()): Promise<number> {
  checkedNow(now);
  const [savedRows, planRows, taskRows, interviewRows, statusRows] = await Promise.all([
    db
      .select({
        userId: savedOpportunitiesTable.userId,
        opportunityId: opportunitiesTable.id,
        planId: sql<string | null>`null`,
        title: opportunitiesTable.title,
        deadline: opportunitiesTable.deadline,
        availabilityStatus: opportunitiesTable.availabilityStatus,
        planStatus: sql<string | null>`null`,
        inAppEnabled: notificationPreferencesTable.inAppEnabled,
        emailEnabled: notificationPreferencesTable.emailEnabled,
        frequency: notificationPreferencesTable.frequency,
        deadlineReminderDays: notificationPreferencesTable.deadlineReminderDays,
        categories: notificationPreferencesTable.categories,
        timezone: notificationPreferencesTable.timezone,
        locale: notificationPreferencesTable.locale,
      })
      .from(savedOpportunitiesTable)
      .innerJoin(opportunitiesTable, eq(opportunitiesTable.id, savedOpportunitiesTable.opportunityId))
      .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, savedOpportunitiesTable.userId))
      .where(isNotNull(opportunitiesTable.deadline)),
    db
      .select({
        userId: applicationPlansTable.userId,
        opportunityId: opportunitiesTable.id,
        planId: applicationPlansTable.id,
        title: opportunitiesTable.title,
        deadline: opportunitiesTable.deadline,
        availabilityStatus: opportunitiesTable.availabilityStatus,
        planStatus: applicationPlansTable.status,
        inAppEnabled: notificationPreferencesTable.inAppEnabled,
        emailEnabled: notificationPreferencesTable.emailEnabled,
        frequency: notificationPreferencesTable.frequency,
        deadlineReminderDays: notificationPreferencesTable.deadlineReminderDays,
        categories: notificationPreferencesTable.categories,
        timezone: notificationPreferencesTable.timezone,
        locale: notificationPreferencesTable.locale,
      })
      .from(applicationPlansTable)
      .innerJoin(opportunitiesTable, eq(opportunitiesTable.id, applicationPlansTable.opportunityId))
      .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, applicationPlansTable.userId))
      .where(isNotNull(opportunitiesTable.deadline)),
    db
      .select({
        userId: applicationPlansTable.userId,
        opportunityId: opportunitiesTable.id,
        planId: applicationPlansTable.id,
        planStatus: applicationPlansTable.status,
        taskId: applicationTasksTable.id,
        taskTitle: applicationTasksTable.title,
        taskStatus: applicationTasksTable.status,
        dueDate: applicationTasksTable.dueDate,
        inAppEnabled: notificationPreferencesTable.inAppEnabled,
        emailEnabled: notificationPreferencesTable.emailEnabled,
        frequency: notificationPreferencesTable.frequency,
        categories: notificationPreferencesTable.categories,
        timezone: notificationPreferencesTable.timezone,
        locale: notificationPreferencesTable.locale,
      })
      .from(applicationTasksTable)
      .innerJoin(applicationPlansTable, eq(applicationPlansTable.id, applicationTasksTable.planId))
      .innerJoin(opportunitiesTable, eq(opportunitiesTable.id, applicationPlansTable.opportunityId))
      .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, applicationPlansTable.userId))
      .where(and(isNotNull(applicationTasksTable.dueDate), sql`lower(${applicationTasksTable.status}) <> 'completed'`)),
    db
      .select({
        userId: applicationPlansTable.userId,
        opportunityId: opportunitiesTable.id,
        planId: applicationPlansTable.id,
        planStatus: applicationPlansTable.status,
        opportunityTitle: opportunitiesTable.title,
        interviewAt: applicationPlansTable.interviewAt,
        inAppEnabled: notificationPreferencesTable.inAppEnabled,
        emailEnabled: notificationPreferencesTable.emailEnabled,
        frequency: notificationPreferencesTable.frequency,
        categories: notificationPreferencesTable.categories,
        timezone: notificationPreferencesTable.timezone,
        locale: notificationPreferencesTable.locale,
      })
      .from(applicationPlansTable)
      .innerJoin(opportunitiesTable, eq(opportunitiesTable.id, applicationPlansTable.opportunityId))
      .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, applicationPlansTable.userId))
      .where(isNotNull(applicationPlansTable.interviewAt)),
    db
      .select({
        userId: applicationPlansTable.userId,
        opportunityId: opportunitiesTable.id,
        planId: applicationPlansTable.id,
        opportunityTitle: opportunitiesTable.title,
        status: applicationStatusHistoryTable.toStatus,
        changedAt: applicationStatusHistoryTable.changedAt,
        historyId: applicationStatusHistoryTable.id,
        inAppEnabled: notificationPreferencesTable.inAppEnabled,
        emailEnabled: notificationPreferencesTable.emailEnabled,
        frequency: notificationPreferencesTable.frequency,
        categories: notificationPreferencesTable.categories,
        timezone: notificationPreferencesTable.timezone,
        locale: notificationPreferencesTable.locale,
      })
      .from(applicationStatusHistoryTable)
      .innerJoin(applicationPlansTable, eq(applicationPlansTable.id, applicationStatusHistoryTable.planId))
      .innerJoin(opportunitiesTable, eq(opportunitiesTable.id, applicationPlansTable.opportunityId))
      .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, applicationPlansTable.userId))
      .where(and(
        isNotNull(applicationStatusHistoryTable.fromStatus),
        lte(applicationStatusHistoryTable.changedAt, now),
      ))
      .orderBy(asc(applicationStatusHistoryTable.changedAt), asc(applicationStatusHistoryTable.id)),
  ]);

  const candidates: NewNotification[] = [];
  for (const row of [...savedRows, ...planRows]) {
    const deadline = row.deadline;
    if (!deadline || deadline <= now || CLOSED_OPPORTUNITY_STATUSES.has(row.availabilityStatus.toLowerCase())) continue;
    if (row.planStatus && TERMINAL_PLAN_STATUSES.has(row.planStatus.toLowerCase())) continue;
    const preferences = normalizePreferences(row);
    if (!preferencesAllowCategory(preferences, "deadlines")) continue;

    for (const days of preferences.deadlineReminderDays) {
      const trigger = addLocalDays(deadline, -days, preferences.timezone);
      if (trigger > now || trigger >= deadline) continue;
      candidates.push({
        userId: row.userId,
        kind: "deadline_reminder",
        category: "deadlines",
        ...localizedMessage("deadline_reminder", {
          title: row.title,
          date: deadline,
          days,
        }, preferences),
        opportunityId: row.opportunityId,
        planId: row.planId,
        dedupeKey: buildNotificationDedupeKey({
          userId: row.userId,
          kind: "deadline_reminder",
          entity: `opportunity:${row.opportunityId}`,
          date: localDateKey(trigger, preferences.timezone),
          version: `${deadline.toISOString()}:${days}`,
        }),
        scheduledFor: scheduledFor(preferences, now, deadline),
        createdAt: now,
      });
    }
  }

  for (const row of taskRows) {
    const dueDate = row.dueDate;
    if (!dueDate || TERMINAL_PLAN_STATUSES.has(row.planStatus.toLowerCase())) continue;
    const preferences = normalizePreferences(row);
    if (!preferencesAllowCategory(preferences, "tasks")) continue;
    const dueAtNine = localNine(dueDate, preferences.timezone);
    const trigger = dueDate <= dueAtNine ? dueDate : dueAtNine;
    if (trigger > now) continue;
    candidates.push({
      userId: row.userId,
      kind: "task_due",
      category: "tasks",
      ...localizedMessage("task_due", {
        title: row.taskTitle,
        taskTitle: row.taskTitle,
        date: dueDate,
      }, preferences),
      opportunityId: row.opportunityId,
      planId: row.planId,
      dedupeKey: buildNotificationDedupeKey({
        userId: row.userId,
        kind: "task_due",
        entity: `task:${row.taskId}`,
        date: localDateKey(dueDate, preferences.timezone),
        version: dueDate.toISOString(),
      }),
      scheduledFor: scheduledFor(preferences, now, dueDate),
      createdAt: now,
    });
  }

  for (const row of interviewRows) {
    const interviewAt = row.interviewAt;
    if (!interviewAt || interviewAt <= now || TERMINAL_PLAN_STATUSES.has(row.planStatus.toLowerCase())) continue;
    const trigger = new Date(interviewAt.getTime() - INTERVIEW_LEAD_MS);
    if (trigger > now) continue;
    const preferences = normalizePreferences(row);
    if (!preferencesAllowCategory(preferences, "applications")) continue;
    candidates.push({
      userId: row.userId,
      kind: "interview_reminder",
      category: "applications",
      ...localizedMessage("interview_reminder", {
        title: row.opportunityTitle,
        date: interviewAt,
      }, preferences),
      opportunityId: row.opportunityId,
      planId: row.planId,
      dedupeKey: buildNotificationDedupeKey({
        userId: row.userId,
        kind: "interview_reminder",
        entity: `plan:${row.planId}:interview`,
        date: localDateKey(trigger, preferences.timezone),
        version: interviewAt.toISOString(),
      }),
      scheduledFor: scheduledFor(preferences, now, interviewAt),
      createdAt: now,
    });
  }

  for (const row of statusRows) {
    const preferences = normalizePreferences(row);
    if (!preferencesAllowCategory(preferences, "applications")) continue;
    candidates.push({
      userId: row.userId,
      kind: "application_status",
      category: "applications",
      ...localizedMessage("application_status", {
        title: row.opportunityTitle,
        status: row.status,
      }, preferences),
      opportunityId: row.opportunityId,
      planId: row.planId,
      dedupeKey: buildNotificationDedupeKey({
        userId: row.userId,
        kind: "application_status",
        entity: `plan:${row.planId}:status`,
        date: localDateKey(row.changedAt, preferences.timezone),
        version: row.historyId,
      }),
      scheduledFor: scheduledFor(preferences, now),
      createdAt: now,
    });
  }

  return insertNotifications(candidates, now);
}

type OpportunityHookInput = {
  opportunityId: string;
  /** Restrict a matching event to the user whose match was actually persisted. */
  userId?: string;
  /** Stable event version, such as a reconciliation revision or deadline value. */
  version?: string;
  /** Stable event time; defaults to the opportunity or match update time. */
  occurredAt?: Date;
  now?: Date;
};

async function opportunityRecipients(opportunityId: string): Promise<string[]> {
  const [saved, plans] = await Promise.all([
    db.select({ userId: savedOpportunitiesTable.userId })
      .from(savedOpportunitiesTable)
      .where(eq(savedOpportunitiesTable.opportunityId, opportunityId)),
    db.select({ userId: applicationPlansTable.userId })
      .from(applicationPlansTable)
      .where(eq(applicationPlansTable.opportunityId, opportunityId)),
  ]);
  return [...new Set([...saved, ...plans].map((row) => row.userId))];
}

async function preferencesForUser(userId: string): Promise<PreferenceSettings> {
  const [row] = await db.select().from(notificationPreferencesTable).where(eq(notificationPreferencesTable.userId, userId));
  return normalizePreferences(row);
}

/** Call after a tracked opportunity's deadline changes. */
export async function notifyDeadlineChanged(input: OpportunityHookInput): Promise<number> {
  const now = checkedNow(input.now ?? new Date());
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, input.opportunityId));
  if (!opportunity) return 0;
  const recipients = await opportunityRecipients(opportunity.id);
  const eventAt = checkedNow(input.occurredAt ?? opportunity.updatedAt);
  const version = input.version?.trim() || `${opportunity.deadline?.toISOString() ?? "none"}:${opportunity.updatedAt.toISOString()}`;
  const candidates: NewNotification[] = [];
  for (const userId of recipients) {
    const preferences = await preferencesForUser(userId);
    if (!preferencesAllowCategory(preferences, "deadlines")) continue;
    candidates.push({
      userId,
      kind: "deadline_changed",
      category: "deadlines",
      ...localizedMessage("deadline_changed", {
        title: opportunity.title,
        date: opportunity.deadline ?? undefined,
        deadlineRemoved: !opportunity.deadline,
      }, preferences),
      opportunityId: opportunity.id,
      planId: null,
      dedupeKey: buildNotificationDedupeKey({
        userId,
        kind: "deadline_changed",
        entity: `opportunity:${opportunity.id}`,
        date: localDateKey(eventAt, preferences.timezone),
        version,
      }),
      scheduledFor: scheduledFor(preferences, now),
      createdAt: now,
    });
  }
  return insertNotifications(candidates, now);
}

/** Call when a previously closed tracked opportunity opens again. */
export async function notifyReopened(input: OpportunityHookInput): Promise<number> {
  const now = checkedNow(input.now ?? new Date());
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, input.opportunityId));
  if (!opportunity) return 0;
  const recipients = await opportunityRecipients(opportunity.id);
  const eventAt = checkedNow(input.occurredAt ?? opportunity.updatedAt);
  const version = input.version?.trim() || opportunity.updatedAt.toISOString();
  const candidates: NewNotification[] = [];
  for (const userId of recipients) {
    const preferences = await preferencesForUser(userId);
    if (!preferencesAllowCategory(preferences, "deadlines")) continue;
    candidates.push({
      userId,
      kind: "reopened",
      category: "deadlines",
      ...localizedMessage("reopened", {
        title: opportunity.title,
      }, preferences),
      opportunityId: opportunity.id,
      planId: null,
      dedupeKey: buildNotificationDedupeKey({
        userId,
        kind: "reopened",
        entity: `opportunity:${opportunity.id}`,
        date: localDateKey(eventAt, preferences.timezone),
        version,
      }),
      scheduledFor: scheduledFor(preferences, now),
      createdAt: now,
    });
  }
  return insertNotifications(candidates, now);
}

/** Call once the matching pipeline has decided that an opportunity is new for a user. */
export async function notifyNewMatching(input: OpportunityHookInput): Promise<number> {
  const now = checkedNow(input.now ?? new Date());
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, input.opportunityId));
  if (!opportunity) return 0;
  const matches = await db
    .select({
      userId: matchResultsTable.userId,
      scoreStatus: matchResultsTable.scoreStatus,
      updatedAt: matchResultsTable.updatedAt,
    })
    .from(matchResultsTable)
    .where(and(
      eq(matchResultsTable.opportunityId, opportunity.id),
      inArray(matchResultsTable.scoreStatus, ["eligible", "potentially_eligible"]),
      input.userId ? eq(matchResultsTable.userId, input.userId) : undefined,
    ));
  const candidates: NewNotification[] = [];
  for (const match of matches) {
    const preferences = await preferencesForUser(match.userId);
    if (!preferencesAllowCategory(preferences, "opportunities")) continue;
    const version = input.version?.trim() || match.updatedAt.toISOString();
    const eventAt = checkedNow(input.occurredAt ?? match.updatedAt);
    candidates.push({
      userId: match.userId,
      kind: "new_matching",
      category: "opportunities",
      ...localizedMessage("new_matching", {
        title: opportunity.title,
      }, preferences),
      opportunityId: opportunity.id,
      planId: null,
      dedupeKey: buildNotificationDedupeKey({
        userId: match.userId,
        kind: "new_matching",
        entity: `opportunity:${opportunity.id}`,
        date: localDateKey(eventAt, preferences.timezone),
        version,
      }),
      scheduledFor: scheduledFor(preferences, now),
      createdAt: now,
    });
  }
  return insertNotifications(candidates, now);
}

/** Call after committing an application workflow status change. */
export async function notifyApplicationStatus(input: {
  planId: string;
  /** Prefer the status-history row id so repeated hooks remain idempotent. */
  version?: string;
  /** Stable status-history change time; defaults to the plan update time. */
  occurredAt?: Date;
  now?: Date;
}): Promise<number> {
  const now = checkedNow(input.now ?? new Date());
  const [plan] = await db.select().from(applicationPlansTable).where(eq(applicationPlansTable.id, input.planId));
  if (!plan) return 0;
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, plan.opportunityId));
  if (!opportunity) return 0;
  const preferences = await preferencesForUser(plan.userId);
  if (!preferencesAllowCategory(preferences, "applications")) return 0;
  const requestedVersion = input.version?.trim();
  const [history] = requestedVersion
    ? await db
      .select({
        id: applicationStatusHistoryTable.id,
        toStatus: applicationStatusHistoryTable.toStatus,
        changedAt: applicationStatusHistoryTable.changedAt,
      })
      .from(applicationStatusHistoryTable)
      .where(and(eq(applicationStatusHistoryTable.planId, plan.id), eq(applicationStatusHistoryTable.id, requestedVersion)))
      .limit(1)
    : await db
      .select({
        id: applicationStatusHistoryTable.id,
        toStatus: applicationStatusHistoryTable.toStatus,
        changedAt: applicationStatusHistoryTable.changedAt,
      })
      .from(applicationStatusHistoryTable)
      .where(eq(applicationStatusHistoryTable.planId, plan.id))
      .orderBy(desc(applicationStatusHistoryTable.changedAt), desc(applicationStatusHistoryTable.id))
      .limit(1);
  if (requestedVersion && !history) return 0;
  if (history && history.changedAt > now) return 0;
  const version = requestedVersion || history?.id || `${plan.status}:${plan.updatedAt.toISOString()}`;
  const eventAt = checkedNow(input.occurredAt ?? history?.changedAt ?? plan.updatedAt);
  const status = history?.toStatus ?? plan.status;
  return insertNotifications([{
    userId: plan.userId,
    kind: "application_status",
    category: "applications",
    ...localizedMessage("application_status", {
      title: opportunity.title,
      status,
    }, preferences),
    opportunityId: opportunity.id,
    planId: plan.id,
    dedupeKey: buildNotificationDedupeKey({
      userId: plan.userId,
      kind: "application_status",
      entity: `plan:${plan.id}:status`,
      date: localDateKey(eventAt, preferences.timezone),
      version,
    }),
    scheduledFor: scheduledFor(preferences, now),
    createdAt: now,
  }], now);
}

export async function processNotificationCycle(
  now: Date = new Date(),
): Promise<{ generated: number; delivered: number; nextAt: Date | null }> {
  checkedNow(now);
  const generated = await generateDueNotifications(now);
  const delivered = await deliverPendingNotifications(now);
  const [scheduled, retries] = await Promise.all([
    db.select({ at: sql<string | Date | null>`min(${notificationsTable.scheduledFor})` })
      .from(notificationsTable)
      .where(and(
        eq(notificationsTable.status, "pending"),
        sql`${notificationsTable.scheduledFor} > ${now}`,
      )),
    db.select({ at: sql<string | Date | null>`min(${notificationDeliveriesTable.nextAttemptAt})` })
      .from(notificationDeliveriesTable)
      .where(and(
        eq(notificationDeliveriesTable.status, "pending"),
        sql`${notificationDeliveriesTable.nextAttemptAt} > ${now}`,
      )),
  ]);
  const nextTimes = [scheduled[0]?.at, retries[0]?.at]
    .map((value) => {
      if (value == null) return null;
      const date = value instanceof Date ? value : new Date(value);
      return Number.isFinite(date.getTime()) ? date : null;
    })
    .filter((value): value is Date => value !== null);
  return {
    generated,
    delivered,
    nextAt: nextTimes.length > 0
      ? new Date(Math.min(...nextTimes.map((value) => value.getTime())))
      : null,
  };
}
