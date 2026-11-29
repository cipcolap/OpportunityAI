#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { promisify } from "node:util";
import { register } from "node:module";
import {
  assertConnectedDatabaseMatches,
  evaluateTestDatabase,
} from "../src/lib/test-db-guard.mjs";

const execFileAsync = promisify(execFile);
const requestedArchivePath = process.argv[2] ?? process.env.JASA_ARCHIVE_PATH ?? "";
const archivePath = requestedArchivePath ? resolve(requestedArchivePath) : "";
const guard = evaluateTestDatabase(process.env);

function fail(message) {
  console.error(`import-jasa: ${message}`);
  process.exit(1);
}

if (!archivePath) {
  fail("provide a JASA JSON/ZIP path as the first argument or set JASA_ARCHIVE_PATH.");
}
if (!guard.ok) fail(`refusing to run: ${guard.reason}`);

let archive;
try {
  const info = await stat(archivePath);
  if (!info.isFile()) fail("the JASA archive path must name a file.");
  const extension = extname(archivePath).toLowerCase();
  if (extension === ".json") {
    archive = JSON.parse(await readFile(archivePath, "utf8"));
  } else if (extension === ".zip") {
    const { stdout } = await execFileAsync("unzip", ["-p", archivePath, "jasa_opportunities.json"], {
      maxBuffer: 64 * 1024 * 1024,
    });
    archive = JSON.parse(stdout);
  } else {
    fail("use the JASA JSON export or the production ZIP; XLSX is not the preferred import source.");
  }
} catch (error) {
  fail(`could not read the JASA archive: ${error instanceof Error ? error.message : String(error)}`);
}

if (!Array.isArray(archive)) fail("the JASA JSON export must contain a top-level array.");

register("../src/lib/test/ts-extension-hooks.mjs", import.meta.url);
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const dbModule = await import("@workspace/db");
await assertConnectedDatabaseMatches(dbModule.pool, guard);

try {
  const { importJasaArchive, jasaDisplayApproved } = await import("../src/lib/jasa-import.ts");
  const report = await importJasaArchive(archive, { env: process.env });
  console.log(JSON.stringify({
    database: guard.databaseName,
    archivePath,
    displayApproved: jasaDisplayApproved(process.env),
    report,
  }, null, 2));
  if (report.rejected > 0) process.exitCode = 1;
} finally {
  await dbModule.pool.end();
}
