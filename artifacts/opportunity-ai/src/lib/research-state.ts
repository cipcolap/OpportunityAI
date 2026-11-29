import type { TranslationKey } from './i18n-messages';

export type PanelView = "idle" | "loading" | "error" | "ready";

export type ResearchEvent = {
  kind: string;
  message: string;
  metadata?: Record<string, unknown>;
};

const eventKeys: Record<string, TranslationKey> = {
  planning: "research.event.planning",
  run_created: "research.event.runCreated",
  run_started: "research.event.runStarted",
  source_started: "research.event.sourceStarted",
  source_completed: "research.event.sourceCompleted",
  source_failed: "research.event.sourceFailed",
  candidate_discovered: "research.event.candidateDiscovered",
  candidate_persisted: "research.event.candidatePersisted",
  retry_scheduled: "research.event.retryScheduled",
  run_completed: "research.event.runCompleted",
  run_partial: "research.event.runPartial",
  run_failed: "research.event.runFailed",
  run_cancelled: "research.event.runCancelled",
};

export function localizedResearchEvent(
  event: ResearchEvent,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  const key = eventKeys[event.kind];
  if (!key) return event.message;
  return t(key, researchEventParams(event));
}

export function researchEventParams(
  event: ResearchEvent,
): Record<string, string | number> {
  const metadata = event.metadata ?? {};
  const params: Record<string, string | number> = {};
  for (const name of ["sourceKey", "sourceName", "title", "message", "errorSummary"] as const) {
    const value = metadata[name];
    if (typeof value === "string" && value.trim()) params[name] = value;
  }
  for (const name of [
    "queryCount", "attempt", "attempts", "delaySeconds", "delayMs", "found", "saved", "errors",
    "totalSources", "completedSources", "failedSources", "discoveredCandidates", "persistedOpportunities",
  ] as const) {
    const value = metadata[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) params[name] = value;
  }
  if (typeof metadata.delayMs === "number" && Number.isFinite(metadata.delayMs) && metadata.delayMs >= 0) {
    params.delaySeconds = Math.round(metadata.delayMs / 1000);
  }
  return params;
}

export type ProviderMessageKey =
  | "research.provider.completed"
  | "research.provider.partial"
  | "research.provider.failed"
  | "research.provider.noSources"
  | "research.provider.noRecords"
  | "research.provider.cancelled";

export function providerMessageKey(
  status: string,
  message: string | null | undefined,
): ProviderMessageKey | null {
  if (status === "cancelled" || message === "Research run was cancelled. No new results will be saved.") {
    return "research.provider.cancelled";
  }
  if (status === "completed" || message === "Research finished. Retrieved sources are linked and readable; official status and opportunity facts remain unverified.") {
    return "research.provider.completed";
  }
  if (status === "partial" || message?.startsWith("Research finished partially") === true) {
    return "research.provider.partial";
  }
  if (status === "failed") {
    if (message === "No enabled search sources were available for this research run.") return "research.provider.noSources";
    return "research.provider.failed";
  }
  return null;
}

export function runPanelView(input: {
  runId: string;
  hasRun: boolean;
  isLoading: boolean;
  isError: boolean;
}): PanelView {
  if (!input.runId) return "idle";
  if (input.hasRun) return "ready";
  if (input.isError) return "error";
  if (input.isLoading) return "loading";
  return "loading";
}

export type EventsView = "hidden" | "loading" | "error" | "empty" | "ready";

export function eventsView(input: {
  hasRun: boolean;
  eventCount: number;
  isLoading: boolean;
  isError: boolean;
}): EventsView {
  if (!input.hasRun) return "hidden";
  if (input.eventCount > 0) return "ready";
  if (input.isError) return "error";
  if (input.isLoading) return "loading";
  return "empty";
}

export function cancelControls(input: {
  isActive: boolean;
  isPending: boolean;
}): { visible: boolean; disabled: boolean; labelKey: TranslationKey; canRequest: boolean } {
  if (!input.isActive) {
    return { visible: false, disabled: true, labelKey: "research.cancel", canRequest: false };
  }
  return {
    visible: true,
    disabled: input.isPending,
    labelKey: input.isPending ? "research.cancelling" : "research.cancel",
    canRequest: !input.isPending,
  };
}

export function cancellationError(
  isError: boolean,
  attemptedRunId: string | null | undefined,
  selectedRunId: string,
): TranslationKey | null {
  return isError && attemptedRunId === selectedRunId
    ? "research.cancelError"
    : null;
}
