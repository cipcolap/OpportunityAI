import { randomUUID, createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  evidenceRecordsTable,
  opportunitiesTable,
  opportunityEligibilityTable,
  opportunitySourcesTable,
  researchRunOpportunitiesTable,
} from "@workspace/db";
import { duplicateLevel, evaluateDuplicate, normalizeIdentity, type DuplicateLevel } from "../dedupe.ts";
import { canonicalizeSourceUrl, selectEvidenceExcerpt } from "../research-source.ts";
import type { NormalizedCandidate } from "../sources/candidate.ts";
import type { SourcePageView } from "../sources/types.ts";
import { assertRunWritable, type JobLease } from "./guards.ts";
import {
  detectCurrentCycle,
  detectPageKind,
  evaluateAuthority,
  isOfficialAuthority,
  type AuthorityPageKind,
  type OwnershipSignals,
} from "../provenance/authority.ts";
import {
  deriveOfficialRoleClaims,
  deriveOwnershipSignals,
  evaluateSourcePublication,
  PUBLICATION_POLICY_VERSION,
  type PublicationRuleId,
} from "../provenance/publication.ts";
import { resolvePublisherTrust } from "../provenance/publisher-trust.ts";
import { operatorOwnershipAudit, resolveOperatorOwnership } from "../provenance/operator-ownership.ts";
import {
  PUBLICATION_POLICY_INITIATOR,
  publicationAuditDetails,
  publicationEventInput,
} from "../provenance/revocation-audit.ts";
import { loadPublicationLock, publicationRevocationVocabularyReady } from "../provenance/revocation.ts";
import { isStaleDocumentVersion } from "../provenance/versions.ts";
import { projectOpportunityFactsLocked, type FactProjection } from "../provenance/fact-projection.ts";
import {
  CLAIM_EXTRACTOR_VERSION,
  extractDeterministicClaims,
  validateClaimCandidate,
  type ClaimValidation,
} from "../provenance/claims.ts";
import { tokenize } from "../provenance/fingerprint.ts";
import {
  confirmClaimsForDocument,
  confirmDocumentRevalidation,
  DOCUMENT_EXCERPT_LIMIT,
  loadDocumentById,
  loadDocumentVersion,
  persistClaimsForDocument,
  provenanceSchemaReady,
  recomputeClusterIndependence,
  recordDocument,
  recordIdentityDecision,
  recordSourceEvent,
  updateSourceProvenance,
  type DocumentRow,
  type RecordedDocument,
  type SourceProvenancePatch,
} from "../provenance/repository.ts";
import { logger } from "../logger.ts";
import { notifyDeadlineChanged, notifyReopened } from "../notifications.ts";

export type PersistedSourceBundle = {
  opportunity: typeof opportunitiesTable.$inferSelect;
  source: typeof opportunitySourcesTable.$inferSelect;
  evidence: typeof evidenceRecordsTable.$inferSelect;
  link: typeof researchRunOpportunitiesTable.$inferSelect | null;
  duplicateLevel: DuplicateLevel;
  document: DocumentRow | null;
  opportunityNotifications: {
    deadlineChanged: boolean;
    reopened: boolean;
    occurredAt: Date;
    version: string;
  } | null;
  provenance: {
    enabled: boolean;
    documentId: string | null;
    authority: string | null;
    authorityRule: string | null;
    independenceStatus: string | null;
    independenceGroup: string | null;
    claimsAccepted: number;
    claimsAmbiguous: number;
    claimsRejected: number;
    claimsSuperseded: number;
    /** The central publication decision that produced `source.visibility`. */
    publication: {
      visibility: string;
      ruleId: PublicationRuleId;
      reason: string;
      granted: boolean;
      policyVersion: string;
      /** Which publisher-trust rule decided, and how it rated the serving host. */
      publisherTrustRule: string;
      publisherTrustState: string;
      /** Which ownership-confirmation rule was consulted, and whether it confirmed this page. */
      operatorOwnershipRule: string;
      operatorOwnershipConfirmed: boolean;
      /** True while an operator's revocation is still in force for this source. */
      revocationInForce: boolean;
    } | null;
    /**
     * What this ingestion left on the shared opportunity row, or `null` when the
     * provenance tables are absent and there are therefore no claims to project.
     */
    projection: FactProjection | null;
  };
};

export type SourcePageProvenanceInput = {
  pageKind?: AuthorityPageKind | null;
  publisherName?: string | null;
  publishedAt?: Date | null;
  declaredOriginUrl?: string | null;
  ownership?: OwnershipSignals;
  relevance?: { established: boolean; reason?: string };
  currentCycle?: boolean | "undated" | "unknown";
  isPrimaryProgramPage?: boolean;
  isOrganizerControlledSecondary?: boolean;
  institutionalPublisher?: { ownsFundsOrAdministers: boolean; administersProgram: boolean } | null;
  affiliatedPartner?: { explicitAdministratorRole: boolean } | null;
  structuredDatabase?: { hasStructuredData: boolean; hasEditorialProcess: boolean } | null;
  newsArticle?: { namedByline: boolean; publicationDate: boolean; editorialOrganization: boolean } | null;
  syndicatedCopy?: boolean;
  structuredData?: unknown;
  /**
   * Source Registry terms status for the adapter that produced this page. It is
   * a required precondition for publication and is never inferred here.
   */
  termsStatus?: string | null;
  /**
   * `run_private` is an explicit request to keep the source run-scoped and is
   * always honoured. `public` is not an input to the decision: the central
   * publication policy alone grants it, so a caller cannot publish a source.
   */
  visibility?: "public" | "run_private";
  reusePolicy?: "link_only" | "quote_only" | "excerpt";
  sourceRole?: "discovery" | "official" | "supporting" | "secondary" | "corroborating";
  roleReason?: string | null;
  httpStatus?: number | null;
  contentType?: string | null;
  extractClaims?: boolean;
  /** Provider output that has already passed the shared claim validator. */
  modelClaimResults?: ClaimValidation[];
};

