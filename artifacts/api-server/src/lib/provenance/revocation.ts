import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  opportunitySourcesTable,
  sourceEventsTable,
  type SourceEvent,
} from "@workspace/db";
import { projectOpportunityFactsLocked, type FactProjection } from "./fact-projection.ts";
import {
  recordSourceEvent,
  updateSourceProvenance,
  type ProvenanceExecutor,
} from "./repository.ts";
import {
  PUBLICATION_REAPPROVED_EVENT,
  PUBLICATION_REVOKED_EVENT,
  REVOKED_VISIBILITY,
  publicationAuditDetails,
  publicationEventInput,
  publicationLockFromEvents,
  type PublicationAction,
  type PublicationLock,
} from "./revocation-audit.ts";

/**
 * Migration 0007 widens the `source_events` type vocabulary with the two
 * publication actions. Where it has not been applied, the same audit payload is
 * recorded on a `visibility_changed` event instead, because losing the revocation
 * record is worse than sharing an event type with a grant.
 */
export async function publicationRevocationVocabularyReady(
  executor: ProvenanceExecutor,
): Promise<boolean> {
  const result = await executor.execute(sql`
    select 1
    from pg_constraint c
    where c.conrelid = to_regclass('public.source_events')
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) like '%publication_revoked%'
    limit 1
  `);
  return result.rows.length > 0;
}

/**
 * Reads the publication lock for one source. Only the two action events and
 * their `visibility_changed` fallback are fetched, ordered newest first, so this
 * stays cheap next to the rest of an ingestion transaction.
 */
export async function loadPublicationLock(
  executor: ProvenanceExecutor,
  sourceId: string,
): Promise<PublicationLock> {
  const rows = await executor
    .select()
    .from(sourceEventsTable)
    .where(and(
      eq(sourceEventsTable.sourceId, sourceId),
      or(
        inArray(sourceEventsTable.eventType, [PUBLICATION_REVOKED_EVENT, PUBLICATION_REAPPROVED_EVENT]),
        sql`${sourceEventsTable.details} ->> 'publicationAction' in ('revoked', 'reapproved')`,
      ),
    ))
    .orderBy(desc(sourceEventsTable.occurredAt), desc(sourceEventsTable.createdAt), desc(sourceEventsTable.id))
    .limit(1);
  return publicationLockFromEvents(rows);
}

function requireAttribution(input: { initiatedBy: string; reason: string }): void {
  if (!input.initiatedBy.trim()) {
    throw new Error("A publication action needs an initiator to be auditable.");
  }
  if (!input.reason.trim()) {
    throw new Error("A publication action needs a reason to be auditable.");
  }
}

export type PublicationRevocation = {
  changed: boolean;
  revoked: boolean;
  sourceId: string;
  opportunityId: string;
  visibilityBefore: string;
  visibilityAfter: string;
  event: SourceEvent | null;
  projection: FactProjection | null;
};

/**
 * Takes one source back to the safe visibility and records who did it, why and
 * when. Nothing is deleted: the documents, discoveries, claims and evidence all
 * stay, and only the source's own visibility and the opportunity columns those
 * claims alone supported change. An already revoked source is left untouched, so
 * repeating the action cannot rewrite the audit trail or the timestamps.
 *
 * There is deliberately no HTTP route here: the API has no operator
 * authentication, and an endpoint that could unpublish any source would be
 * reachable by every signed-in user.
 */
