import { randomUUID } from "node:crypto";
import { agentEventsTable, db } from "@workspace/db";

export const RUN_EVENT_KINDS = {
  created: "run_created",
  started: "run_started",
  sourceStarted: "source_started",
  sourceCompleted: "source_completed",
  sourceFailed: "source_failed",
  candidateDiscovered: "candidate_discovered",
  candidatePersisted: "candidate_persisted",
  retryScheduled: "retry_scheduled",
  completed: "run_completed",
  partial: "run_partial",
  failed: "run_failed",
  cancelled: "run_cancelled",
} as const;

export async function addRunEvent(
  runId: string,
  kind: string,
  message: string,
  status: string,
  metadata: Record<string, unknown> = {},
) {
  const [event] = await db
    .insert(agentEventsTable)
    .values({ id: randomUUID(), runId, kind, message, status, metadata })
    .returning();
  return event;
}
