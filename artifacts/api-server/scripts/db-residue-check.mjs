#!/usr/bin/env node
/**
 * MVP P0.4 §6B — the fixture-residue gate for the disposable test database.
 *
 * Every integration fixture is expected to remove exactly the rows it created.
 * A suite that leaks rows is not caught by a passing TAP summary, and the leak
 * quietly becomes the schema's "normal" state, so a later fixture that counts
 * rows — or a later report that reads a number out of this database — inherits
 * someone else's leftover. This script compares the row counts of the tables the
 * fixtures write, taken before and after a full database suite run.
 *
 * It is read-only. Any change in a watched count is reported, because a fixture
 * that deletes rows it did not create is the same class of mistake as one that
 * leaks them.
 *
 * `source_registry` is deliberately not watched: `recordSourceHealth` upserts the
 * live health of each source through the production path, so its rows are shared
 * configuration state with a timestamp, not fixture data.
 *
 * Usage:
 *   TEST_DATABASE_URL=… TEST_EXPECTED_DB_NAME=… node scripts/db-residue-check.mjs snapshot /tmp/residue.json
 *   … run the database suite …
 *   TEST_DATABASE_URL=… TEST_EXPECTED_DB_NAME=… node scripts/db-residue-check.mjs verify /tmp/residue.json
 */
import { readFile, writeFile } from "node:fs/promises";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../src/lib/test-db-guard.mjs";

const WATCHED_TABLES = [
  "agent_runs",
  "agent_events",
  "research_jobs",
  "research_candidates",
  "candidate_discoveries",
  "research_run_opportunities",
  "users",
  "user_profiles",
  "opportunities",
  "opportunity_sources",
  "opportunity_requirements",
  "opportunity_eligibility",
  "opportunity_identity_decisions",
  "source_documents",
  "source_events",
  "fact_claims",
  "evidence_records",
  "saved_opportunities",
  "application_plans",
  "application_tasks",
  "match_results",
];

const mode = process.argv[2];
const path = process.argv[3];

function fail(message) {
  console.error(`db-residue-check: ${message}`);
  process.exit(2);
}

if (mode !== "snapshot" && mode !== "verify") {
  fail("usage: db-residue-check.mjs <snapshot|verify> <file>");
}
if (!path) fail("no snapshot file was given.");

const guard = evaluateTestDatabase(process.env);
enforceRequiredTestDatabase(guard, process.env);
if (!guard.ok) fail(`refusing to run: ${guard.reason}`);

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const dbModule = await import("@workspace/db");
await assertConnectedDatabaseMatches(dbModule.pool, guard);

const counts = {};
for (const table of WATCHED_TABLES) {
  // Guarded against a schema that has not been migrated yet: a missing table is
  // a reason to refuse the check, never a silent zero.
  const exists = await dbModule.pool.query("select to_regclass($1)::text as name", [`public.${table}`]);
  if (!exists.rows[0]?.name) fail(`table ${table} does not exist in ${guard.databaseName}; refusing to compare.`);
  const counted = await dbModule.pool.query(`select count(*)::int as count from "${table}"`);
  counts[table] = Number(counted.rows[0].count);
}

if (mode === "snapshot") {
  await writeFile(path, `${JSON.stringify({ databaseName: guard.databaseName, counts }, null, 2)}\n`);
  console.log(`db-residue-check: snapshot of ${guard.databaseName} written to ${path}`);
  await dbModule.pool.end();
  process.exit(0);
}

const stored = JSON.parse(await readFile(path, "utf8"));
if (stored.databaseName !== guard.databaseName) {
  fail(`the snapshot belongs to ${stored.databaseName}, not ${guard.databaseName}.`);
}
const changes = [];
for (const table of WATCHED_TABLES) {
  const before = Number(stored.counts[table]);
  const after = counts[table];
  if (before === after) continue;
  changes.push(`${table}: ${before} → ${after} (${after > before ? "+" : ""}${after - before})`);
}
if (changes.length) {
  console.error(`db-residue-check: ${changes.length} table(s) changed during the suite:`);
  for (const change of changes) console.error(`  ${change}`);
  console.error("Every integration fixture must delete exactly the rows it created.");
  await dbModule.pool.end();
  process.exit(1);
}
console.log(`db-residue-check: no fixture residue in ${guard.databaseName} (${WATCHED_TABLES.length} tables compared).`);
await dbModule.pool.end();
process.exit(0);
