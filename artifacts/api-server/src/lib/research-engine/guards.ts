import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { JobLeaseLostError, RunNotWritableError } from "./errors.ts";

export type JobLease = {
  jobId: string;
  workerId: string;
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Locks the run row for the remainder of the transaction and refuses writes to
 * a run that is no longer active. Cancellation updates the same row, so a
 * persistence transaction and a cancellation cannot interleave: either the
 * write commits before the run becomes terminal, or the guard aborts it.
 */
export async function assertRunWritable(
  tx: Transaction,
  runId: string,
  lease?: JobLease,
): Promise<void> {
  const runGuard = await tx.execute(sql`
    SELECT status FROM agent_runs WHERE id = ${runId} FOR UPDATE
  `);
  const status = runGuard.rows[0]?.status;
  if (status !== "queued" && status !== "running") {
    throw new RunNotWritableError();
  }
  if (!lease) return;

  const jobGuard = await tx.execute(sql`
    SELECT status, locked_by
    FROM research_jobs
    WHERE id = ${lease.jobId}
    FOR UPDATE
  `);
  const job = jobGuard.rows[0];
  if (job?.status !== "processing" || job?.locked_by !== lease.workerId) {
    throw new JobLeaseLostError();
  }
}
