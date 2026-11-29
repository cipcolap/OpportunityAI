import { pool } from "@workspace/db";
import app from "./app";
import { listenHost } from "./lib/listen-host";
import { logger } from "./lib/logger";
import { startResearchWorker, stopResearchWorker } from "./lib/research-engine/worker";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const host = listenHost(process.env.NODE_ENV);

function onListening(err?: Error): void {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port, host: host ?? "all", tavilyConfigured: Boolean(process.env.TAVILY_API_KEY) }, "Server listening");
  startResearchWorker();
}

const server = host ? app.listen(port, host, onListening) : app.listen(port, onListening);

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down");

  const force = setTimeout(() => {
    logger.error("Graceful shutdown timed out; forcing exit");
    process.exit(1);
  }, 15_000);
  force.unref?.();

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  try {
    await stopResearchWorker(5_000);
  } catch (error) {
    logger.error({ err: error }, "Stopping the research worker failed");
  }

  try {
    await pool.end();
  } catch (error) {
    logger.error({ err: error }, "Closing the database pool failed");
  }

  clearTimeout(force);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
