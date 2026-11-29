import assert from "node:assert/strict";
import test from "node:test";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";

const PASSWORD = "sup3r-s3cret-pw";

function baseEnv(overrides = {}) {
  return {
    ALLOW_TEST_DB_RESET: "1",
    TEST_DATABASE_URL: `postgresql://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test`,
    ...overrides,
  };
}

function assertRejected(env, pattern) {
  const result = evaluateTestDatabase(env);
  assert.equal(result.ok, false, `expected rejection for ${JSON.stringify({ ...env, TEST_DATABASE_URL: env.TEST_DATABASE_URL?.replace(PASSWORD, "***") })}`);
  if (pattern) assert.match(result.reason, pattern);
  assert.ok(!result.reason.includes(PASSWORD), "guard reasons must never contain the password");
  return result;
}

test("accepts the disposable local test database", () => {
  const result = evaluateTestDatabase(baseEnv());
  assert.equal(result.ok, true);
  assert.equal(result.databaseName, "opportunityai_test");
  assert.equal(result.hostname, "127.0.0.1");
  assert.equal(result.port, 55432);
  assert.equal(result.isLocal, true);
  assert.equal(result.remoteAllowlisted, false);
  assert.ok(!JSON.stringify(result).includes(PASSWORD), "guard result must not carry the password");
});

test("requires the explicit ALLOW_TEST_DB_RESET=1 opt-in", () => {
  assertRejected({ ...baseEnv(), ALLOW_TEST_DB_RESET: "" }, /ALLOW_TEST_DB_RESET=1/);
  assertRejected({ ...baseEnv(), ALLOW_TEST_DB_RESET: "true" }, /ALLOW_TEST_DB_RESET=1/);
  assertRejected({ ...baseEnv(), ALLOW_TEST_DB_RESET: "0" }, /ALLOW_TEST_DB_RESET=1/);
});

test("requires TEST_DATABASE_URL", () => {
  assertRejected({ ALLOW_TEST_DB_RESET: "1" }, /TEST_DATABASE_URL is required/);
  assertRejected({ ALLOW_TEST_DB_RESET: "1", TEST_DATABASE_URL: "   " }, /TEST_DATABASE_URL is required/);
});

test("rejects invalid or non-PostgreSQL URLs", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: "not a url" }), /not a valid URL/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `mysql://oa_test:${PASSWORD}@127.0.0.1:3306/opportunityai_test` }), /postgres:\/\/ or postgresql:\/\//);
});

test("rejects URL fragments and ambiguous query overrides", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test#production` }), /fragment/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?host=169.254.169.254` }), /override "host"/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?dbname=postgres` }), /override "dbname"/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?database=postgres` }), /override "database"/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?password=other` }), /override "password"/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?service=prod` }), /override "service"/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?HOST=evil.example.com` }), /override "HOST"/);
});

test("accepts harmless query parameters", () => {
  const result = evaluateTestDatabase(baseEnv({
    TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test?sslmode=disable&application_name=ci`,
  }));
  assert.equal(result.ok, true);
});

test("requires a usable username and explicit database name", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://:${PASSWORD}@127.0.0.1:55432/opportunityai_test` }), /valid username/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/` }), /name a database/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432` }), /name a database/);
});

test("rejects a 'test' substring on a non-allowlisted database", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/mytestdb` }), /not an allowlisted test database/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_production_test` }), /not an allowlisted test database/);
});

test("rejects database names that escape the path segment", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test%2Fextra` }), /plain identifier/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test@evil.example.com/prod` }), /plain identifier/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/opportunityai_test/extra` }), /plain identifier/);
});

test("honours an explicit expected database name", () => {
  const ok = evaluateTestDatabase(baseEnv({ TEST_EXPECTED_DB_NAME: "opportunityai_test" }));
  assert.equal(ok.ok, true);
  assertRejected(baseEnv({ TEST_EXPECTED_DB_NAME: "some_other_test" }), /not an allowlisted test database/);
});

test("honours a strict allowlist override", () => {
  const ok = evaluateTestDatabase(baseEnv({
    TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:55432/custom_test_db`,
    TEST_DB_ALLOWED_NAMES: "custom_test_db, another_test_db",
  }));
  assert.equal(ok.ok, true);
  assertRejected(baseEnv({ TEST_DB_ALLOWED_NAMES: "custom_test_db" }), /not an allowlisted test database/);
});

