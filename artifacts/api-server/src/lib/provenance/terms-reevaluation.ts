import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  opportunitySourcesTable,
  sourceDocumentsTable,
  sourceEventsTable,
} from "@workspace/db";
import { getSourceDefinition, sourceContentTermsStatus } from "../sources/registry.ts";
import type { AuthorityTier } from "./authority.ts";
import { evaluateSourcePublication, type PublicationDecision } from "./publication.ts";
import { resolvePublisherTrust, type PublisherTrustDecision } from "./publisher-trust.ts";
import { resolveOperatorOwnership } from "./operator-ownership.ts";
import type { ProvenanceExecutor } from "./repository.ts";
import { loadPublicationLock, revokeSourcePublication } from "./revocation.ts";
import {
  PUBLICATION_POLICY_INITIATOR,
  PUBLICATION_REAPPROVED_EVENT,
  PUBLICATION_REVOKED_EVENT,
} from "./revocation-audit.ts";

export const TERMS_REEVALUATION_POLICY_VERSION = "terms-reevaluation-v1";

/** The event types that carry the terms statement a publication decision rested on. */
const TERMS_EVENT_TYPES = [
  "visibility_changed",
  "publication_granted",
  PUBLICATION_REVOKED_EVENT,
  PUBLICATION_REAPPROVED_EVENT,
];

export type PublishedSourceReevaluation = {
  sourceId: string;
  opportunityId: string;
  url: string;
  host: string | null;
  /** The provider that fetched the page, read from its own `discovered` event. */
  sourceKey: string | null;
  /** Terms as the registry states them now. */
  termsStatusNow: string | null;
  /** Terms recorded on the source's latest audited publication decision. */
  termsStatusRecorded: string | null;
  publisherTrust: PublisherTrustDecision;
  decision: PublicationDecision;
  /** True when the policy now refuses what the row currently holds: `public`. */
  demotes: boolean;
};

export type ReevaluationReport = {
  /** False unless the caller asked for it; a dry run writes nothing at all. */
  applied: boolean;
  scanned: number;
  demoted: { sourceId: string; eventId: string | null }[];
  items: PublishedSourceReevaluation[];
};

/**
 * The provider key is not stored on the source row, so it is read from the one
 * event that recorded it when the row was created. A source with no recorded
 * provider has no registry statement to re-read, which is not a terms change.
 */
async function providerKeys(
  executor: ProvenanceExecutor,
  sourceIds: string[],
): Promise<Map<string, { sourceKey: string | null; termsStatus: string | null }>> {
  const result = new Map<string, { sourceKey: string | null; termsStatus: string | null }>();
  if (!sourceIds.length) return result;
  const rows = await executor
    .select({
      sourceId: sourceEventsTable.sourceId,
      eventType: sourceEventsTable.eventType,
      sourceKey: sql<string | null>`${sourceEventsTable.details} ->> 'sourceKey'`,
      termsStatus: sql<string | null>`${sourceEventsTable.details} ->> 'termsStatus'`,
      occurredAt: sourceEventsTable.occurredAt,
    })
    .from(sourceEventsTable)
    .where(inArray(sourceEventsTable.sourceId, sourceIds))
    .orderBy(asc(sourceEventsTable.sourceId), asc(sourceEventsTable.occurredAt), asc(sourceEventsTable.id));
  for (const row of rows as { sourceId: string; eventType: string; sourceKey: string | null; termsStatus: string | null }[]) {
    const current = result.get(row.sourceId) ?? { sourceKey: null, termsStatus: null };
    if (row.eventType === "discovered" && !current.sourceKey && row.sourceKey) current.sourceKey = row.sourceKey;
    if (TERMS_EVENT_TYPES.includes(row.eventType) && row.termsStatus) current.termsStatus = row.termsStatus;
    result.set(row.sourceId, current);
  }
  return result;
}

/**
 * Re-reads the operator-owned policy facts — Source Registry terms, the approved
 * publisher hosts and any page ownership confirmation — for sources that are
 * already published, and runs them through the central publication evaluator
 * without re-fetching a page.
 *
 * This exists because a grant earned at fetch time is not a permanent licence:
 * if the registry later says `restricted`, or an operator withdraws a publisher
 * approval or a page confirmation, the published row has to come back down even
 * if nobody ever fetches that page again. Page-side facts are passed through
 * exactly as last recorded, so one stale document can never unpublish anything
 * here; only a policy fact the registry or an operator owns can.
 *
 * It runs as a dry analysis by default. `apply` is what turns a finding into an
 * audited revocation, and the revocation path is the same one an operator uses,
 * so the audit record has the same shape and the history stays intact.
 */
