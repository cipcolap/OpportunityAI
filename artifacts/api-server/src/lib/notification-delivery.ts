import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import {
  db,
  notificationDeliveriesTable,
  notificationPreferencesTable,
  notificationsTable,
  usersTable,
} from "@workspace/db";
import type {
  NotificationCategory,
  NotificationDeliveryChannel,
} from "@workspace/api-zod";
import { sanitizeErrorMessage } from "./research-engine/policy.ts";

const DEFAULT_CATEGORIES: readonly NotificationCategory[] = [
  "deadlines",
  "applications",
  "tasks",
  "opportunities",
];
const MAX_EMAIL_ATTEMPTS = 3;
const DEFAULT_BATCH_SIZE = 100;
const DELIVERY_LEASE_MS = 2 * 60 * 1_000;
const UNAVAILABLE_EMAIL_RETRY_MS = 15 * 60 * 1_000;

export type EmailDeliveryMessage = {
  to: string;
  subject: string;
  body: string;
  /** Providers should use this stable key to make a retry idempotent. */
  idempotencyKey: string;
};

export type EmailDeliveryProvider = {
  isEmailDeliveryAvailable: () => boolean;
  send: (message: EmailDeliveryMessage) => Promise<{ providerMessageId?: string } | void>;
};

let configuredEmailProvider: EmailDeliveryProvider | null = null;

/** No provider is inferred from environment variables; installation must be explicit. */
export function configureEmailDeliveryProvider(provider: EmailDeliveryProvider | null): void {
  configuredEmailProvider = provider;
}

export function isEmailDeliveryAvailable(provider: EmailDeliveryProvider | null = configuredEmailProvider): boolean {
  if (!provider) return false;
  try {
    return provider.isEmailDeliveryAvailable() === true;
  } catch {
    return false;
  }
}

/** Redact common credential shapes before persisting a provider error. */
export function sanitizeNotificationError(value: unknown): string {
  let message = sanitizeErrorMessage(value);
  message = message.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  message = message.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  message = message.replace(
    /([?&](?:access_token|refresh_token|api_key|apikey|key|token|secret|password|signature|credential)=)[^&\s]+/gi,
    "$1[redacted]",
  );
  message = message.replace(
    /(["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|client[_-]?secret|password|secret|token|signature|credential|key)["']?\s*[:=]\s*["']?)[^"'\s,;&]+/gi,
    "$1[redacted]",
  );
  return sanitizeErrorMessage(message);
}

export type EmailDeliveryDisposition =
  | { status: "pending"; lastError: null }
  | { status: "skipped"; lastError: string };

export function resolveEmailDeliveryDisposition(
  provider: EmailDeliveryProvider | null = configuredEmailProvider,
): EmailDeliveryDisposition {
  if (!provider) {
    return {
      status: "skipped",
      lastError: "Email delivery is unavailable because no email provider is configured.",
    };
  }
  try {
    if (provider.isEmailDeliveryAvailable() === true) return { status: "pending", lastError: null };
    return {
      status: "skipped",
      lastError: "Email delivery is unavailable from the configured provider.",
    };
  } catch (error) {
    return {
      status: "skipped",
      lastError: sanitizeNotificationError(`Email delivery provider is unavailable: ${sanitizeErrorMessage(error)}`),
    };
  }
}

type DeliveryOptions = {
  emailProvider?: EmailDeliveryProvider | null;
  batchSize?: number;
};

type PreferenceFlags = {
  inAppEnabled: boolean;
  emailEnabled: boolean;
  categories: readonly NotificationCategory[];
};

type DeliveryContext = {
  notificationId: string;
  category: NotificationCategory;
  title: string;
  body: string;
  email: string | null;
  inAppEnabled: boolean;
  emailEnabled: boolean;
  categories: readonly NotificationCategory[];
};

type ClaimedDelivery = DeliveryContext & {
  deliveryId: string;
  channel: NotificationDeliveryChannel;
  attempts: number;
};

function preferenceFlags(row: {
  inAppEnabled: boolean | null;
  emailEnabled: boolean | null;
  categories: readonly string[] | null;
}): PreferenceFlags {
  const categories = (row.categories ?? DEFAULT_CATEGORIES).filter((category): category is NotificationCategory =>
    (DEFAULT_CATEGORIES as readonly string[]).includes(category),
  );
  return {
    inAppEnabled: row.inAppEnabled ?? true,
    emailEnabled: row.emailEnabled ?? false,
    categories,
  };
}

function categoryEnabled(preferences: PreferenceFlags, category: NotificationCategory): boolean {
  return preferences.categories.includes(category);
}

function checkedNow(now: Date): Date {
  if (!Number.isFinite(now.getTime())) throw new TypeError("Notification time must be a valid Date.");
  return now;
}

function checkedBatchSize(value: number | undefined): number {
  if (value == null) return DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(value) || value < 1 || value > 1_000) {
    throw new RangeError("Notification batch size must be an integer between 1 and 1000.");
  }
  return value;
}

function deliveryDue(now: Date) {
  return sql`(${notificationDeliveriesTable.nextAttemptAt} is null or ${notificationDeliveriesTable.nextAttemptAt} <= ${now})`;
}

