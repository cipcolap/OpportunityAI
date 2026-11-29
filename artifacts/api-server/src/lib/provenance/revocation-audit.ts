import { PUBLICATION_POLICY_VERSION, type PublicationDecision } from "./publication.ts";
import type { SourceEvent } from "@workspace/db";

export const REVOCATION_POLICY_VERSION = "revocation-v1";
export const PUBLICATION_REVOKED_EVENT = "publication_revoked";
export const PUBLICATION_REAPPROVED_EVENT = "publication_reapproved";
/** The only visibility a revoked source may hold; a new state would need a migration. */
export const REVOKED_VISIBILITY = "run_private";
/** Recorded as the initiator when a policy fact takes a published source down by itself. */
export const PUBLICATION_POLICY_INITIATOR = "publication-policy";

export type PublicationAction = "revoked" | "reapproved";

export type PublicationLock = {
  revoked: boolean;
  /** The event that decided the lock, so its reason, initiator and time travel with it. */
  event: PublicationActionRecord | null;
};

export type PublicationActionRecord = {
  action: PublicationAction;
  reason: string | null;
  initiatedBy: string | null;
  initiatedAt: Date | null;
  ruleId: string | null;
  eventId: string;
};

/**
 * The one audit payload for every publication state change, shared by the
 * operator's revocation and by a policy-driven demotion inside ingestion, so an
 * audit reader sees the same keys whichever path moved the row.
 */
export function publicationAuditDetails(input: {
  action: PublicationAction;
  decision?: PublicationDecision | null;
  visibilityBefore: string;
  visibilityAfter: string;
  initiatedBy: string;
  initiatedAt: Date;
  reason?: string | null;
  termsStatus?: string | null;
  reusePolicy?: string | null;
  authority?: string | null;
  authorityRule?: string | null;
  publisherTrustRule?: string | null;
  publisherTrustState?: string | null;
  documentId?: string | null;
}): Record<string, unknown> {
  return {
    publicationAction: input.action,
    visibilityBefore: input.visibilityBefore,
    visibilityAfter: input.visibilityAfter,
    reason: input.reason ?? input.decision?.reason ?? null,
    ruleId: input.decision?.ruleId ?? null,
    policy: PUBLICATION_POLICY_VERSION,
    revocationPolicy: REVOCATION_POLICY_VERSION,
    initiatedBy: input.initiatedBy,
    initiatedAt: input.initiatedAt.toISOString(),
    termsStatus: input.termsStatus ?? null,
    reusePolicy: input.reusePolicy ?? null,
    authority: input.authority ?? null,
    authorityRule: input.authorityRule ?? null,
    publisherTrust: input.publisherTrustState ?? null,
    publisherTrustRule: input.publisherTrustRule ?? null,
    documentId: input.documentId ?? null,
  };
}

export function publicationEventInput(input: {
  sourceId: string;
  documentId?: string | null;
  action: PublicationAction;
  details: Record<string, unknown>;
  occurredAt: Date;
  extendedVocabulary: boolean;
}): { eventType: string; details: Record<string, unknown> } {
  return input.extendedVocabulary
    ? {
      eventType: input.action === "revoked" ? PUBLICATION_REVOKED_EVENT : PUBLICATION_REAPPROVED_EVENT,
      details: input.details,
    }
    : { eventType: "visibility_changed", details: { ...input.details, legacyPublicationEventFallback: true } };
}

function actionFromEvent(event: SourceEvent): PublicationActionRecord | null {
  const details = (event.details ?? {}) as Record<string, unknown>;
  const action = event.eventType === PUBLICATION_REVOKED_EVENT
    ? "revoked"
    : event.eventType === PUBLICATION_REAPPROVED_EVENT
      ? "reapproved"
      : details.publicationAction === "revoked" || details.publicationAction === "reapproved"
        ? details.publicationAction
        : null;
  if (!action) return null;
  return {
    action,
    reason: typeof details.reason === "string" ? details.reason : null,
    initiatedBy: typeof details.initiatedBy === "string" ? details.initiatedBy : null,
    initiatedAt: event.occurredAt,
    ruleId: typeof details.ruleId === "string" ? details.ruleId : null,
    eventId: event.id,
  };
}

/**
 * The latest recorded action decides the lock, so a re-approval lifts exactly the
 * revocation it names and nothing else. `events` is expected newest first, which
 * is the order the audit query asks the database for.
 */
export function publicationLockFromEvents(events: readonly SourceEvent[]): PublicationLock {
  for (const event of events) {
    const record = actionFromEvent(event);
    if (record) return { revoked: record.action === "revoked", event: record };
  }
  return { revoked: false, event: null };
}
