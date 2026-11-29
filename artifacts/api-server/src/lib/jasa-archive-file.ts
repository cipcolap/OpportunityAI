import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

export type LoadedJasaArchive = {
  archive: unknown;
  path: string;
  contentHash: string;
};

export async function loadJasaArchiveFile(requestedPath: string): Promise<LoadedJasaArchive> {
  const path = requestedPath.trim() ? resolve(requestedPath.trim()) : "";
  if (!path) throw new Error("JASA_ARCHIVE_PATH must name a JSON export or production ZIP.");
  const info = await stat(path);
  if (!info.isFile()) throw new Error("JASA_ARCHIVE_PATH must name a file.");
  if (info.size > MAX_ARCHIVE_BYTES) throw new Error("The JASA archive exceeds the 64 MiB safety limit.");

  const extension = extname(path).toLowerCase();
  let source: string;
  if (extension === ".json") {
    source = await readFile(path, "utf8");
  } else if (extension === ".zip") {
    const { stdout } = await execFileAsync("unzip", ["-p", path, "jasa_opportunities.json"], {
      maxBuffer: MAX_ARCHIVE_BYTES,
    });
    source = stdout;
  } else {
    throw new Error("Use the JASA JSON export or production ZIP; XLSX is not the preferred import source.");
  }
  if (Buffer.byteLength(source, "utf8") > MAX_ARCHIVE_BYTES) {
    throw new Error("The extracted JASA JSON exceeds the 64 MiB safety limit.");
  }
  return {
    archive: JSON.parse(source) as unknown,
    path,
    contentHash: createHash("sha256").update(source).digest("hex"),
  };
}
