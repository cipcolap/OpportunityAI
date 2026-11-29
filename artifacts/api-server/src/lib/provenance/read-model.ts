import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agentRunsTable,
  db,
  evidenceRecordsTable,
  factClaimsTable,
  opportunitySourcesTable,
  opportunitiesTable,
  researchRunOpportunitiesTable,
  sourceDocumentsTable,
} from "@workspace/db";
import { evaluateFactAuthority, type AuthorityTier } from "./authority.ts";
import { cardProseTierFor, type CardProseTier } from "./publication.ts";
import { evaluateOperatorOwnership, readOperatorOwnershipEntries } from "./operator-ownership.ts";
import {
  evaluatePublisherTrust,
  readApprovedPublisherAliases,
  readApprovedPublisherEntries,
} from "./publisher-trust.ts";
import { corroborationCountsByClaim } from "./independence.ts";

/**
 * Sources owned by a run of this user are readable by that user only. The same
 * predicate is reused by every query that touches source-backed content so a
 * hidden source can never be read and filtered out later in TypeScript.
 */
function ownerRunLinkExists(userId: string): SQL {
  return sql`exists (
    select 1
    from ${researchRunOpportunitiesTable}
    inner join ${agentRunsTable} on ${agentRunsTable.id} = ${researchRunOpportunitiesTable.runId}
    where ${researchRunOpportunitiesTable.sourceId} = ${opportunitySourcesTable.id}
      and ${researchRunOpportunitiesTable.opportunityId} = ${opportunitySourcesTable.opportunityId}
      and ${agentRunsTable.userId} = ${userId}
  )`;
}

export function accessibleSourceCondition(userId: string): SQL {
  return or(eq(opportunitySourcesTable.visibility, "public"), ownerRunLinkExists(userId))!;
}

/** Visible attribution, but no content may be read out of a `link_only` source. */
export function contentSourceCondition(userId: string): SQL {
  return and(
    accessibleSourceCondition(userId),
    ne(opportunitySourcesTable.reusePolicy, "link_only"),
  )!;
}

const SOURCE_READ_COLUMNS = {
  id: opportunitySourcesTable.id,
  url: opportunitySourcesTable.url,
  title: opportunitySourcesTable.title,
  domain: opportunitySourcesTable.domain,
  sourceType: opportunitySourcesTable.sourceType,
  sourceRole: opportunitySourcesTable.sourceRole,
  retrievedAt: opportunitySourcesTable.retrievedAt,
  visibility: opportunitySourcesTable.visibility,
  reusePolicy: opportunitySourcesTable.reusePolicy,
};

export type AccessibleSource = {
  id: string;
  url: string;
  title: string | null;
  domain: string | null;
  sourceType: string;
  sourceRole: string;
  retrievedAt: Date;
  visibility: string;
  reusePolicy: string;
};

export async function loadAccessibleSources(
  opportunityId: string,
  userId: string,
  provenanceReady: boolean,
): Promise<AccessibleSource[]> {
  if (provenanceReady) {
    return db
      .select(SOURCE_READ_COLUMNS)
      .from(opportunitySourcesTable)
      .where(and(
        eq(opportunitySourcesTable.opportunityId, opportunityId),
        accessibleSourceCondition(userId),
      ));
  }
  // Without the 0003 columns there is no visibility vocabulary to enforce, so
  // the historical rule applies: official sources plus this user's own runs.
  const rows = await db
    .select({
      id: opportunitySourcesTable.id,
      url: opportunitySourcesTable.url,
      title: opportunitySourcesTable.title,
      domain: opportunitySourcesTable.domain,
      sourceType: opportunitySourcesTable.sourceType,
      sourceRole: opportunitySourcesTable.sourceRole,
      retrievedAt: opportunitySourcesTable.retrievedAt,
    })
    .from(opportunitySourcesTable)
    .where(and(
      eq(opportunitySourcesTable.opportunityId, opportunityId),
      or(eq(opportunitySourcesTable.sourceRole, "official"), ownerRunLinkExists(userId)),
    ));
  return rows.map((row) => ({ ...row, visibility: "run_private", reusePolicy: "quote_only" }));
}

