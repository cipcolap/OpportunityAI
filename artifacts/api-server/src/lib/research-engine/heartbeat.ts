import { JobLeaseLostError } from "./errors.ts";

export type LeaseHeartbeatOptions = {
  intervalMs: number;
  renew: () => Promise<boolean>;
  onLost: (reason: string) => void;
  onError?: (error: unknown) => void;
};

/**
 * Renews a database lease until stopped or until ownership is lost. A failed
 * renewal stops the heartbeat immediately so the job handler can abort before
 * writing anything else.
 */
export function startLeaseHeartbeat(options: LeaseHeartbeatOptions): () => void {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running = false;
  let lost = false;

  const fail = (reason: string, error?: unknown) => {
    if (lost) return;
    lost = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (error !== undefined) options.onError?.(error);
    options.onLost(reason);
  };

  const tick = async () => {
    if (stopped || running || lost) return;
    running = true;
    try {
      const renewed = await options.renew();
      if (stopped || lost) return;
      if (!renewed) fail("The job lease is no longer owned by this worker.");
    } catch (error) {
      if (stopped || lost) return;
      fail("The job lease heartbeat failed.", error);
    } finally {
      running = false;
    }
  };

  timer = setInterval(() => void tick(), Math.max(1, options.intervalMs));
  timer.unref?.();

  return () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function throwIfLeaseLost(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new JobLeaseLostError();
}
