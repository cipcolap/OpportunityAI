import { Router, type IRouter } from "express";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { HealthCheckResponse } from "@workspace/api-zod";
import { logger } from "../lib/logger";

const router: IRouter = Router();

router.get("/healthz", async (_req, res) => {
  let databaseReady = false;
  try {
    await db.execute(sql`select 1`);
    databaseReady = true;
  } catch (error) {
    logger.warn({ err: error }, "Health check database probe failed");
  }

  const authReady = Boolean(process.env.CLERK_SECRET_KEY && process.env.CLERK_PUBLISHABLE_KEY);
  const healthy = databaseReady && authReady;

  res.setHeader("Cache-Control", "no-store");
  res.status(healthy ? 200 : 503).json(
    HealthCheckResponse.parse({ status: healthy ? "ok" : "degraded" }),
  );
});

export default router;
