import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import express from "express";
import { PgDialect } from "drizzle-orm/pg-core";

process.env.DATABASE_URL = "postgresql://operator_metrics_unit:operator_metrics_unit@127.0.0.1:1/operator_metrics_unit";
register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

const { GetOperatorMetricsResponse } = await import("@workspace/api-zod");
const { rateLimit } = await import("../lib/rate-limit.ts");
const { requireOperatorUser } = await import("../lib/auth.ts");

const CLERK_AUTH_BRAND = Symbol.for("@clerk/express.auth");
const TEST_USER_HEADER = "x-test-user-id";
const GENERATED_AT = new Date("2026-11-28T12:00:00.000Z");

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

function emptyRow() {
  return {
    totalOpportunities: 0,
    activeOpportunities: 0,
    upcomingOpportunities: 0,
    expiredOpportunities: 0,
    unverifiedOpportunities: 0,
    publicOpportunities: 0,
    sourceDistribution: {},
    lastSynchronizationAt: null,
    failedSynchronizationJobs: 0,
    recentSynchronizationJobs: [],
    tavilyEventCount: 0,
    tavilyRequestCountEvents: 0,
    tavilyEstimatedCreditEvents: 0,
    tavilyCacheHitEventsRecorded: 0,
    tavilyCacheHitEvents: 0,
    tavilyRequestCount: 0,
    tavilyEstimatedCredits: 0,
    extractionAttempts: 0,
    extractionSuccesses: 0,
    duplicateDecisions: {},
    publicationDecisions: {},
    qualityIssueCounts: {},
    queuedJobs: 0,
    failedJobs: 0,
  };
}

function aggregateRow() {
  return {
    totalOpportunities: 8,
    activeOpportunities: 2,
    upcomingOpportunities: 1,
    expiredOpportunities: 1,
    unverifiedOpportunities: 1,
    publicOpportunities: 3,
    sourceDistribution: { catalog: 5, opportunity: 3 },
    lastSynchronizationAt: new Date("2026-11-28T11:00:00.000Z"),
    failedSynchronizationJobs: 2,
    recentSynchronizationJobs: [{
      id: "sync-1",
      sourceKey: "jasa",
      status: "failed",
      attempts: 3,
      finishedAt: "2026-11-28T11:00:00.000Z",
      error: "Provider unavailable.",
    }],
    tavilyEventCount: 3,
    tavilyRequestCountEvents: 3,
    tavilyEstimatedCreditEvents: 3,
    tavilyCacheHitEventsRecorded: 3,
    tavilyCacheHitEvents: 1,
    tavilyRequestCount: 7,
    tavilyEstimatedCredits: 7,
    extractionAttempts: 4,
    extractionSuccesses: 3,
    duplicateDecisions: { distinct: 5, exact_duplicate: 2, possible_duplicate: 1 },
    publicationDecisions: { granted: 2, revoked: 1, reapproved: 1, suspended: 1, withheld: 1 },
    qualityIssueCounts: { missing_deadline: 2, unverified_source: 1 },
    queuedJobs: 4,
    failedJobs: 2,
  };
}

function fakeDatabase(row = emptyRow()) {
  const dialect = new PgDialect();
  let calls = 0;
  let lastSql = "";
  return {
    get calls() {
      return calls;
    },
    get lastSql() {
      return lastSql;
    },
    execute: async (query) => {
      calls += 1;
      lastSql = dialect.sqlToQuery(query).sql;
      return { rows: [row] };
    },
  };
}

function setAllowlist(t, value) {
  const previous = process.env.OPERATOR_USER_IDS;
  if (value === undefined) delete process.env.OPERATOR_USER_IDS;
  else process.env.OPERATOR_USER_IDS = value;
  t.after(() => {
    if (previous === undefined) delete process.env.OPERATOR_USER_IDS;
    else process.env.OPERATOR_USER_IDS = previous;
  });
}

async function startMetricsApi(t, { database = fakeDatabase(), limiter, now = () => GENERATED_AT } = {}) {
  const { createOperatorMetricsRouter } = await import("./operator-metrics.ts");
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
  app.use("/api", createOperatorMetricsRouter({ database, limiter, now }));
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.on("error", reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return async (path, { userId, headers = {}, method = "GET" } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: {
        ...(userId ? { [TEST_USER_HEADER]: userId } : {}),
        ...headers,
      },
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON responses are still available as text for diagnostics.
    }
    return { status: response.status, json, text, headers: response.headers };
  };
}

function assertNoStore(response) {
  assert.equal(response.headers.get("cache-control"), "no-store");
}

