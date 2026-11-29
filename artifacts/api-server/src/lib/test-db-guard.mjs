import { isIP } from "node:net";

/**
 * Safety gate for destructive database integration tests.
 *
 * The database integration suites delete rows they create, so they must only
 * ever run against a disposable database. Every condition below must hold;
 * anything ambiguous fails closed.
 *
 * Required environment:
 *   ALLOW_TEST_DB_RESET=1          explicit opt-in to destructive test cleanup
 *   TEST_DATABASE_URL=postgres://…  target connection string
 *   TEST_EXPECTED_DB_NAME=<name>    exact database name (or TEST_DB_ALLOWED_NAMES)
 *
 * Optional:
 *   TEST_DB_ALLOWED_NAMES=a,b       strict allowlist when no expected name is set
 *   ALLOW_REMOTE_TEST_DB=1          permit a non-local host (still allowlisted)
 *   TEST_DB_REMOTE_HOST_ALLOWLIST=h non-local hostnames that are explicitly safe
 *   REQUIRE_DB_TESTS=1              CI mode: refuse to skip; fail the suite instead
 *
 * Security rules:
 *   - Passwords are never included in results or error messages.
 *   - Production-looking hostnames are rejected even with remote opt-in.
 *   - Connection-string query parameters that could override host/db/credentials
 *     are rejected instead of being silently trusted.
 */

const DEFAULT_ALLOWED_DATABASE_NAMES = ["opportunityai_test"];
const ALLOWED_PROTOCOLS = new Set(["postgres:", "postgresql:"]);
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const DEFAULT_PORT = 5432;

// libpq/pg query parameters that can redirect the connection away from what the
// URL authority says. Any of these makes the target ambiguous, so reject them.
const FORBIDDEN_QUERY_KEYS = new Set([
  "host",
  "hostaddr",
  "port",
  "dbname",
  "database",
  "user",
  "password",
  "service",
  "passfile",
]);

const PRODUCTION_LIKE_HOST = /(^|[._-])(prod|production|prd|live|primary|master|replica)([._-]|$)/i;
const PRODUCTION_LIKE_SUFFIXES = [
  ".rds.amazonaws.com",
  ".amazonaws.com",
  ".supabase.co",
  ".neon.tech",
  ".render.com",
  ".railway.app",
  ".railway.internal",
  ".herokuapp.com",
  ".azure.com",
  ".database.windows.net",
  ".azurewebsites.net",
  ".planetscale.com",
  ".aivencloud.com",
  ".cockroachlabs.cloud",
];
const FORBIDDEN_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "100.100.100.200",
]);

function fail(reason) {
  return { ok: false, reason };
}

