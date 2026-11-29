import type { Request, RequestHandler } from "express";
import { getCurrentUserId } from "./auth";

type RateLimitOptions = {
  windowMs: number;
  max: number;
  name: string;
  key?: (req: Request) => string;
};

type Bucket = { count: number; resetAt: number };

const SWEEP_INTERVAL_MS = 60_000;

export function rateLimit(options: RateLimitOptions): RequestHandler {
  const buckets = new Map<string, Bucket>();
  let lastSweep = Date.now();

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastSweep > SWEEP_INTERVAL_MS) {
      lastSweep = now;
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key);
      }
    }

    const identity = options.key
      ? options.key(req)
      : getCurrentUserId(req) ?? req.ip ?? req.socket.remoteAddress ?? "unknown";
    const key = `${options.name}:${identity}`;
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      res.setHeader("RateLimit-Remaining", String(options.max - 1));
      next();
      return;
    }

    if (bucket.count >= options.max) {
      const retryAfter = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({ error: "Too many requests. Please try again later." });
      return;
    }

    bucket.count += 1;
    res.setHeader("RateLimit-Remaining", String(options.max - bucket.count));
    next();
  };
}