test("rejects production-looking hostnames even with remote opt-in", () => {
  for (const hostname of [
    "db.prod.example.com",
    "production-db.example.com",
    "prd.internal.example.com",
    "live-db.example.com",
    "primary.example.com",
    "master.example.com",
    "my-test.rds.amazonaws.com",
    "my-test.supabase.co",
    "my-test.neon.tech",
    "169.254.169.254",
    "metadata.google.internal",
  ]) {
    assertRejected(baseEnv({
      TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@${hostname}:5432/opportunityai_test`,
      ALLOW_REMOTE_TEST_DB: "1",
      TEST_DB_REMOTE_HOST_ALLOWLIST: hostname,
    }), /production/);
  }
});

test("rejects non-local hosts unless explicitly allowlisted", () => {
  const remoteUrl = `postgres://oa_test:${PASSWORD}@db.test.internal.example.com:5432/opportunityai_test`;
  assertRejected(baseEnv({ TEST_DATABASE_URL: remoteUrl }), /not local/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: remoteUrl, ALLOW_REMOTE_TEST_DB: "1" }), /not in TEST_DB_REMOTE_HOST_ALLOWLIST/);
  assertRejected(baseEnv({
    TEST_DATABASE_URL: remoteUrl,
    ALLOW_REMOTE_TEST_DB: "1",
    TEST_DB_REMOTE_HOST_ALLOWLIST: "other.test.internal.example.com",
  }), /not in TEST_DB_REMOTE_HOST_ALLOWLIST/);

  const ok = evaluateTestDatabase(baseEnv({
    TEST_DATABASE_URL: remoteUrl,
    ALLOW_REMOTE_TEST_DB: "1",
    TEST_DB_REMOTE_HOST_ALLOWLIST: "db.test.internal.example.com",
  }));
  assert.equal(ok.ok, true);
  assert.equal(ok.isLocal, false);
  assert.equal(ok.remoteAllowlisted, true);
});

test("rejects wildcard, single-label, and malformed hosts", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@0.0.0.0:55432/opportunityai_test` }), /not local/);
  assertRejected(baseEnv({
    TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@dbserver:5432/opportunityai_test`,
    ALLOW_REMOTE_TEST_DB: "1",
    TEST_DB_REMOTE_HOST_ALLOWLIST: "dbserver",
  }), /fully qualified/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@localhost,evil.example.com:5432/opportunityai_test` }), /invalid hostname|not local/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@/opportunityai_test` }), /not a valid URL|include a hostname/);
});

test("accepts loopback variants and default or explicit ports", () => {
  const ipv6 = evaluateTestDatabase(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@[::1]:55432/opportunityai_test` }));
  assert.equal(ipv6.ok, true);
  assert.equal(ipv6.hostname, "::1");
  assert.equal(ipv6.isLocal, true);

  const localhost = evaluateTestDatabase(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@LOCALHOST:55432/opportunityai_test` }));
  assert.equal(localhost.ok, true);
  assert.equal(localhost.hostname, "localhost");

  const defaultPort = evaluateTestDatabase(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@localhost/opportunityai_test` }));
  assert.equal(defaultPort.ok, true);
  assert.equal(defaultPort.port, 5432);
});

test("rejects invalid ports", () => {
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:0/opportunityai_test` }), /invalid port/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:99999/opportunityai_test` }), /not a valid URL/);
  assertRejected(baseEnv({ TEST_DATABASE_URL: `postgres://oa_test:${PASSWORD}@127.0.0.1:notaport/opportunityai_test` }), /not a valid URL|invalid port/);
});

test("REQUIRE_DB_TESTS=1 fails the suite when the guard rejects the config", () => {
  const rejected = evaluateTestDatabase({ ALLOW_TEST_DB_RESET: "1" });
  assert.throws(
    () => enforceRequiredTestDatabase(rejected, { REQUIRE_DB_TESTS: "1" }),
    /REQUIRE_DB_TESTS=1/,
  );
  assert.doesNotThrow(() => enforceRequiredTestDatabase(rejected, {}));
  assert.doesNotThrow(() => enforceRequiredTestDatabase(evaluateTestDatabase(baseEnv()), { REQUIRE_DB_TESTS: "1" }));
});

test("connection verification compares current_database() and memoizes per pool", async () => {
  const guard = evaluateTestDatabase(baseEnv());
  let calls = 0;
  const pool = {
    async query(sql) {
      calls += 1;
      assert.match(sql, /current_database/);
      return { rows: [{ database: "opportunityai_test" }] };
    },
  };

  await assertConnectedDatabaseMatches(pool, guard);
  await assertConnectedDatabaseMatches(pool, guard);
  assert.equal(calls, 1, "verification should run once per pool");

  await assert.rejects(
    () => assertConnectedDatabaseMatches({ query: async () => ({ rows: [{ database: "postgres" }] }) }, guard),
    /does not match the guarded database/,
  );

  await assert.rejects(
    () => assertConnectedDatabaseMatches({
      query: async () => {
        throw new Error(`connection failed for postgres://oa_test:${PASSWORD}@127.0.0.1/opportunityai_test`);
      },
    }, guard),
    (error) => !error.message.includes(PASSWORD),
  );

  await assert.rejects(
    () => assertConnectedDatabaseMatches(pool, { ok: false, reason: "nope" }),
    /before the guard has passed/,
  );
  await assert.rejects(() => assertConnectedDatabaseMatches(null, guard), /pool is required/);
});
