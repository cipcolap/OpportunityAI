type ResearchResultEvent = {
  runId: string;
  kind: string;
  metadata: unknown;
};

export function getOpportunityIdsForRun(events: ResearchResultEvent[], runId: string): string[] {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.runId !== runId || event.kind !== "persist_source") continue;
    if (!event.metadata || typeof event.metadata !== "object" || Array.isArray(event.metadata)) continue;
    const opportunityId = (event.metadata as Record<string, unknown>).opportunityId;
    if (typeof opportunityId === "string" && opportunityId.length > 0) ids.add(opportunityId);
  }
  return [...ids];
}