export type CardContentAccess = { tier: CardProseTier; text: string | null };

/**
 * How much of a source's page text may sit on the card for a reader who reached
 * it through the shared catalog. Accessibility and reuse policy are resolved in
 * SQL, so content from a hidden source is never read into memory. Every card is
 * decided here, starting at attribution: page prose is an entitlement granted by
 * a published `excerpt` source or by the reader's own run, never a default that
 * a missing decision falls through to. A `quote_only` source contributes the one
 * verbatim quote stored for it.
 */
export async function loadCardContentAccess(
  opportunityIds: string[],
  userId: string,
): Promise<Map<string, CardContentAccess>> {
  const result = new Map<string, CardContentAccess>();
  if (!opportunityIds.length) return result;
  for (const opportunityId of opportunityIds) result.set(opportunityId, { tier: "attribution", text: null });

  const rows = await db
    .select({
      opportunityId: opportunitySourcesTable.opportunityId,
      id: opportunitySourcesTable.id,
      title: opportunitySourcesTable.title,
      reusePolicy: opportunitySourcesTable.reusePolicy,
      visibility: opportunitySourcesTable.visibility,
      ownerLinked: sql<boolean>`(${ownerRunLinkExists(userId)})`,
    })
    .from(opportunitySourcesTable)
    .where(and(
      inArray(opportunitySourcesTable.opportunityId, opportunityIds),
      eq(opportunitySourcesTable.isActive, true),
      accessibleSourceCondition(userId),
    ));

  const byOpportunity = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byOpportunity.get(row.opportunityId);
    if (list) list.push(row);
    else byOpportunity.set(row.opportunityId, [row]);
  }

  /**
   * Card prose is read from the published source that earned it, never from the
   * shared row. `opportunities.description` is written once, by whichever fetch
   * happened to create the row, so it can hold the page text of a source this
   * reader may not read; the per-source description evidence is the same excerpt
   * of that source's own page, and it is only fetched for sources already proven
   * readable above.
   */
  const proseSourceIds = [...new Set(
    [...byOpportunity.values()]
      .flat()
      .filter((row) => row.reusePolicy !== "link_only" && (
        row.ownerLinked || (row.visibility === "public" && cardProseTierFor(row.reusePolicy) !== "attribution")
      ))
      .map((row) => row.id),
  )];
  const proseRows = proseSourceIds.length
    ? await db
      .select({
        sourceId: evidenceRecordsTable.sourceId,
        value: evidenceRecordsTable.value,
        quote: evidenceRecordsTable.quote,
      })
      .from(evidenceRecordsTable)
      .where(and(
        inArray(evidenceRecordsTable.opportunityId, opportunityIds),
        eq(evidenceRecordsTable.field, "description"),
        inArray(evidenceRecordsTable.sourceId, proseSourceIds),
      ))
    : [];
  const proseBySource = new Map<string, { value: string; quote: string | null }>();
  for (const row of proseRows) {
    if (row.sourceId && row.value && !proseBySource.has(row.sourceId)) {
      proseBySource.set(row.sourceId, { value: row.value, quote: row.quote });
    }
  }

  for (const [opportunityId, sources] of byOpportunity) {
    const owned = sources.filter((source) => source.ownerLinked);
    if (owned.length) {
      const excerptSource = owned.find((source) => cardProseTierFor(source.reusePolicy) === "full");
      const excerpt = excerptSource ? proseBySource.get(excerptSource.id) : undefined;
      if (excerpt?.value) {
        result.set(opportunityId, { tier: "full", text: excerpt.value });
        continue;
      }
      const quoted = owned.find((source) => cardProseTierFor(source.reusePolicy) === "quote" && proseBySource.get(source.id)?.quote);
      if (quoted) {
        result.set(opportunityId, { tier: "quote", text: proseBySource.get(quoted.id)!.quote! });
        continue;
      }
      const title = owned.find((source) => source.title)?.title;
      result.set(opportunityId, { tier: "attribution", text: title ?? null });
      continue;
    }
    const readable = sources.filter((source) => source.visibility === "public");
    if (!readable.length) continue;
    const excerptSource = readable.find((source) => cardProseTierFor(source.reusePolicy) === "full");
    if (excerptSource) {
      result.set(opportunityId, { tier: "full", text: proseBySource.get(excerptSource.id)?.value ?? null });
      continue;
    }
    const quoted = readable.find((source) => cardProseTierFor(source.reusePolicy) === "quote" && proseBySource.get(source.id)?.quote);
    if (quoted) {
      result.set(opportunityId, { tier: "quote", text: proseBySource.get(quoted.id)!.quote! });
      continue;
    }
    const title = readable.find((source) => source.title)?.title;
    if (title) result.set(opportunityId, { tier: "attribution", text: title });
  }

  return result;
}