test("operator authorization is fail-closed, exact, and ignores request-supplied identity", async (t) => {
  const database = fakeDatabase();
  const request = await startMetricsApi(t, { database });
  setAllowlist(t, undefined);

  const anonymous = await request("/admin/metrics", {
    headers: { "x-operator-user-id": "user_operator", authorization: "Bearer user_operator" },
  });
  assert.equal(anonymous.status, 401);
  assertNoStore(anonymous);

  const unavailable = await request("/admin/metrics", { userId: "user_operator" });
  assert.equal(unavailable.status, 404);
  assertNoStore(unavailable);
  assert.equal(database.calls, 0);

  process.env.OPERATOR_USER_IDS = " user_operator , user_two ";
  const forgedQuery = await request("/admin/metrics?userId=user_operator&operatorUserId=user_operator");
  assert.equal(forgedQuery.status, 401);
  assertNoStore(forgedQuery);

  for (const userId of ["user_operator_extra", "User_Operator", "user_stranger"]) {
    const forbidden = await request("/admin/metrics", { userId });
    assert.equal(forbidden.status, 403);
    assertNoStore(forbidden);
  }
  assert.equal(database.calls, 0);

  const allowed = await request("/admin/metrics?userId=someone_else", {
    userId: "user_operator",
    headers: { "x-operator-user-id": "someone_else" },
  });
  assert.equal(allowed.status, 200);
  assertNoStore(allowed);
  assert.equal(database.calls, 1);

  let directStatus = null;
  let nextCalls = 0;
  requireOperatorUser(
    { body: { userId: "user_operator" }, query: { userId: "user_operator" }, headers: { "x-user-id": "user_operator" } },
    {
      status(code) {
        directStatus = code;
        return this;
      },
      json() {},
    },
    () => {
      nextCalls += 1;
    },
  );
  assert.equal(directStatus, 401);
  assert.equal(nextCalls, 0);
});

test("empty metrics use zero aggregates and null unavailable rates and usage", async (t) => {
  setAllowlist(t, "user_operator");
  const request = await startMetricsApi(t);
  const response = await request("/admin/metrics", { userId: "user_operator" });

  assert.equal(response.status, 200, response.text);
  assertNoStore(response);
  const parsed = GetOperatorMetricsResponse.parse(response.json);
  assert.equal(parsed.generatedAt.toISOString(), GENERATED_AT.toISOString());
  for (const field of [
    "totalOpportunities",
    "activeOpportunities",
    "upcomingOpportunities",
    "expiredOpportunities",
    "unverifiedOpportunities",
    "publicOpportunities",
    "failedSynchronizationJobs",
    "queuedJobs",
    "failedJobs",
  ]) {
    assert.equal(parsed[field], 0, field);
  }
  assert.deepEqual(parsed.sourceDistribution, {});
  assert.deepEqual(parsed.duplicateDecisions, {});
  assert.deepEqual(parsed.publicationDecisions, {});
  assert.deepEqual(parsed.qualityIssueCounts, {});
  assert.deepEqual(parsed.recentSynchronizationJobs, []);
  assert.equal(parsed.lastSynchronizationAt, null);
  assert.equal(parsed.tavilyUsage, null);
  assert.equal(parsed.extractSuccessRate, null);
  assert.match(response.json.extractSuccessRateBasis, /extracted.*no_claims/);
});