/** Materialize each due notification's channels exactly once. */
export async function enqueueNotificationJobs(
  now: Date = new Date(),
  options: DeliveryOptions = {},
): Promise<number> {
  checkedNow(now);
  const batchSize = checkedBatchSize(options.batchSize);
  const provider = options.emailProvider === undefined ? configuredEmailProvider : options.emailProvider;
  const emailDisposition = resolveEmailDeliveryDisposition(provider);
  const due = await db
    .select({
      notificationId: notificationsTable.id,
      category: notificationsTable.category,
      inAppEnabled: notificationPreferencesTable.inAppEnabled,
      emailEnabled: notificationPreferencesTable.emailEnabled,
      categories: notificationPreferencesTable.categories,
    })
    .from(notificationsTable)
    .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, notificationsTable.userId))
    .where(and(eq(notificationsTable.status, "pending"), lte(notificationsTable.scheduledFor, now)))
    .orderBy(asc(notificationsTable.scheduledFor), asc(notificationsTable.id))
    .limit(batchSize);

  if (due.length === 0) return 0;

  const values = due.flatMap((notification) => {
    const preferences = preferenceFlags(notification);
    const categoryIsEnabled = categoryEnabled(preferences, notification.category as NotificationCategory);
    const channels: NotificationDeliveryChannel[] = ["in_app", "email"];
    return channels.map((channel) => {
      let status: "pending" | "skipped" = "pending";
      let lastError: string | null = null;
      let nextAttemptAt: Date | null = null;
      if (!categoryIsEnabled) {
        status = "skipped";
        lastError = `The ${notification.category} category is disabled in notification preferences.`;
      } else if (channel === "in_app" && !preferences.inAppEnabled) {
        status = "skipped";
        lastError = "In-app notifications are disabled in notification preferences.";
      } else if (channel === "email" && !preferences.emailEnabled) {
        status = "skipped";
        lastError = "Email notifications are disabled in notification preferences.";
      } else if (channel === "email" && emailDisposition.status === "skipped") {
        lastError = emailDisposition.lastError;
        nextAttemptAt = new Date(now.getTime() + UNAVAILABLE_EMAIL_RETRY_MS);
      }
      return {
        id: randomUUID(),
        notificationId: notification.notificationId,
        channel,
        status,
        attempts: 0,
        deliveredAt: null,
        providerMessageId: null,
        lastError,
        nextAttemptAt,
      };
    });
  });

  const inserted = await db
    .insert(notificationDeliveriesTable)
    .values(values)
    .onConflictDoNothing({
      target: [notificationDeliveriesTable.notificationId, notificationDeliveriesTable.channel],
    })
    .returning({ id: notificationDeliveriesTable.id });

  await db.execute(sql`
    UPDATE notifications AS n
    SET status = CASE
      WHEN EXISTS (
        SELECT 1 FROM notification_deliveries AS d
        WHERE d.notification_id = n.id AND d.status = 'delivered'
      ) THEN 'delivered'
      WHEN EXISTS (
        SELECT 1 FROM notification_deliveries AS d
        WHERE d.notification_id = n.id AND d.status = 'pending'
      ) THEN 'pending'
      ELSE 'failed'
    END
    WHERE n.status = 'pending'
      AND n.scheduled_for <= ${now}
      AND EXISTS (
        SELECT 1 FROM notification_deliveries AS d
        WHERE d.notification_id = n.id
      )
  `);
  return inserted.length;
}

async function refreshNotificationStatus(notificationId: string): Promise<void> {
  const deliveries = await db
    .select({ status: notificationDeliveriesTable.status })
    .from(notificationDeliveriesTable)
    .where(eq(notificationDeliveriesTable.notificationId, notificationId));
  const status = deliveries.some((delivery) => delivery.status === "delivered")
    ? "delivered"
    : deliveries.some((delivery) => delivery.status === "pending")
      ? "pending"
      : "failed";
  await db.update(notificationsTable).set({ status }).where(eq(notificationsTable.id, notificationId));
}

