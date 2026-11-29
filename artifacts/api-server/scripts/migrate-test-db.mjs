import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../src/lib/test-db-guard.mjs";

const guard = evaluateTestDatabase(process.env);
enforceRequiredTestDatabase(guard, process.env);
if (!guard.ok) {
  console.log(`Provenance test migration skipped: ${guard.reason}`);
  process.exit(0);
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { pool } = await import("@workspace/db");
await assertConnectedDatabaseMatches(pool, guard);

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../lib/db/migrations");
const files = [
  "0003_phase2_6_provenance.sql",
  "0003_phase2_6_provenance_backfill.sql",
  "0004_phase2_7_runtime_hardening.sql",
  "0005_phase2_7_role_constraint.sql",
  "0006_phase2_7_backfill_correction.sql",
  "0007_phase2_8_publication_revocation.sql",
  "0008_ted_procurement_page_kind.sql",
  "0009_source_maintenance_sync.sql",
  "0010_student_workspace.sql",
  "0011_notification_reliability.sql",
  "0012_profile_funding_preference.sql",
  "0013_source_http_validators.sql",
];
try {
  for (const file of files) {
    const sql = await readFile(join(migrationsDir, file), "utf8");
    await pool.query(sql);
    console.log(`Applied ${file} to the disposable test database.`);
  }
} finally {
  await pool.end();
}