test("aggregates preserve persisted counts, decisions, sources, and provider estimates", async (t) => {
  setAllowlist(t, "user_operator");
  const database = fakeDatabase(aggregateRow());
  const request = await startMetricsApi(t, { database });
  const response = await request("/admin/metrics", { userId: "user_operator" });

  assert.equal(response.status, 200, response.text);
  assertNoStore(response);
  assert.equal(database.calls, 1);
  for (const table of [
    "opportunities",
    "opportunity_sources",
    "source_sync_audits",
    "research_jobs",
    "research_candidates",
    "source_events",
    "agent_events",
  ]) {
    assert.ok(database.lastSql.includes(`"${table}"`), `missing persisted table ${table}`);
  }
  for (const value of [
    "OPEN_NOW",
    "ROLLING_ADMISSIONS",
    "OPENING_SOON",
    "UPCOMING_CYCLE",
    "EXPIRED",
    "UNVERIFIED",
    "public",
    "failed",
    "provider_search",
    "tavily",
    "persisted",
    "extracted",
    "no_claims",
    "publicationAction",
    "publication_granted",
    "publication_revoked",
    "publication_reapproved",
    "visibility_changed",
    "queued",
  ]) {
    assert.ok(database.lastSql.includes(`'${value}'`), `missing persisted vocabulary ${value}`);
  }
  assert.doesNotMatch(database.lastSql, /\b(?:insert|update|delete|merge|truncate|alter|drop|create)\b/i);
  const parsed = GetOperatorMetricsResponse.parse(response.json);
  assert.equal(parsed.totalOpportunities, 8);
  assert.equal(parsed.activeOpportunities, 2);
  assert.equal(parsed.upcomingOpportunities, 1);
  assert.equal(parsed.expiredOpportunities, 1);
  assert.equal(parsed.unverifiedOpportunities, 1);
  assert.equal(parsed.publicOpportunities, 3);
  assert.deepEqual(parsed.sourceDistribution, { catalog: 5, opportunity: 3 });
  assert.equal(parsed.lastSynchronizationAt.toISOString(), "2026-11-28T11:00:00.000Z");
  assert.equal(parsed.failedSynchronizationJobs, 2);
  assert.equal(parsed.recentSynchronizationJobs[0].id, "sync-1");
  assert.deepEqual(parsed.duplicateDecisions, { distinct: 5, exact_duplicate: 2, possible_duplicate: 1 });
  assert.deepEqual(parsed.publicationDecisions, { granted: 2, revoked: 1, reapproved: 1, suspended: 1, withheld: 1 });
  assert.deepEqual(parsed.qualityIssueCounts, { missing_deadline: 2, unverified_source: 1 });
  assert.equal(parsed.queuedJobs, 4);
  assert.equal(parsed.failedJobs, 2);
  assert.equal(parsed.extractSuccessRate, 0.75);
  assert.deepEqual(parsed.tavilyUsage, {
    provider: "tavily",
    basis: "Persisted provider_search agent-event estimates; not billing.",
    estimate: true,
    billing: false,
    eventCount: 3,
    requestCount: 7,
    estimatedCredits: 7,
    cacheHit: true,
    cacheHitEvents: 1,
  });
});

test("Tavily cache hits and incomplete event estimates are reported without invented values", async (t) => {
  setAllowlist(t, "user_operator");
  const row = {
    ...emptyRow(),
    tavilyEventCount: 2,
    tavilyRequestCountEvents: 1,
    tavilyEstimatedCreditEvents: 2,
    tavilyCacheHitEventsRecorded: 2,
    tavilyCacheHitEvents: 0,
    tavilyRequestCount: 2,
    tavilyEstimatedCredits: 4,
  };
  const request = await startMetricsApi(t, { database: fakeDatabase(row) });
  const response = await request("/admin/metrics", { userId: "user_operator" });

  assert.equal(response.status, 200, response.text);
  const parsed = GetOperatorMetricsResponse.parse(response.json);
  assert.equal(parsed.tavilyUsage.requestCount, null);
  assert.equal(parsed.tavilyUsage.estimatedCredits, 4);
  assert.equal(parsed.tavilyUsage.cacheHit, false);
  assert.equal(parsed.tavilyUsage.cacheHitEvents, 0);
  assert.equal(parsed.tavilyUsage.billing, false);
});

test("no-store and rate limits apply per verified operator identity", async (t) => {
  setAllowlist(t, "user_operator,user_two");
  const database = fakeDatabase();
  const limiter = rateLimit({ name: "operator-metrics-test", windowMs: 60_000, max: 1 });
  const request = await startMetricsApi(t, { database, limiter });

  const first = await request("/admin/metrics", { userId: "user_operator" });
  assert.equal(first.status, 200);
  assertNoStore(first);
  assert.equal(first.headers.get("ratelimit-remaining"), "0");

  const limited = await request("/admin/metrics", { userId: "user_operator" });
  assert.equal(limited.status, 429);
  assertNoStore(limited);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal(database.calls, 1);

  const otherOperator = await request("/admin/metrics", { userId: "user_two" });
  assert.equal(otherOperator.status, 200);
  assertNoStore(otherOperator);
  assert.equal(database.calls, 2);
});

test("metric query failures are generic and never cache error details", async (t) => {
  setAllowlist(t, "user_operator");
  const secret = "postgres://user:do-not-expose@example.invalid/metrics";
  const database = {
    execute: async () => {
      throw new Error(`Database failure: ${secret}`);
    },
  };
  const request = await startMetricsApi(t, { database });
  const response = await request("/admin/metrics", { userId: "user_operator" });

  assert.equal(response.status, 500);
  assertNoStore(response);
  assert.deepEqual(response.json, { error: "Operator metrics could not be loaded." });
  assert.equal(response.text.includes(secret), false);
});
