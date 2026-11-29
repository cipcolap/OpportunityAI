import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://notification_unit:notification_unit@127.0.0.1:1/notification_unit";

const {
  configureEmailDeliveryProvider,
  isEmailDeliveryAvailable,
  resolveEmailDeliveryDisposition,
  sanitizeNotificationError,
} = await import("./notification-delivery.ts");

test("email is unavailable without a configured provider", () => {
  configureEmailDeliveryProvider(null);
  assert.equal(isEmailDeliveryAvailable(), false);
  assert.deepEqual(resolveEmailDeliveryDisposition(), {
    status: "skipped",
    lastError: "Email delivery is unavailable because no email provider is configured.",
  });
});

test("an unavailable provider is skipped and its sender is never called", async () => {
  let sends = 0;
  const provider = {
    isEmailDeliveryAvailable: () => false,
    send: async () => {
      sends += 1;
    },
  };
  const disposition = resolveEmailDeliveryDisposition(provider);
  assert.equal(disposition.status, "skipped");
  assert.match(disposition.lastError, /unavailable/);
  assert.equal(sends, 0);
});

test("an available provider yields a pending delivery, not a delivered one", () => {
  const provider = {
    isEmailDeliveryAvailable: () => true,
    send: async () => ({ providerMessageId: "message-1" }),
  };
  assert.deepEqual(resolveEmailDeliveryDisposition(provider), { status: "pending", lastError: null });
  assert.equal(isEmailDeliveryAvailable(provider), true);
});

test("configured provider availability is explicit and can be cleared", () => {
  configureEmailDeliveryProvider({
    isEmailDeliveryAvailable: () => true,
    send: async () => undefined,
  });
  assert.equal(isEmailDeliveryAvailable(), true);
  configureEmailDeliveryProvider(null);
  assert.equal(isEmailDeliveryAvailable(), false);
});

test("delivery errors are single-line, bounded, and redact credential shapes", () => {
  const secret = "super-secret-value";
  const error = new Error(
    `Provider failed: Authorization: Bearer abc.def.xyz API_KEY=${secret} ` +
    "https://user:password@example.com/send?token=query-secret&ok=1\nretry",
  );
  const sanitized = sanitizeNotificationError(error);
  assert.equal(sanitized.includes(secret), false);
  assert.equal(sanitized.includes("abc.def.xyz"), false);
  assert.equal(sanitized.includes("user:password"), false);
  assert.equal(sanitized.includes("query-secret"), false);
  assert.match(sanitized, /redacted/);
  assert.equal(/[\u0000-\u001f\u007f]/.test(sanitized), false);
  assert.ok(sanitized.length <= 400);
  assert.ok(sanitizeNotificationError("x".repeat(1_000)).length <= 400);
});