/**
 * The organizer a reader sees on a published card.
 *
 * Legacy rows store the serving host because that value is part of the
 * duplicate-identity key. Where an operator confirms that one exact page belongs
 * to a named organizer, those legacy host values are displayed as that organizer.
 * Structured adapters may instead store the page's explicit organizer, such as a
 * procurement notice's buyer; that value is never replaced by the host publisher.
 * Only a `public`, active source can supply the override, and nothing is written
 * back to the opportunity row.
 */
export async function loadOperatorOrganizerNames(
  opportunityIds: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const confirmations = readOperatorOwnershipEntries(env);
  if (!opportunityIds.length || !confirmations.length) return result;
  const hosts = readApprovedPublisherEntries(env);
  const aliases = readApprovedPublisherAliases(env);
  const rows = await db
    .select({
      opportunityId: opportunitySourcesTable.opportunityId,
      url: opportunitySourcesTable.url,
      domain: opportunitySourcesTable.domain,
      organizerName: opportunitiesTable.organizerName,
      publisherName: sourceDocumentsTable.publisherName,
    })
    .from(opportunitySourcesTable)
    .innerJoin(opportunitiesTable, eq(opportunitySourcesTable.opportunityId, opportunitiesTable.id))
    .leftJoin(sourceDocumentsTable, eq(opportunitySourcesTable.documentId, sourceDocumentsTable.id))
    .where(and(
      inArray(opportunitySourcesTable.opportunityId, opportunityIds),
      inArray(opportunitySourcesTable.url, confirmations.map((entry) => entry.canonicalUrl)),
      eq(opportunitySourcesTable.visibility, "public"),
      eq(opportunitySourcesTable.isActive, true),
    ))
    .orderBy(opportunitySourcesTable.url, opportunitySourcesTable.id);
  for (const row of rows) {
    if (result.has(row.opportunityId)) continue;
    const storedOrganizer = row.organizerName?.trim();
    if (storedOrganizer && storedOrganizer.toLowerCase() !== row.domain?.trim().toLowerCase()) continue;
    const trust = evaluatePublisherTrust({
      host: row.domain, declaredPublisher: row.publisherName, entries: hosts, aliases,
    });
    const decision = evaluateOperatorOwnership({
      host: row.domain,
      canonicalUrl: row.url,
      declaredPublisher: row.publisherName,
      trust,
      entries: confirmations,
    });
    if (decision.confirmed && decision.entry) result.set(row.opportunityId, decision.entry.canonicalOrganizer);
  }
  return result;
}

export type ProjectedEvidence = {
  id: string;
  field: string;
  value: string;
  /** Internal normalized claim value used to bind child rows; never serialized. */
  matchValue: string;
  sourceUrl: string;
  sourceTitle: string;
  sourceType: string;
  retrievedAt: Date;
  confidence: number;
  quote: string | null;
  evidenceStatus: string;
  /**
   * Fact-level authority. Computed and asserted by tests, but not serialized
   * until the additive API change is approved.
   */
  authority: AuthorityTier;
  corroborationCount: number;
  lastConfirmedAt: Date | null;
};

export type EvidenceProjection = {
  available: boolean;
  evidence: ProjectedEvidence[];
  /** Compatibility ids that referred to content the caller may not read. */
  droppedEvidenceIds: string[];
};