async function claimDeliveries(now: Date, batchSize: number): Promise<ClaimedDelivery[]> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(and(
        lte(notificationsTable.scheduledFor, now),
        sql`exists (
          select 1 from ${notificationDeliveriesTable} AS d
          where d.notification_id = ${notificationsTable.id}
            and d.status = 'pending'
            and (d.next_attempt_at is null or d.next_attempt_at <= ${now})
        )`,
      ))
      .orderBy(asc(notificationsTable.scheduledFor), asc(notificationsTable.id))
      .limit(batchSize)
      .for("update", { skipLocked: true });

    const claimed: ClaimedDelivery[] = [];
    for (const notification of due) {
      const [context] = await tx
        .select({
          notificationId: notificationsTable.id,
          category: notificationsTable.category,
          title: notificationsTable.title,
          body: notificationsTable.body,
          email: usersTable.email,
          inAppEnabled: notificationPreferencesTable.inAppEnabled,
          emailEnabled: notificationPreferencesTable.emailEnabled,
          categories: notificationPreferencesTable.categories,
        })
        .from(notificationsTable)
        .innerJoin(usersTable, eq(usersTable.id, notificationsTable.userId))
        .leftJoin(notificationPreferencesTable, eq(notificationPreferencesTable.userId, notificationsTable.userId))
        .where(eq(notificationsTable.id, notification.id))
        .limit(1);
      if (!context) continue;

      const deliveries = await tx
        .update(notificationDeliveriesTable)
        .set({
          attempts: sql`${notificationDeliveriesTable.attempts} + 1`,
          nextAttemptAt: new Date(now.getTime() + DELIVERY_LEASE_MS),
          updatedAt: now,
        })
        .where(and(
          eq(notificationDeliveriesTable.notificationId, notification.id),
          eq(notificationDeliveriesTable.status, "pending"),
          deliveryDue(now),
        ))
        .returning({
          deliveryId: notificationDeliveriesTable.id,
          channel: notificationDeliveriesTable.channel,
          attempts: notificationDeliveriesTable.attempts,
        });
      for (const delivery of deliveries) {
        claimed.push({
          ...context,
          ...preferenceFlags(context),
          category: context.category as NotificationCategory,
          ...delivery,
          channel: delivery.channel as NotificationDeliveryChannel,
        });
      }
    }
    return claimed;
  });
}

async function finishDelivery(
  delivery: ClaimedDelivery,
  value: {
    status: "delivered" | "failed" | "skipped" | "pending";
    attempts?: number;
    deliveredAt?: Date | null;
    providerMessageId?: string | null;
    lastError?: string | null;
    nextAttemptAt?: Date | null;
  },
  now: Date,
): Promise<void> {
  await db
    .update(notificationDeliveriesTable)
    .set({
      status: value.status,
      ...(value.attempts === undefined ? {} : { attempts: value.attempts }),
      deliveredAt: value.deliveredAt ?? null,
      providerMessageId: value.providerMessageId ?? null,
      lastError: value.lastError ?? null,
      nextAttemptAt: value.nextAttemptAt ?? null,
      updatedAt: now,
    })
    .where(and(
      eq(notificationDeliveriesTable.id, delivery.deliveryId),
      eq(notificationDeliveriesTable.status, "pending"),
    ));
}

/** Claim briefly, send outside the transaction, and persist bounded retry timing. */
export async function deliverPendingNotifications(
  now: Date = new Date(),
  options: DeliveryOptions = {},
): Promise<number> {
  checkedNow(now);
  const batchSize = checkedBatchSize(options.batchSize);
  const provider = options.emailProvider === undefined ? configuredEmailProvider : options.emailProvider;
  await enqueueNotificationJobs(now, { ...options, emailProvider: provider });
  const claimed = await claimDeliveries(now, batchSize);

  for (const delivery of claimed) {
    const preferences = preferenceFlags(delivery);
    if (!categoryEnabled(preferences, delivery.category)) {
      await finishDelivery(delivery, {
        status: "skipped",
        lastError: `The ${delivery.category} category is disabled in notification preferences.`,
      }, now);
    } else if (delivery.channel === "in_app") {
      await finishDelivery(delivery, preferences.inAppEnabled
        ? { status: "delivered", deliveredAt: now }
        : { status: "skipped", lastError: "In-app notifications are disabled in notification preferences." }, now);
    } else if (!preferences.emailEnabled) {
      await finishDelivery(delivery, {
        status: "skipped",
        lastError: "Email notifications are disabled in notification preferences.",
      }, now);
    } else {
      const disposition = resolveEmailDeliveryDisposition(provider);
      const recipient = delivery.email?.trim();
      if (disposition.status === "skipped") {
        await finishDelivery(delivery, {
          status: "pending",
          attempts: Math.max(0, delivery.attempts - 1),
          lastError: disposition.lastError,
          nextAttemptAt: new Date(now.getTime() + UNAVAILABLE_EMAIL_RETRY_MS),
        }, now);
      } else if (!recipient || !provider) {
        await finishDelivery(delivery, {
          status: "skipped",
          lastError: "No email address is configured for this user.",
        }, now);
      } else {
        try {
          const result = await provider.send({
            to: recipient,
            subject: delivery.title,
            body: delivery.body,
            idempotencyKey: `notification:${delivery.notificationId}:email`,
          });
          await finishDelivery(delivery, {
            status: "delivered",
            deliveredAt: now,
            providerMessageId: typeof result?.providerMessageId === "string"
              ? result.providerMessageId.trim().slice(0, 200) || null
              : null,
          }, now);
        } catch (error) {
          const failed = delivery.attempts >= MAX_EMAIL_ATTEMPTS;
          await finishDelivery(delivery, {
            status: failed ? "failed" : "pending",
            lastError: sanitizeNotificationError(error),
            nextAttemptAt: failed
              ? null
              : new Date(now.getTime() + Math.min(2 ** delivery.attempts, 60) * 60_000),
          }, now);
        }
      }
    }
    await refreshNotificationStatus(delivery.notificationId);
  }
  return claimed.length;
}