export type PersistSourcePageInput = {
  runId: string | null;
  candidate: NormalizedCandidate;
  page: SourcePageView;
  classification: string;
  retrievalMethod?: string;
  lease?: JobLease;
  candidateId?: string | null;
  discoveryId?: string | null;
  sourceKey?: string | null;
  provenance?: SourcePageProvenanceInput;
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type LinkedExistingOpportunity = {
  opportunity: typeof opportunitiesTable.$inferSelect;
  source: typeof opportunitySourcesTable.$inferSelect;
  link: typeof researchRunOpportunitiesTable.$inferSelect;
};

export async function linkExistingOpportunityInTransaction(
  tx: Transaction,
  input: {
    runId: string;
    candidate: NormalizedCandidate;
    opportunityId: string;
    sourceId: string;
    lease: JobLease;
    candidateId?: string | null;
    discoveryId?: string | null;
  },
): Promise<LinkedExistingOpportunity | null> {
  await assertRunWritable(tx, input.runId, input.lease);
  const [opportunity] = await tx.select().from(opportunitiesTable)
    .where(eq(opportunitiesTable.id, input.opportunityId))
    .limit(1)
    .for("update");
  if (!opportunity || opportunity.availabilityStatus === "NOT_AN_OPPORTUNITY") return null;

  const [source] = await tx.select().from(opportunitySourcesTable)
    .where(and(
      eq(opportunitySourcesTable.id, input.sourceId),
      eq(opportunitySourcesTable.opportunityId, opportunity.id),
      eq(opportunitySourcesTable.visibility, "public"),
      eq(opportunitySourcesTable.isActive, true),
    ))
    .limit(1)
    .for("update");
  if (!source) return null;

  const [inserted] = await tx.insert(researchRunOpportunitiesTable).values({
    id: randomUUID(),
    runId: input.runId,
    opportunityId: opportunity.id,
    sourceId: source.id,
    candidateId: input.candidateId ?? null,
    discoveryId: input.discoveryId ?? null,
    documentId: source.documentId,
    sourceKey: input.candidate.sourceKey,
    discoveryUrl: input.candidate.url,
    retrievalMethod: "internal_catalog",
  }).onConflictDoNothing({
    target: [
      researchRunOpportunitiesTable.runId,
      researchRunOpportunitiesTable.opportunityId,
      researchRunOpportunitiesTable.sourceId,
    ],
  }).returning();
  const link = inserted ?? (await tx.select().from(researchRunOpportunitiesTable)
    .where(and(
      eq(researchRunOpportunitiesTable.runId, input.runId),
      eq(researchRunOpportunitiesTable.opportunityId, opportunity.id),
      eq(researchRunOpportunitiesTable.sourceId, source.id),
    ))
    .limit(1))[0];
  if (!link) throw new Error("An internal catalog opportunity could not be linked.");
  return { opportunity, source, link };
}

export async function linkExistingOpportunity(
  input: Parameters<typeof linkExistingOpportunityInTransaction>[1],
): Promise<LinkedExistingOpportunity | null> {
  return db.transaction((tx) => linkExistingOpportunityInTransaction(tx, input));
}

export function slugFor(title: string, organizer: string, discriminator?: string): string {
  const identity = `${normalizeIdentity(title)}|${normalizeIdentity(organizer)}${discriminator ? `|${discriminator}` : ""}`;
  const readable = `${normalizeIdentity(title)} ${normalizeIdentity(organizer)}`
    .replace(/\s+/g, "-")
    .slice(0, 64)
    .replace(/-+$/g, "") || "source";
  return `${readable}-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
}

function severity(level: DuplicateLevel): number {
  switch (level) {
    case "exact_duplicate":
      return 3;
    case "probable_duplicate":
      return 2;
    case "possible_duplicate":
      return 1;
    default:
      return 0;
  }
}

function significantTokens(value: string): Set<string> {
  return new Set(tokenize(value).filter((token) => token.length > 2));
}

/**
 * Relevance is a precondition for authority. URL equality alone is not enough:
 * a redirect can land on a generic homepage or an unrelated program page.
 */
function pageIsRelevant(candidateTitle: string, pageTitle: string): boolean {
  const candidate = significantTokens(candidateTitle);
  const page = significantTokens(pageTitle);
  if (!candidate.size || !page.size) return false;
  let shared = 0;
  for (const token of candidate) {
    if (page.has(token)) shared += 1;
  }
  return shared >= 2 || (shared >= 1 && (candidate.size === 1 || page.size === 1));
}

function identityDecisionFor(level: DuplicateLevel): string {
  switch (level) {
    case "exact_duplicate":
      return "linked_exact_identity";
    case "probable_duplicate":
      return "probable_pending";
    case "possible_duplicate":
      return "possible_pending";
    default:
      return "created_new";
  }
}

/**
 * Persists one retrieved page inside a single transaction. Repeated execution
 * is idempotent: the source URL, evidence row, and run link are all unique.
 * When the 0003 provenance tables are present, this also records the immutable
 * document version, discoveries, claims, authority, independence, and events.
 */
export async function persistSourcePageInTransaction(
  tx: Transaction,
  input: PersistSourcePageInput,
): Promise<PersistedSourceBundle> {
  const { runId, candidate, page, classification } = input;
  const sourceUrl = canonicalizeSourceUrl(page.finalUrl);
  const retrievalMethod = input.retrievalMethod ?? "web_search";
  const title = page.title || candidate.title;
  const description = page.textContent.slice(0, 1_200).trim();
  const retrievedAt = page.retrievedAt;
  const organizerName = page.organizerName ?? page.domain;
  const identity = { title, organizerName, officialUrl: page.finalUrl };

  if (runId) await assertRunWritable(tx, runId, input.lease);

  const provenanceReady = await provenanceSchemaReady(tx);
  if (page.notModified && !provenanceReady) {
    throw new Error("A not-modified response requires a durable source document.");
  }
  let recorded: RecordedDocument | null = null;
  let document: DocumentRow | null = null;
  const pageKind = input.provenance?.pageKind ?? detectPageKind({
    classification,
    url: page.finalUrl,
    title,
    text: page.textContent,
  });
  const publishedAt = input.provenance?.publishedAt ?? page.publishedAt ?? null;
  const publisherName = input.provenance?.publisherName ?? page.publisherName ?? null;
  const cycle = input.provenance?.currentCycle
    ?? detectCurrentCycle(`${page.title} ${page.textContent.slice(0, 8_000)}`, retrievedAt).state;
  const cycleState: "current" | "undated" | "unknown" = cycle === true
    ? "current"
    : cycle === "undated"
      ? "undated"
      : "unknown";
  if (provenanceReady && !page.notModified) {
    recorded = await recordDocument(tx, {
      canonicalUrl: sourceUrl,
      title,
      domain: page.domain,
      retrievedAt,
      textContent: page.textContent,
      pageKind,
      publishedAt,
      httpStatus: input.provenance?.httpStatus ?? page.httpStatus ?? null,
      contentType: input.provenance?.contentType ?? page.contentType ?? null,
      ...(page.etag !== undefined ? { etag: page.etag } : {}),
      ...(page.lastModified !== undefined ? { lastModified: page.lastModified } : {}),
      extractionVersion: CLAIM_EXTRACTOR_VERSION,
      declaredOriginUrl: input.provenance?.declaredOriginUrl ?? page.declaredOriginUrl ?? null,
      publisherName,
      cycleState,
    });
    document = recorded.document;
  }

  const opportunityValues = {
    id: randomUUID(),
    title,
    slug: slugFor(title, organizerName),
    type: candidate.type,
    description,
    organizerName,
    organizerWebsite: null,
    officialUrl: page.finalUrl,
    applicationUrl: null,
    countries: [],
    fields: [],
    languages: [],
    ageMin: null,
    ageMax: null,
    deadline: null,
    deadlineType: "unknown",
    costAmount: null,
    costCurrency: null,
    isFree: null,
    eligibilityStatus: "unknown",
    availabilityStatus: "unverified",
    lastVerifiedAt: null,
  };
  const sourceValues = {
    id: randomUUID(),
    url: sourceUrl,
    title,
    domain: page.domain,
    sourceType: classification,
    sourceRole: "discovery",
    retrievedAt,
  };
  const evidenceValues = {
    id: randomUUID(),
    field: "description",
    value: description,
    sourceUrl,
    sourceTitle: title,
    sourceType: classification,
    retrievedAt,
    confidence: "0.700",
    quote: selectEvidenceExcerpt(page.textContent),
    evidenceStatus: "source_supported",
    documentId: document?.id ?? null,
  };

  let level: DuplicateLevel = "distinct";
  let opportunity: typeof opportunitiesTable.$inferSelect | undefined;
  let previousOpportunity: typeof opportunitiesTable.$inferSelect | null = null;
  let source: typeof opportunitySourcesTable.$inferSelect | undefined;
  let sourceCreated = false;

  const candidateSources = await tx
    .select()
    .from(opportunitySourcesTable)
    .where(eq(opportunitySourcesTable.url, sourceUrl))
    .limit(5);
  for (const candidateSource of candidateSources) {
    const [existingOpportunity] = await tx
      .select()
      .from(opportunitiesTable)
      .where(eq(opportunitiesTable.id, candidateSource.opportunityId))
      .limit(1);
    if (!existingOpportunity) continue;
    const evaluation = evaluateDuplicate(identity, existingOpportunity);
    const matchedLevel = duplicateLevel(identity, existingOpportunity);
    if (evaluation.decision === "same") {
      opportunity = existingOpportunity;
      previousOpportunity = existingOpportunity;
      source = candidateSource;
      level = "exact_duplicate";
      break;
    }
    if (severity(matchedLevel) > severity(level)) level = matchedLevel;
  }

  if (!opportunity) {
    const sameOrganizer = await tx
      .select()
      .from(opportunitiesTable)
      .where(eq(opportunitiesTable.organizerName, page.domain))
      .limit(100);
    for (const existingOpportunity of sameOrganizer) {
      const evaluation = evaluateDuplicate(identity, existingOpportunity);
      const matchedLevel = duplicateLevel(identity, existingOpportunity);
      if (evaluation.decision === "same") {
        opportunity = existingOpportunity;
        previousOpportunity = existingOpportunity;
        level = "exact_duplicate";
        break;
      }
      if (severity(matchedLevel) > severity(level)) level = matchedLevel;
    }
  }

  if (!opportunity) {
    const insertSlug = level === "probable_duplicate" || level === "possible_duplicate"
      ? slugFor(title, page.domain, sourceUrl)
      : opportunityValues.slug;
    const [newOpportunity] = await tx
      .insert(opportunitiesTable)
      .values({ ...opportunityValues, slug: insertSlug })
      .onConflictDoNothing({ target: opportunitiesTable.slug })
      .returning();
    opportunity = newOpportunity;
    if (!opportunity) {
      const [conflicting] = await tx
        .select()
        .from(opportunitiesTable)
        .where(eq(opportunitiesTable.slug, insertSlug))
        .limit(1);
      if (conflicting && evaluateDuplicate(identity, conflicting).decision === "same") {
        opportunity = conflicting;
        previousOpportunity = conflicting;
        level = "exact_duplicate";
      }
    }
  }
  if (!opportunity) throw new Error("Retrieved page could not be associated with an opportunity record.");

  if (source && source.opportunityId !== opportunity.id) source = undefined;
  if (!source) {
    [source] = await tx
      .select()
      .from(opportunitySourcesTable)
      .where(and(
        eq(opportunitySourcesTable.opportunityId, opportunity.id),
        eq(opportunitySourcesTable.url, sourceUrl),
      ))
      .limit(1);
  }
  if (!source) {
    const [newSource] = await tx
      .insert(opportunitySourcesTable)
      .values({ ...sourceValues, opportunityId: opportunity.id })
      .onConflictDoNothing({
        target: [opportunitySourcesTable.opportunityId, opportunitySourcesTable.url],
      })
      .returning();
    source = newSource ?? (await tx
      .select()
      .from(opportunitySourcesTable)
      .where(and(
        eq(opportunitySourcesTable.opportunityId, opportunity.id),
        eq(opportunitySourcesTable.url, sourceUrl),
      ))
      .limit(1))[0];
    sourceCreated = Boolean(newSource);
  }
  if (!source) throw new Error("Retrieved source metadata could not be saved.");

  let evidence = (await tx
    .select()
    .from(evidenceRecordsTable)
    .where(and(
      eq(evidenceRecordsTable.opportunityId, opportunity.id),
      eq(evidenceRecordsTable.sourceUrl, sourceUrl),
      eq(evidenceRecordsTable.field, "description"),
    ))
    .limit(1))[0];
  if (!evidence) {
    const [newEvidence] = await tx
      .insert(evidenceRecordsTable)
      .values({ ...evidenceValues, opportunityId: opportunity.id, sourceId: source.id })
      .returning();
    evidence = newEvidence;
  } else if (!evidence.sourceId || (document && !evidence.documentId)) {
    await tx
      .update(evidenceRecordsTable)
      .set({
        sourceId: evidence.sourceId ?? source.id,
        documentId: evidence.documentId ?? document?.id ?? null,
      })
      .where(eq(evidenceRecordsTable.id, evidence.id));
    evidence = {
      ...evidence,
      sourceId: evidence.sourceId ?? source.id,
      documentId: evidence.documentId ?? document?.id ?? null,
    };
  }
  if (!evidence) throw new Error("Retrieved page evidence could not be saved.");

  const existingEligibility = await tx
    .select({ id: opportunityEligibilityTable.id })
    .from(opportunityEligibilityTable)
    .where(and(
      eq(opportunityEligibilityTable.opportunityId, opportunity.id),
      eq(opportunityEligibilityTable.criterion, "eligibility"),
    ))
    .limit(1);
  if (!existingEligibility.length) {
    await tx.insert(opportunityEligibilityTable).values({
      id: randomUUID(),
      opportunityId: opportunity.id,
      criterion: "eligibility",
      status: "unknown",
      explanation: "Eligibility was not extracted or independently verified during this source-ingestion run.",
      evidenceIds: [],
    });
  }

  let link: typeof researchRunOpportunitiesTable.$inferSelect | null = null;
  let newLink: typeof researchRunOpportunitiesTable.$inferSelect | undefined;
  if (runId) {
    [newLink] = await tx
      .insert(researchRunOpportunitiesTable)
      .values({
        id: randomUUID(),
        runId,
        opportunityId: opportunity.id,
        sourceId: source.id,
        candidateId: input.candidateId ?? null,
        discoveryId: input.discoveryId ?? null,
        documentId: document?.id ?? null,
        sourceKey: input.sourceKey ?? candidate.sourceKey,
        discoveryUrl: sourceUrl,
        retrievalMethod,
        discoveredAt: retrievedAt,
      })
      .onConflictDoNothing()
      .returning();
    link = newLink ?? (await tx
      .select()
      .from(researchRunOpportunitiesTable)
      .where(and(
        eq(researchRunOpportunitiesTable.runId, runId),
        eq(researchRunOpportunitiesTable.opportunityId, opportunity.id),
        eq(researchRunOpportunitiesTable.sourceId, source.id),
      ))
      .limit(1))[0];
    if (!link) throw new Error("Retrieved source could not be linked to this research run.");
  }

  if (page.notModified) {
    const currentDocument = source.documentId
      ? await loadDocumentById(tx, source.documentId)
      : null;
    if (
      !currentDocument
      || currentDocument.canonicalUrl !== sourceUrl
      || canonicalizeSourceUrl(page.finalUrl) !== sourceUrl
      || (currentDocument.textExcerpt?.trim().length ?? 0) < 40
      || (!page.etag && !page.lastModified)
    ) {
      throw new Error("The not-modified response does not match the source's current document.");
    }
    document = currentDocument;
    const confirmed = await confirmDocumentRevalidation(tx, {
      documentId: document.id,
      retrievedAt: page.retrievedAt,
      httpStatus: page.httpStatus ?? 304,
      validators: { etag: page.etag, lastModified: page.lastModified },
    });
    if (!confirmed) throw new Error("The source document could not be revalidated.");
    document = {
      ...document,
      httpStatus: page.httpStatus ?? 304,
      etag: page.etag ?? document.etag,
      lastModified: page.lastModified ?? document.lastModified,
    };
    const confirmedClaims = await confirmClaimsForDocument(tx, {
      opportunityId: opportunity.id,
      sourceId: source.id,
      documentId: document.id,
      confirmedAt: page.retrievedAt,
    });
    const updated = await updateSourceProvenance(tx, source.id, {
      lastSeenAt: source.lastSeenAt && source.lastSeenAt > page.retrievedAt
        ? source.lastSeenAt
        : page.retrievedAt,
      lastConfirmedAt: source.lastConfirmedAt && source.lastConfirmedAt > page.retrievedAt
        ? source.lastConfirmedAt
        : page.retrievedAt,
      retrievedAt: source.retrievedAt > page.retrievedAt ? source.retrievedAt : page.retrievedAt,
      isActive: true,
      unavailableAt: null,
      unavailableReason: null,
    });
    source = updated.source;
    await recordSourceEvent(tx, {
      sourceId: source.id,
      documentId: document.id,
      eventType: "revalidated",
      details: {
        httpStatus: page.httpStatus ?? 304,
        contentHash: document.contentHash,
        claimsConfirmed: confirmedClaims,
        etag: document.etag ?? null,
        lastModified: document.lastModified ?? null,
      },
      occurredAt: page.retrievedAt,
    });
    const projection = await projectOpportunityFactsLocked(tx, opportunity.id);
    if (projection.applied) {
      const [refreshed] = await tx.select().from(opportunitiesTable)
        .where(eq(opportunitiesTable.id, opportunity.id)).limit(1);
      if (refreshed) opportunity = refreshed;
    }
    return {
      opportunity,
      source,
      evidence,
      link,
      duplicateLevel: level,
      document,
      opportunityNotifications: null,
      provenance: {
        enabled: true,
        documentId: document.id,
        authority: source.authority,
        authorityRule: source.authorityReason,
        independenceStatus: source.independenceStatus,
        independenceGroup: source.independenceGroup,
        claimsAccepted: 0,
        claimsAmbiguous: 0,
        claimsRejected: 0,
        claimsSuperseded: 0,
        publication: null,
        projection,
      },
    };
  }

  if (provenanceReady && document && recorded) {
    if (runId && !newLink && link && (input.candidateId || input.discoveryId || document.id)) {
      const [updatedLink] = await tx
        .update(researchRunOpportunitiesTable)
        .set({
          candidateId: input.candidateId ?? link.candidateId,
          discoveryId: input.discoveryId ?? link.discoveryId,
          documentId: document.id,
          sourceKey: input.sourceKey ?? candidate.sourceKey ?? link.sourceKey,
          updatedAt: new Date(),
        })
        .where(eq(researchRunOpportunitiesTable.id, link.id))
        .returning();
      if (updatedLink) link = updatedLink;
    }

    const currentDocumentId = source.documentId ?? null;
    const currentVersion = currentDocumentId && currentDocumentId !== document.id
      ? await loadDocumentVersion(tx, currentDocumentId)
      : null;
    const documentIsStale = currentVersion !== null
      && isStaleDocumentVersion(
        { id: document.id, publishedAt: document.publishedAt ?? null, retrievedAt: document.retrievedAt },
        currentVersion,
      );
    // A stale edition is stored for audit, but the source keeps pointing at the
    // version it already confirmed.
    const activeDocumentId = documentIsStale && currentVersion ? currentVersion.id : document.id;
    const isExactRefetchOfCurrent = currentDocumentId === document.id;

    // Ownership needs both halves: an operator record for the serving host and a
    // page that binds its declared publisher to that host. The second half alone
    // is forgeable by any page, so metadata, JSON-LD, canonical links and a
    // copyright footer never become ownership on their own.
    const pageSignals = page.publication ?? null;
    const declaredPublisher = pageSignals?.declaredPublisher ?? publisherName;
    const publisherTrust = resolvePublisherTrust({
      host: page.domain,
      declaredPublisher,
    });
    // A page that cannot bind its own identity may still be one an operator has
    // confirmed, for this exact host, canonical URL and declared publisher. The
    // URL is the one the fetch ended at, so a redirect off the approved page
    // leaves the confirmation behind.
    const operatorOwnership = resolveOperatorOwnership({
      host: page.domain,
      canonicalUrl: sourceUrl,
      declaredPublisher,
      trust: publisherTrust,
    });
    const ownership: OwnershipSignals = input.provenance?.ownership
      ?? (pageSignals ? deriveOwnershipSignals(pageSignals, publisherTrust, operatorOwnership) : {});
    const derivedRole = pageSignals
      ? deriveOfficialRoleClaims(pageSignals, pageKind, publisherTrust, operatorOwnership)
      : { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false };
    const isPrimaryProgramPage = input.provenance?.isPrimaryProgramPage ?? derivedRole.isPrimaryProgramPage;
    const isOrganizerControlledSecondary = input.provenance?.isOrganizerControlledSecondary
      ?? derivedRole.isOrganizerControlledSecondary;
    const relevance = input.provenance?.relevance ?? {
      established: pageIsRelevant(candidate.title, title),
      reason: "Title overlap between the discovery candidate and the fetched page.",
    };
    const authorityEvaluation = evaluateAuthority({
      pageKind,
      ownership,
      relevance,
      currentCycle: cycle,
      publishedAt: document.publishedAt ?? publishedAt,
      retrievedAt,
      isPrimaryProgramPage,
      isOrganizerControlledSecondary,
      institutionalPublisher: input.provenance?.institutionalPublisher ?? null,
      affiliatedPartner: input.provenance?.affiliatedPartner ?? null,
      structuredDatabase: input.provenance?.structuredDatabase ?? null,
      newsArticle: input.provenance?.newsArticle ?? null,
      syndicatedCopy: input.provenance?.syndicatedCopy
        ?? Boolean(recorded.declaredOriginDocumentId),
    });

    const resolvedReusePolicy = input.provenance?.reusePolicy ?? source.reusePolicy;
    // An operator revocation outranks every page fact here, so a re-fetch cannot
    // quietly republish a source that was taken down.
    const publicationLock = await loadPublicationLock(tx, source.id);
    const ownershipAudit = operatorOwnershipAudit(operatorOwnership, retrievedAt);
    const publication = evaluateSourcePublication({
      termsStatus: input.provenance?.termsStatus ?? null,
      reusePolicy: resolvedReusePolicy,
      authority: authorityEvaluation.authority,
      currentCycle: cycle,
      publishedAt: document.publishedAt ?? publishedAt,
      currentVisibility: source.visibility,
      restrictToRun: input.provenance?.visibility === "run_private",
      publisherTrust,
      operatorOwnership,
      // While the fresh evaluation still holds an official tier it names the
      // basis; once it does not, the rule the published row was granted on does,
      // so a withdrawn confirmation is still found on the next fetch.
      authorityRuleId: isOfficialAuthority(authorityEvaluation.authority)
        ? authorityEvaluation.ruleId
        : source.authorityReason,
      revoked: publicationLock.revoked,
    });
    const sourceRole = input.provenance?.sourceRole ?? source.sourceRole;
    const patch: SourceProvenancePatch = {
      documentId: activeDocumentId,
      authority: authorityEvaluation.authority,
      authorityReason: authorityEvaluation.ruleId,
      reusePolicy: resolvedReusePolicy,
      firstSeenAt: source.firstSeenAt ?? retrievedAt,
      lastSeenAt: retrievedAt,
      isActive: true,
      unavailableAt: null,
      unavailableReason: null,
      roleReason: input.provenance?.roleReason ?? source.roleReason,
      visibility: publication.visibility,
      sourceRole,
    };
    if (!documentIsStale) {
      patch.lastConfirmedAt = source.lastConfirmedAt && source.lastConfirmedAt > retrievedAt
        ? source.lastConfirmedAt
        : retrievedAt;
    }
    const updated = await updateSourceProvenance(tx, source.id, patch);
    source = updated.source;
    const previous = updated.previous;

    if (sourceCreated) {
      await recordSourceEvent(tx, {
        sourceId: source.id,
        documentId: document.id,
        eventType: "discovered",
        roleAfter: source.sourceRole,
        details: {
          sourceKey: input.sourceKey ?? candidate.sourceKey,
          candidateId: input.candidateId ?? null,
          discoveryId: input.discoveryId ?? null,
          canonicalUrl: sourceUrl,
        },
        occurredAt: retrievedAt,
      });
    }
    if (sourceCreated || previous.documentId !== document.id) {
      await recordSourceEvent(tx, {
        sourceId: source.id,
        documentId: document.id,
        eventType: "retrieved",
        details: {
          canonicalUrl: sourceUrl,
          contentHash: document.contentHash,
          documentId: document.id,
          operatorOwnership: ownershipAudit,
          ...(documentIsStale ? { staleVersion: true, currentDocumentId: activeDocumentId } : {}),
          ...(recorded.publisherConflict ? { publisherConflict: recorded.publisherConflict } : {}),
        },
        occurredAt: retrievedAt,
      });
    }
    if (previous.documentId && previous.documentId !== document.id) {
      await recordSourceEvent(tx, {
        sourceId: source.id,
        documentId: document.id,
        eventType: "content_changed",
        details: {
          previousDocumentId: previous.documentId,
          documentId: document.id,
          authority: authorityEvaluation.authority,
          authorityRule: authorityEvaluation.ruleId,
          ...(documentIsStale ? { staleVersion: true, currentDocumentId: activeDocumentId } : {}),
        },
        occurredAt: retrievedAt,
      });
    }
    if (
      previous.authority !== source.authority
      || previous.authorityReason !== source.authorityReason
      || previous.sourceRole !== source.sourceRole
    ) {
      await recordSourceEvent(tx, {
        sourceId: source.id,
        documentId: document.id,
        eventType: "role_assigned",
        roleBefore: previous.sourceRole,
        roleAfter: source.sourceRole,
        details: {
          authorityBefore: previous.authority,
          authorityAfter: source.authority,
          authorityRule: authorityEvaluation.ruleId,
          reasons: authorityEvaluation.reason,
          operatorOwnership: ownershipAudit,
        },
        occurredAt: retrievedAt,
      });
    }
    if (previous.visibility !== source.visibility) {
      if (previous.visibility === "public") {
        // A published source that a policy fact took down is recorded with the
        // same audited shape an operator's revocation writes — reason, initiator,
        // time — so one trail explains every takedown, whichever path moved it.
        const details = publicationAuditDetails({
          action: "revoked",
          decision: publication,
          visibilityBefore: previous.visibility,
          visibilityAfter: source.visibility,
          initiatedBy: PUBLICATION_POLICY_INITIATOR,
          initiatedAt: retrievedAt,
          termsStatus: input.provenance?.termsStatus ?? null,
          reusePolicy: resolvedReusePolicy,
          authority: authorityEvaluation.authority,
          authorityRule: authorityEvaluation.ruleId,
          publisherTrustState: publisherTrust.state,
          publisherTrustRule: publisherTrust.ruleId,
          documentId: document.id,
        });
        details.operatorOwnership = ownershipAudit;
        if (publication.ruleId === "revocation_in_force" && publicationLock.event) {
          details.linkedRevocationEventId = publicationLock.event.eventId;
        }
        const eventInput = publicationEventInput({
          sourceId: source.id,
          documentId: document.id,
          action: "revoked",
          details,
          occurredAt: retrievedAt,
          extendedVocabulary: await publicationRevocationVocabularyReady(tx),
        });
        await recordSourceEvent(tx, {
          sourceId: source.id,
          documentId: document.id,
          eventType: eventInput.eventType,
          details: eventInput.details,
          occurredAt: retrievedAt,
        });
      } else {
        await recordSourceEvent(tx, {
          sourceId: source.id,
          documentId: document.id,
          eventType: "visibility_changed",
          details: {
            visibilityBefore: previous.visibility,
            visibilityAfter: source.visibility,
            reason: publication.ruleId,
            ruleId: publication.ruleId,
            policy: PUBLICATION_POLICY_VERSION,
            termsStatus: input.provenance?.termsStatus ?? null,
            reusePolicy: resolvedReusePolicy,
            authority: authorityEvaluation.authority,
            authorityRule: authorityEvaluation.ruleId,
            publisherTrust: publisherTrust.ruleId,
            publishedAt: (document.publishedAt ?? publishedAt)?.toISOString() ?? null,
            explanation: publication.reason,
            operatorOwnership: ownershipAudit,
          },
          occurredAt: retrievedAt,
        });
      }
    }

    // Independence belongs to the copy cluster, so one writer re-derives it for
    // every member and records each changed row. Nothing here may reset an
    // established status back to independent.
    const clusterIds = [...new Set(
      [document.copyClusterId, currentVersion?.copyClusterId ?? null].filter((id): id is string => Boolean(id)),
    )].sort();
    for (const clusterId of clusterIds) {
      await recomputeClusterIndependence(tx, { copyClusterId: clusterId, occurredAt: retrievedAt });
    }
    if (clusterIds.length) {
      const [refreshed] = await tx
        .select()
        .from(opportunitySourcesTable)
        .where(eq(opportunitySourcesTable.id, source.id))
        .limit(1);
      if (refreshed) source = refreshed;
    }

    let claimStats = { accepted: 0, ambiguous: 0, rejected: 0, superseded: 0 };
    const shouldExtractClaims = input.provenance?.extractClaims !== false
      && !documentIsStale
      && (recorded.created || recorded.contentChanged || currentDocumentId !== document.id);
    if (shouldExtractClaims) {
      const excerpt = document.textExcerpt ?? page.textContent.slice(0, DOCUMENT_EXCERPT_LIMIT);
      const extracted = extractDeterministicClaims({
        text: excerpt,
        retrievedAt,
        extractorVersion: CLAIM_EXTRACTOR_VERSION,
        structuredData: input.provenance?.structuredData,
        links: page.links,
      });
      const deterministicResults = extracted.map((claim) => validateClaimCandidate(claim, {
        documentText: excerpt,
        structuredData: input.provenance?.structuredData,
        currentCycle: cycle,
      }));
      const deterministicKeys = new Set(extracted.map((claim) => claim.factKey));
      const modelResults = (input.provenance?.modelClaimResults ?? [])
        .filter((result) => !deterministicKeys.has(result.claim.factKey));
      const results: ClaimValidation[] = [...deterministicResults, ...modelResults];
      const persisted = await persistClaimsForDocument(tx, {
        opportunityId: opportunity.id,
        sourceId: source.id,
        documentId: document.id,
        results,
      });
      claimStats = {
        accepted: persisted.accepted.length,
        ambiguous: persisted.ambiguous.length,
        rejected: persisted.rejected.length,
        superseded: persisted.supersededClaimIds.length,
      };
      if (persisted.supersededClaimIds.length) {
        await recordSourceEvent(tx, {
          sourceId: source.id,
          documentId: document.id,
          eventType: "claim_superseded",
          details: {
            claimIds: persisted.supersededClaimIds.slice(0, 100),
            count: persisted.supersededClaimIds.length,
          },
          occurredAt: retrievedAt,
        });
      }
      const descriptionClaim = persisted.accepted.find((claim) => claim.factKey === "description");
      if (descriptionClaim) {
        const [linkedEvidence] = await tx
          .update(evidenceRecordsTable)
          .set({ documentId: document.id, factClaimId: descriptionClaim.id })
          .where(eq(evidenceRecordsTable.id, evidence.id))
          .returning();
        if (linkedEvidence) evidence = linkedEvidence;
      }
    }
    if (isExactRefetchOfCurrent) {
      await confirmClaimsForDocument(tx, {
        opportunityId: opportunity.id,
        sourceId: source.id,
        documentId: document.id,
        confirmedAt: retrievedAt,
      });
    }

    // Facts become visible only through this step, so a page that states a fact
    // and an opportunity row that shows it can never drift apart. It runs after
    // independence and after the claim lifecycle, because both decide what it
    // may show, and inside this transaction so the row and its claims commit
    // together.
    const projection = await projectOpportunityFactsLocked(tx, opportunity.id);
    if (projection.applied) {
      const [refreshed] = await tx
        .select()
        .from(opportunitiesTable)
        .where(eq(opportunitiesTable.id, opportunity.id))
        .limit(1);
      if (refreshed) opportunity = refreshed;
    }
    const deadlineChanged = previousOpportunity !== null && (
      previousOpportunity.deadline?.getTime() !== opportunity.deadline?.getTime()
      || previousOpportunity.deadlineType !== opportunity.deadlineType
    );
    const previousAvailability = previousOpportunity?.availabilityStatus.toUpperCase();
    const currentAvailability = opportunity.availabilityStatus.toUpperCase();
    const reopened = previousOpportunity !== null
      && previousAvailability !== undefined
      && ["CLOSED", "EXPIRED"].includes(previousAvailability)
      && ["OPEN_NOW", "ROLLING_ADMISSIONS", "OPENING_SOON", "OPEN"].includes(currentAvailability);
    const opportunityNotifications = deadlineChanged || reopened
      ? {
        deadlineChanged,
        reopened,
        occurredAt: opportunity.updatedAt,
        version: opportunity.updatedAt.toISOString(),
      }
      : null;

    const decision = identityDecisionFor(level);
    await recordIdentityDecision(tx, {
      runId,
      candidateId: input.candidateId ?? null,
      sourceKey: input.sourceKey ?? candidate.sourceKey,
      discoveryUrl: page.finalUrl,
      canonicalUrl: sourceUrl,
      matchedOpportunityId: level === "exact_duplicate" ? opportunity.id : null,
      createdOpportunityId: level === "exact_duplicate" ? null : opportunity.id,
      decision,
      signals: {
        duplicateLevel: level,
        title,
        organizerName: page.domain,
        canonicalUrl: sourceUrl,
        sourceRole: source.sourceRole,
        authority: source.authority,
        authorityRule: source.authorityReason,
        independenceGroup: source.independenceGroup,
        independenceStatus: source.independenceStatus,
        copyClusterId: document.copyClusterId,
        claims: claimStats,
        projection: {
          written: Object.keys(projection.written).length,
          cleared: projection.cleared.length,
          conflicts: projection.conflicts.length,
          requirements: projection.requirementsWritten,
          eligibility: projection.eligibilityWritten,
          suppressed: projection.suppressed,
        },
      },
      normalizedTitle: normalizeIdentity(title),
      normalizedOrganizer: normalizeIdentity(page.domain),
      decidedBy: "rule",
      policyVersion: "identity-1",
      decidedAt: retrievedAt,
    });

    return {
      opportunity,
      source,
      evidence,
      link,
      duplicateLevel: level,
      document,
      opportunityNotifications,
      provenance: {
        enabled: true,
        documentId: activeDocumentId,
        authority: source.authority,
        authorityRule: source.authorityReason,
        independenceStatus: source.independenceStatus,
        independenceGroup: source.independenceGroup,
        claimsAccepted: claimStats.accepted,
        claimsAmbiguous: claimStats.ambiguous,
        claimsRejected: claimStats.rejected,
        claimsSuperseded: claimStats.superseded,
        publication: {
          visibility: publication.visibility,
          ruleId: publication.ruleId,
          reason: publication.reason,
          granted: publication.granted,
          policyVersion: PUBLICATION_POLICY_VERSION,
          publisherTrustRule: publisherTrust.ruleId,
          publisherTrustState: publisherTrust.state,
          operatorOwnershipRule: operatorOwnership.ruleId,
          operatorOwnershipConfirmed: operatorOwnership.confirmed,
          revocationInForce: publicationLock.revoked,
        },
        projection,
      },
    };
  }

  return {
    opportunity,
    source,
    evidence,
    link,
    duplicateLevel: level,
    document,
    opportunityNotifications: null,
    provenance: {
      enabled: provenanceReady,
      documentId: document?.id ?? null,
      authority: null,
      authorityRule: null,
      independenceStatus: null,
      independenceGroup: null,
      claimsAccepted: 0,
      claimsAmbiguous: 0,
      claimsRejected: 0,
      claimsSuperseded: 0,
      publication: null,
      projection: null,
    },
  };
}

/** Compatibility wrapper used by the worker and existing tests. */
export async function persistSourcePage(input: PersistSourcePageInput): Promise<PersistedSourceBundle> {
  const bundle = await db.transaction((tx) => persistSourcePageInTransaction(tx, input));
  const notification = bundle.opportunityNotifications;
  if (notification) {
    if (notification.deadlineChanged) {
      try {
        await notifyDeadlineChanged({
          opportunityId: bundle.opportunity.id,
          version: notification.version,
          occurredAt: notification.occurredAt,
        });
      } catch (error) {
        logger.error({ err: error, opportunityId: bundle.opportunity.id }, "Deadline change notification failed");
      }
    }
    if (notification.reopened) {
      try {
        await notifyReopened({
          opportunityId: bundle.opportunity.id,
          version: notification.version,
          occurredAt: notification.occurredAt,
        });
      } catch (error) {
        logger.error({ err: error, opportunityId: bundle.opportunity.id }, "Reopened opportunity notification failed");
      }
    }
  }
  return bundle;
}