type ClaimJoin = {
  claim: {
    id: string;
    factKey: string;
    normalizedValue: string | null;
    valueText: string | null;
    originalValue: string | null;
    quote: string | null;
    confidence: string;
    claimStatus: string;
    supersededAt: Date | null;
    lastConfirmedAt: Date;
    valueHash: string | null;
  };
  source: {
    id: string;
    url: string;
    title: string | null;
    sourceType: string;
    authority: string | null;
    reusePolicy: string;
    independenceStatus: string;
    independenceGroup: string | null;
  };
  document: { id: string; retrievedAt: Date; cycleState?: string | null };
};

function cycleStateValue(state: string | null | undefined): boolean | "undated" | "unknown" {
  if (state === "current") return true;
  if (state === "undated") return "undated";
  return "unknown";
}

function claimEvidenceStatus(claim: ClaimJoin["claim"]): string {
  if (claim.supersededAt) return "superseded";
  if (claim.claimStatus === "ambiguous") return "ambiguous";
  return "source_supported";
}

/**
 * Projects current `fact_claims` into the public `evidence[]` shape while
 * keeping every compatibility evidence id the response had before. Accessibility
 * and reuse policy are resolved in SQL, so hidden and `link_only` content is
 * never read into memory, and rejected claims are never projected.
 */