export async function reevaluatePublishedSourcePolicies(
  executor: ProvenanceExecutor,
  input: {
    apply?: boolean;
    limit?: number;
    sourceIds?: string[];
    env?: NodeJS.ProcessEnv;
    initiatedBy?: string;
    initiatedAt?: Date;
  } = {},
): Promise<ReevaluationReport> {
  const apply = input.apply === true;
  const limit = input.limit ?? 500;
  const initiatedAt = input.initiatedAt ?? new Date();
  const initiatedBy = input.initiatedBy ?? PUBLICATION_POLICY_INITIATOR;

  const rows = await executor
    .select({
      source: opportunitySourcesTable,
      document: sourceDocumentsTable,
    })
    .from(opportunitySourcesTable)
    .leftJoin(sourceDocumentsTable, eq(opportunitySourcesTable.documentId, sourceDocumentsTable.id))
    .where(and(
      eq(opportunitySourcesTable.visibility, "public"),
      input.sourceIds?.length ? inArray(opportunitySourcesTable.id, input.sourceIds) : undefined,
    ))
    .orderBy(desc(opportunitySourcesTable.lastSeenAt), asc(opportunitySourcesTable.id))
    .limit(limit);

  const keys = await providerKeys(executor, rows.map((row) => row.source.id));
  const items: PublishedSourceReevaluation[] = [];
  const demoted: { sourceId: string; eventId: string | null }[] = [];

  for (const row of rows) {
    const recorded = keys.get(row.source.id) ?? { sourceKey: null, termsStatus: null };
    const definition = recorded.sourceKey ? getSourceDefinition(recorded.sourceKey) : undefined;
    const termsStatusNow = definition ? sourceContentTermsStatus(definition) : null;
    const publisherTrust = resolvePublisherTrust({
      host: row.source.domain,
      declaredPublisher: row.document?.publisherName ?? null,
      env: input.env,
    });
    const lock = await loadPublicationLock(executor, row.source.id);
    // An ownership confirmation is operator state too, so withdrawing it has to
    // reach a published row here, without waiting for anyone to fetch the page
    // again. The row's own stored rule is the basis: this path never recomputes
    // authority, so it is the rule the grant was made under.
    const operatorOwnership = resolveOperatorOwnership({
      host: row.source.domain,
      canonicalUrl: row.source.url,
      declaredPublisher: row.document?.publisherName ?? null,
      trust: publisherTrust,
      env: input.env,
    });
    const decision = evaluateSourcePublication({
      termsStatus: termsStatusNow,
      reusePolicy: row.source.reusePolicy,
      authority: row.source.authority as AuthorityTier,
      currentCycle: cycleStateOf(row.document?.cycleState),
      publishedAt: row.document?.publishedAt ?? null,
      currentVisibility: row.source.visibility,
      publisherTrust,
      operatorOwnership,
      authorityRuleId: row.source.authorityReason,
      revoked: lock.revoked,
    });
    const demotes = decision.visibility !== "public";
    items.push({
      sourceId: row.source.id,
      opportunityId: row.source.opportunityId,
      url: row.source.url,
      host: row.source.domain,
      sourceKey: recorded.sourceKey,
      termsStatusNow,
      termsStatusRecorded: recorded.termsStatus,
      publisherTrust,
      decision,
      demotes,
    });
    if (!demotes || !apply) continue;
    const termsLabel = termsStatusNow ?? `no statement for ${recorded.sourceKey ?? "an unknown provider"}`;
    const trustLabel = publisherTrust.trusted
      ? `still approved (${publisherTrust.ruleId})`
      : `no longer approved (${publisherTrust.ruleId})`;
    const revocation = await revokeSourcePublication(executor, {
      sourceId: row.source.id,
      initiatedBy,
      initiatedAt,
      ruleId: decision.ruleId,
      reason: `${decision.reason} Found by ${TERMS_REEVALUATION_POLICY_VERSION}: the registry now states `
        + `${termsLabel} and the publisher host ${row.source.domain ?? "is unreadable"} is ${trustLabel}.`,
    });
    demoted.push({ sourceId: row.source.id, eventId: revocation.event?.id ?? null });
  }

  return { applied: apply, scanned: rows.length, demoted, items };
}

function cycleStateOf(state: string | null | undefined): boolean | "undated" | "unknown" {
  if (state === "current") return true;
  if (state === "undated") return "undated";
  return "unknown";
}