export async function revokeSourcePublication(
  executor: ProvenanceExecutor,
  input: {
    sourceId: string;
    initiatedBy: string;
    reason: string;
    ruleId?: string | null;
    initiatedAt?: Date;
  },
): Promise<PublicationRevocation> {
  requireAttribution(input);
  const initiatedAt = input.initiatedAt ?? new Date();
  await executor.execute(sql`
    select id from ${opportunitySourcesTable} where id = ${input.sourceId} for update
  `);
  const [current] = await executor
    .select()
    .from(opportunitySourcesTable)
    .where(eq(opportunitySourcesTable.id, input.sourceId))
    .limit(1);
  if (!current) throw new Error("The source to revoke no longer exists.");

  const lock = await loadPublicationLock(executor, input.sourceId);
  const alreadyRevoked = lock.revoked && current.visibility === REVOKED_VISIBILITY;
  if (alreadyRevoked) {
    return {
      changed: false, revoked: true, sourceId: current.id, opportunityId: current.opportunityId,
      visibilityBefore: current.visibility, visibilityAfter: current.visibility,
      event: null, projection: null,
    };
  }

  const wasPublished = current.visibility === "public";
  const { source } = wasPublished
    ? await updateSourceProvenance(executor, current.id, { visibility: REVOKED_VISIBILITY })
    : { source: current };

  const extended = await publicationRevocationVocabularyReady(executor);
  const details = publicationAuditDetails({
    action: "revoked",
    visibilityBefore: current.visibility,
    visibilityAfter: source.visibility,
    initiatedBy: input.initiatedBy,
    initiatedAt,
    reason: input.reason,
    reusePolicy: source.reusePolicy,
    authority: source.authority,
    authorityRule: source.authorityReason,
    documentId: source.documentId,
  });
  if (input.ruleId) details.ruleId = input.ruleId;
  const eventInput = publicationEventInput({
    sourceId: source.id,
    documentId: source.documentId,
    action: "revoked",
    details,
    occurredAt: initiatedAt,
    extendedVocabulary: extended,
  });
  const event = await recordSourceEvent(executor, {
    sourceId: source.id,
    documentId: source.documentId,
    eventType: eventInput.eventType,
    details: eventInput.details,
    occurredAt: initiatedAt,
  });

  const projection = await projectOpportunityFactsLocked(executor, source.opportunityId);
  return {
    changed: true, revoked: true, sourceId: source.id, opportunityId: source.opportunityId,
    visibilityBefore: current.visibility, visibilityAfter: source.visibility, event, projection,
  };
}

export type PublicationReapproval = {
  changed: boolean;
  revoked: boolean;
  sourceId: string;
  event: SourceEvent | null;
};

/**
 * Lifts a revocation on an operator's explicit decision. It publishes nothing:
 * visibility stays in the safe state, and the source can only become public
 * again by passing the central publication policy on a later check, which is the
 * re-verification the revocation was asking for.
 */
export async function reapproveSourcePublication(
  executor: ProvenanceExecutor,
  input: {
    sourceId: string;
    initiatedBy: string;
    reason: string;
    initiatedAt?: Date;
  },
): Promise<PublicationReapproval> {
  requireAttribution(input);
  const initiatedAt = input.initiatedAt ?? new Date();
  const [row] = await executor
    .select()
    .from(opportunitySourcesTable)
    .where(eq(opportunitySourcesTable.id, input.sourceId))
    .limit(1);
  if (!row) throw new Error("The source to re-approve no longer exists.");

  const lock = await loadPublicationLock(executor, input.sourceId);
  if (!lock.revoked) {
    return { changed: false, revoked: false, sourceId: row.id, event: null };
  }

  const extended = await publicationRevocationVocabularyReady(executor);
  const details = publicationAuditDetails({
    action: "reapproved",
    visibilityBefore: row.visibility,
    visibilityAfter: row.visibility,
    initiatedBy: input.initiatedBy,
    initiatedAt,
    reason: input.reason,
    reusePolicy: row.reusePolicy,
    authority: row.authority,
    authorityRule: row.authorityReason,
    documentId: row.documentId,
  });
  const eventInput = publicationEventInput({
    sourceId: row.id,
    documentId: row.documentId,
    action: "reapproved",
    details,
    occurredAt: initiatedAt,
    extendedVocabulary: extended,
  });
  const event = await recordSourceEvent(executor, {
    sourceId: row.id,
    documentId: row.documentId,
    eventType: eventInput.eventType,
    details: eventInput.details,
    occurredAt: initiatedAt,
  });
  return { changed: true, revoked: false, sourceId: row.id, event };
}