function splitList(value) {
  return String(value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeHostname(hostname) {
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function isLocalHostname(hostname) {
  return LOCAL_HOSTNAMES.has(hostname);
}

function isProductionLikeHostname(hostname) {
  if (PRODUCTION_LIKE_HOST.test(hostname)) return true;
  if (PRODUCTION_LIKE_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return true;
  if (FORBIDDEN_HOSTS.has(hostname)) return true;
  return false;
}

function decodePathSegment(pathname) {
  const raw = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  return decodeURIComponent(raw);
}

export function evaluateTestDatabase(env = process.env) {
  if (env.ALLOW_TEST_DB_RESET !== "1") {
    return fail("ALLOW_TEST_DB_RESET=1 is required before destructive test cleanup can run");
  }

  const rawUrl = typeof env.TEST_DATABASE_URL === "string" ? env.TEST_DATABASE_URL.trim() : "";
  if (!rawUrl) {
    return fail("TEST_DATABASE_URL is required");
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return fail("TEST_DATABASE_URL is not a valid URL");
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return fail(`TEST_DATABASE_URL must use postgres:// or postgresql:// (got ${url.protocol.replace(":", "")})`);
  }

  if (url.hash) {
    return fail("TEST_DATABASE_URL must not contain a URL fragment");
  }

  for (const key of url.searchParams.keys()) {
    if (FORBIDDEN_QUERY_KEYS.has(key.toLowerCase())) {
      return fail(`TEST_DATABASE_URL must not override "${key}" in the query string`);
    }
  }

  let username;
  try {
    username = decodeURIComponent(url.username);
  } catch {
    return fail("TEST_DATABASE_URL has a malformed username");
  }
  if (!username || /[\u0000-\u001f\u007f\s]/.test(username)) {
    return fail("TEST_DATABASE_URL must include a valid username");
  }

  let databaseName;
  try {
    databaseName = decodePathSegment(url.pathname);
  } catch {
    return fail("TEST_DATABASE_URL has a malformed database name");
  }
  if (!databaseName) {
    return fail("TEST_DATABASE_URL must name a database explicitly");
  }
  if (!/^[A-Za-z0-9_]+$/.test(databaseName)) {
    return fail(`TEST_DATABASE_URL database name "${databaseName}" is not a plain identifier`);
  }

  const expectedName = typeof env.TEST_EXPECTED_DB_NAME === "string"
    ? env.TEST_EXPECTED_DB_NAME.trim()
    : "";
  const configuredAllowlist = splitList(env.TEST_DB_ALLOWED_NAMES);
  const allowedNames = expectedName
    ? [expectedName]
    : configuredAllowlist.length
      ? configuredAllowlist
      : DEFAULT_ALLOWED_DATABASE_NAMES;

  if (!allowedNames.includes(databaseName)) {
    return fail(
      `database "${databaseName}" is not an allowlisted test database (allowed: ${allowedNames.join(", ")})`,
    );
  }

  if (!url.hostname) {
    return fail("TEST_DATABASE_URL must include a hostname (Unix sockets are not supported by this guard)");
  }

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) {
    return fail("TEST_DATABASE_URL must include a hostname");
  }
  if (hostname.length > 253 || !/^[a-z0-9._:-]+$/.test(hostname)) {
    return fail("TEST_DATABASE_URL has an invalid hostname");
  }
  if (isProductionLikeHostname(hostname)) {
    return fail(`hostname "${hostname}" looks like production and is never allowed for destructive tests`);
  }

  const local = isLocalHostname(hostname);
  if (!local) {
    if (env.ALLOW_REMOTE_TEST_DB !== "1") {
      return fail(`hostname "${hostname}" is not local; set ALLOW_REMOTE_TEST_DB=1 and TEST_DB_REMOTE_HOST_ALLOWLIST explicitly to permit it`);
    }
    const remoteAllowlist = splitList(env.TEST_DB_REMOTE_HOST_ALLOWLIST).map(normalizeHostname);
    if (!remoteAllowlist.includes(hostname)) {
      return fail(`hostname "${hostname}" is not in TEST_DB_REMOTE_HOST_ALLOWLIST`);
    }
  }

  if (url.port && !/^\d+$/.test(url.port)) {
    return fail("TEST_DATABASE_URL has an invalid port");
  }
  const port = url.port ? Number(url.port) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return fail("TEST_DATABASE_URL has an invalid port");
  }

  if (isIP(hostname) === 0 && !hostname.includes(".") && !local) {
    return fail(`hostname "${hostname}" is not a fully qualified or local hostname`);
  }

  return {
    ok: true,
    databaseName,
    hostname,
    port,
    isLocal: local,
    remoteAllowlisted: !local,
  };
}

export function enforceRequiredTestDatabase(guard, env = process.env) {
  if (env.REQUIRE_DB_TESTS === "1" && !guard?.ok) {
    throw new Error(
      `REQUIRE_DB_TESTS=1 but the test database guard rejected the configuration: ${guard?.reason ?? "unknown reason"}`,
    );
  }
}

const verifiedPools = new WeakMap();

/**
 * Confirms the live connection actually reached the verified database before the
 * suite runs destructive SQL. Only current_database() is compared: published
 * Docker ports (and remote DNS) make inet_server_addr()/inet_server_port()
 * differ from the URL authority even when the target is correct.
 */
export async function assertConnectedDatabaseMatches(pool, guard) {
  if (!guard?.ok) {
    throw new Error("Refusing to verify a test database connection before the guard has passed");
  }
  if (!pool || typeof pool.query !== "function") {
    throw new Error("A database pool is required to verify the test database connection");
  }

  const signature = `${guard.databaseName}|${guard.hostname}|${guard.port}|${guard.isLocal}`;
  if (verifiedPools.get(pool) === signature) return;

  let rows;
  try {
    ({ rows } = await pool.query("SELECT current_database() AS database"));
  } catch {
    // Deliberately omit the driver's error: connection errors may echo the URL.
    throw new Error(`Could not verify the test database connection for "${guard.databaseName}"`);
  }

  const row = rows?.[0];
  if (!row) {
    throw new Error("Test database verification returned no rows");
  }
  if (row.database !== guard.databaseName) {
    throw new Error(
      `Connected database "${row.database}" does not match the guarded database "${guard.databaseName}"`,
    );
  }

  verifiedPools.set(pool, signature);
}
