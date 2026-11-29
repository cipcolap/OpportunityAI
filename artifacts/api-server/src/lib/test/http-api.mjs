import assert from "node:assert/strict";
import express from "express";

/**
 * The real Express surface, driven over a loopback TCP socket with real `fetch`
 * calls, so request parsing, the zod response contracts, the SQL visibility
 * predicates and the route handlers are all the shipped code.
 *
 * The single substituted part is authentication: `app.ts` mounts
 * `clerkMiddleware` only when Clerk keys exist, and a locally minted signed
 * Clerk JWT cannot be verified without them, so the router is reached through a
 * `req.auth` handler carrying the brand symbol `@clerk/express` itself checks.
 * The header it reads is set only by this test process; nothing in the shipped
 * app trusts it.
 *
 * There is deliberately no "signed Clerk token" test here: it would have to be
 * skipped, and this suite's CI gate fails on any skip. That gap is recorded as
 * NOT RUN in `docs/MVP_VISIBILITY_FIX_REPORT.md` instead.
 */
const CLERK_AUTH_BRAND = Symbol.for("@clerk/express.auth");

/** The identity a test client presents; only this process's shim reads it. */
export const TEST_USER_HEADER = "x-test-user-id";

function authObject(userId) {
  return {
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
    claims: {},
  };
}

/** Starts the real router on an ephemeral port and returns a JSON request helper. */
export async function startApi() {
  const routerModule = await import("../../routes/index.ts");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const userId = req.header(TEST_USER_HEADER);
    if (userId) {
      const handler = () => authObject(userId);
      handler[CLERK_AUTH_BRAND] = true;
      req.auth = handler;
    }
    next();
  });
  app.use("/api", routerModule.default);
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.on("error", reject);
  });
  const port = server.address().port;
  const request = async (method, path, { userId, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: {
        ...(userId ? { [TEST_USER_HEADER]: userId } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // A non-JSON body is still asserted as text by the caller.
    }
    return { status: response.status, json, text };
  };
  return { server, request, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Starts the shipped `app.ts` singleton, with no test middleware at all. */
export async function startProductionApp() {
  const appModule = await import("../../app.ts");
  const server = await new Promise((resolve, reject) => {
    const instance = appModule.default.listen(0, "127.0.0.1", () => resolve(instance));
    instance.on("error", reject);
  });
  const port = server.address().port;
  const request = async (method, path, { userId } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: userId ? { [TEST_USER_HEADER]: userId } : {},
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // ignored
    }
    return { status: response.status, json, text };
  };
  return { request, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Values a fixture plants in one private field, which must never reach a reader. */
export const SECRETS = (suffix) => [
  `PRIVATE_QUERY_${suffix}`,
  `PROVIDER_SNIPPET_${suffix}`,
  `PROSE_MARKER_${suffix}`,
];

export function assertNoSecrets(text, suffix, what) {
  for (const secret of SECRETS(suffix)) {
    assert.equal(text.includes(secret), false, `${what} must not contain ${secret}`);
  }
}