export async function projectOpportunityEvidence(input: {
  opportunityId: string;
  userId: string;
  provenanceReady: boolean;
  hardeningReady: boolean;
  referencedEvidenceIds: Set<string>;
}): Promise<EvidenceProjection> {
  if (!input.provenanceReady) return { available: false, evidence: [], droppedEvidenceIds: [] };

  const contentSources = db
    .select({ id: opportunitySourcesTable.id })
    .from(opportunitySourcesTable)
    .where(and(
      eq(opportunitySourcesTable.opportunityId, input.opportunityId),
      contentSourceCondition(input.userId),
    ));
  const visibleUrls = db
    .select({ url: opportunitySourcesTable.url })
    .from(opportunitySourcesTable)
    .where(and(
      eq(opportunitySourcesTable.opportunityId, input.opportunityId),
      accessibleSourceCondition(input.userId),
    ));

  // The document text is never selected: only the observation timestamp and,
  // when 0004 is present, the stored cycle state.
  const claimFields = {
    claim: {
      id: factClaimsTable.id,
      factKey: factClaimsTable.factKey,
      normalizedValue: factClaimsTable.normalizedValue,
      valueText: factClaimsTable.valueText,
      originalValue: factClaimsTable.originalValue,
      quote: factClaimsTable.quote,
      confidence: factClaimsTable.confidence,
      claimStatus: factClaimsTable.claimStatus,
      supersededAt: factClaimsTable.supersededAt,
      lastConfirmedAt: factClaimsTable.lastConfirmedAt,
      valueHash: factClaimsTable.valueHash,
    },
    source: {
      id: opportunitySourcesTable.id,
      url: opportunitySourcesTable.url,
      title: opportunitySourcesTable.title,
      sourceType: opportunitySourcesTable.sourceType,
      authority: opportunitySourcesTable.authority,
      reusePolicy: opportunitySourcesTable.reusePolicy,
      independenceStatus: opportunitySourcesTable.independenceStatus,
      independenceGroup: opportunitySourcesTable.independenceGroup,
    },
  };
  const claimWhere = and(
    eq(factClaimsTable.opportunityId, input.opportunityId),
    ne(factClaimsTable.claimStatus, "rejected"),
    contentSourceCondition(input.userId),
  );
  const claimRows: ClaimJoin[] = input.hardeningReady
    ? await db
      .select({
        ...claimFields,
        document: {
          id: sourceDocumentsTable.id,
          retrievedAt: sourceDocumentsTable.retrievedAt,
          cycleState: sourceDocumentsTable.cycleState,
        },
      })
      .from(factClaimsTable)
      .innerJoin(opportunitySourcesTable, eq(opportunitySourcesTable.id, factClaimsTable.sourceId))
      .innerJoin(sourceDocumentsTable, eq(sourceDocumentsTable.id, factClaimsTable.documentId))
      .where(claimWhere)
    : await db
      .select({
        ...claimFields,
        document: {
          id: sourceDocumentsTable.id,
          retrievedAt: sourceDocumentsTable.retrievedAt,
        },
      })
      .from(factClaimsTable)
      .innerJoin(opportunitySourcesTable, eq(opportunitySourcesTable.id, factClaimsTable.sourceId))
      .innerJoin(sourceDocumentsTable, eq(sourceDocumentsTable.id, factClaimsTable.documentId))
      .where(claimWhere);

  const corroborating = await db
    .select({
      id: factClaimsTable.id,
      factKey: factClaimsTable.factKey,
      valueHash: factClaimsTable.valueHash,
      independenceStatus: opportunitySourcesTable.independenceStatus,
      independenceGroup: opportunitySourcesTable.independenceGroup,
    })
    .from(factClaimsTable)
    .innerJoin(opportunitySourcesTable, eq(opportunitySourcesTable.id, factClaimsTable.sourceId))
    .where(and(
      eq(factClaimsTable.opportunityId, input.opportunityId),
      isNull(factClaimsTable.supersededAt),
      inArray(factClaimsTable.claimStatus, ["stated", "derived"]),
      isNotNull(factClaimsTable.normalizedValue),
      contentSourceCondition(input.userId),
    ));
  const corroboration = corroborationCountsByClaim(
    corroborating.map((row) => ({ ...row, valueHash: row.valueHash ?? "" })),
  );

  const evidenceRows = await db
    .select()
    .from(evidenceRecordsTable)
    .where(and(
      eq(evidenceRecordsTable.opportunityId, input.opportunityId),
      or(
        inArray(evidenceRecordsTable.sourceId, contentSources),
        and(
          isNull(evidenceRecordsTable.sourceId),
          inArray(evidenceRecordsTable.sourceUrl, visibleUrls),
          sql`not exists (
            select 1
            from ${opportunitySourcesTable}
            where ${opportunitySourcesTable.opportunityId} = ${evidenceRecordsTable.opportunityId}
              and ${opportunitySourcesTable.url} = ${evidenceRecordsTable.sourceUrl}
              and ${opportunitySourcesTable.reusePolicy} = 'link_only'
              and ${accessibleSourceCondition(input.userId)}
          )`,
        ),
      ),
    ));

  const evidenceSourceIds = [...new Set(evidenceRows.map((row) => row.sourceId).filter((id): id is string => Boolean(id)))];
  const evidencePolicies = evidenceSourceIds.length
    ? await db.select({ id: opportunitySourcesTable.id, reusePolicy: opportunitySourcesTable.reusePolicy })
      .from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.id, evidenceSourceIds))
    : [];
  const policyBySourceId = new Map(evidencePolicies.map((row) => [row.id, row.reusePolicy]));
  const legacyUrls = [...new Set(evidenceRows.filter((row) => !row.sourceId).map((row) => row.sourceUrl))];
  const urlPolicies = legacyUrls.length
    ? await db.select({ url: opportunitySourcesTable.url, reusePolicy: opportunitySourcesTable.reusePolicy })
      .from(opportunitySourcesTable)
      .where(and(
        eq(opportunitySourcesTable.opportunityId, input.opportunityId),
        inArray(opportunitySourcesTable.url, legacyUrls),
        accessibleSourceCondition(input.userId),
      ))
    : [];
  const policyByUrl = new Map<string, string>();
  for (const row of urlPolicies) {
    if (policyByUrl.get(row.url) !== "excerpt") policyByUrl.set(row.url, row.reusePolicy);
  }

  const linkedByClaim = new Map<string, typeof evidenceRows>();
  const legacyRows: typeof evidenceRows = [];
  for (const row of evidenceRows) {
    if (!row.factClaimId) {
      legacyRows.push(row);
      continue;
    }
    const list = linkedByClaim.get(row.factClaimId) ?? [];
    list.push(row);
    linkedByClaim.set(row.factClaimId, list);
  }

  const projected = new Map<string, ProjectedEvidence>();
  const droppedEvidenceIds: string[] = [];
  const projectedClaimIds = new Set<string>();

  for (const row of claimRows) {
    if (row.source.reusePolicy === "quote_only" && !row.claim.quote?.trim()) continue;
    projectedClaimIds.add(row.claim.id);
    const linked = (linkedByClaim.get(row.claim.id) ?? []).slice().sort((a, b) => (a.id < b.id ? -1 : 1));
    const referenced = linked.filter((item) => input.referencedEvidenceIds.has(item.id));
    if (row.claim.supersededAt && referenced.length === 0) continue;

    const authority = evaluateFactAuthority({
      authority: (row.source.authority ?? "unknown") as AuthorityTier,
      factKey: row.claim.factKey,
      factExplicitlySupported: row.claim.claimStatus === "stated",
      currentCycle: cycleStateValue(row.document.cycleState ?? null),
    }).authority;
    const base = {
      field: row.claim.factKey,
      value: row.source.reusePolicy === "quote_only"
        ? row.claim.quote ?? ""
        : row.claim.valueText ?? row.claim.originalValue ?? "",
      matchValue: row.claim.normalizedValue ?? row.claim.valueText ?? row.claim.originalValue ?? "",
      sourceUrl: row.source.url,
      sourceTitle: row.source.title ?? "",
      sourceType: row.source.sourceType,
      retrievedAt: row.document.retrievedAt,
      confidence: Number(row.claim.confidence),
      quote: row.claim.quote,
      evidenceStatus: claimEvidenceStatus(row.claim),
      authority,
      corroborationCount: corroboration.get(row.claim.id) ?? 0,
      lastConfirmedAt: row.claim.lastConfirmedAt,
    };
    const primaryId = referenced[0]?.id ?? linked[0]?.id ?? `claim:${row.claim.id}`;
    if (!projected.has(primaryId)) projected.set(primaryId, { id: primaryId, ...base });
    // Requirements still point at their original ids, so each extra referenced
    // id becomes an alias carrying the same claim content.
    for (const alias of referenced.slice(1)) {
      if (!projected.has(alias.id)) projected.set(alias.id, { id: alias.id, ...base });
    }
  }

  for (const row of legacyRows) {
    if (projected.has(row.id)) continue;
    const policy = row.sourceId
      ? policyBySourceId.get(row.sourceId) ?? "quote_only"
      : policyByUrl.get(row.sourceUrl) ?? "quote_only";
    if (policy === "quote_only" && !row.quote?.trim()) {
      droppedEvidenceIds.push(row.id);
      continue;
    }
    projected.set(row.id, {
      id: row.id,
      field: row.field,
      value: policy === "quote_only" ? row.quote! : row.value,
      matchValue: row.value,
      sourceUrl: row.sourceUrl,
      sourceTitle: row.sourceTitle,
      sourceType: row.sourceType,
      retrievedAt: row.retrievedAt,
      confidence: Number(row.confidence),
      quote: row.quote,
      evidenceStatus: row.evidenceStatus,
      authority: "unknown",
      corroborationCount: 0,
      lastConfirmedAt: null,
    });
  }

  for (const row of evidenceRows) {
    if (!row.factClaimId) continue;
    if (projectedClaimIds.has(row.factClaimId) && projected.has(row.id)) continue;
    droppedEvidenceIds.push(row.id);
  }

  const evidence = [...projected.values()].sort((a, b) => {
    const observed = b.retrievedAt.getTime() - a.retrievedAt.getTime();
    if (observed !== 0) return observed;
    if (a.field !== b.field) return a.field < b.field ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });

  return { available: true, evidence, droppedEvidenceIds: droppedEvidenceIds.sort() };
}

export function toEvidenceDto(item: ProjectedEvidence) {
  return {
    id: item.id,
    field: item.field,
    value: item.value,
    sourceUrl: item.sourceUrl,
    sourceTitle: item.sourceTitle,
    sourceType: item.sourceType,
    retrievedAt: item.retrievedAt.toISOString(),
    confidence: item.confidence,
    quote: item.quote,
    evidenceStatus: item.evidenceStatus,
  };
}
