import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  candidateDiscoveriesTable,
  db,
  factClaimsTable,
  opportunityIdentityDecisionsTable,
  opportunitySourcesTable,
  sourceDocumentsTable,
  sourceEventsTable,
  type CandidateDiscovery,
  type FactClaim,
  type OpportunityIdentityDecision,
  type SourceDocument,
  type SourceEvent,
} from "@workspace/db";
import {
  contentHash,
  copyClusterIdForHash,
  hammingDistance,
  isNearDuplicate,
  MAX_SIMHASH_DISTANCE,
  simhash64,
} from "./fingerprint.ts";
import { canonicalizeSourceUrl, normalizeSourcePageValidators } from "../research-source.ts";
import {
  assignIndependence,
  publisherKey,
  PUBLISHER_GROUP_OVERRIDES,
  type IndependenceBasis,
  type IndependenceStatus,
  type PublisherGroupConfig,
} from "./independence.ts";
import type { ClaimValidation, RejectedClaim, ValidatedClaim } from "./claims.ts";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ProvenanceExecutor = typeof db | Transaction;

export const DOCUMENT_EXCERPT_LIMIT = 20_000;
const NEAR_DUPLICATE_SCAN_LIMIT = 100;

/**
 * The provenance tables arrive with the additive 0003 migration. Until then the
 * pipeline stays on its legacy behavior instead of failing every job.
 */
export async function provenanceSchemaReady(executor: ProvenanceExecutor): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT
      to_regclass('public.source_documents') IS NOT NULL AS documents,
      to_regclass('public.candidate_discoveries') IS NOT NULL AS discoveries,
      to_regclass('public.fact_claims') IS NOT NULL AS claims,
      to_regclass('public.source_events') IS NOT NULL AS events,
      to_regclass('public.opportunity_identity_decisions') IS NOT NULL AS decisions
  `);
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return Boolean(row?.documents && row?.discoveries && row?.claims && row?.events && row?.decisions);
}

/**
 * Phase 2.7 stores the publisher, declared origin and cycle state on the
 * document itself. Those columns arrive with the additive 0004 migration, so
 * independence and authority stay on their legacy behavior until 0004 is
 * present.
 */
export async function provenanceHardeningReady(executor: ProvenanceExecutor): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'source_documents'
      AND column_name IN ('publisher_key', 'publisher_name', 'declared_origin_url',
                          'declared_origin_publisher_key', 'cycle_state')
  `);
  return result.rows.length === 5;
}

export async function provenanceHttpValidatorsReady(executor: ProvenanceExecutor): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'source_documents'
      AND column_name IN ('etag', 'last_modified')
  `);
  return result.rows.length === 2;
}

export async function recordCandidateDiscovery(
  executor: ProvenanceExecutor,
  input: {
    runId: string;
    candidateId?: string | null;
    sourceKey: string;
    query?: string | null;
    discoveryUrl: string;
    canonicalUrl: string;
    rank?: number | null;
    snippet?: string | null;
    observedAt: Date;
    rawMetadata?: Record<string, unknown>;
  },
): Promise<{ discovery: CandidateDiscovery; isNew: boolean }> {
  const [inserted] = await executor
    .insert(candidateDiscoveriesTable)
    .values({
      id: randomUUID(),
      runId: input.runId,
      candidateId: input.candidateId ?? null,
      sourceKey: input.sourceKey,
      query: input.query?.trim() ? input.query.trim().slice(0, 500) : null,
      discoveryUrl: input.discoveryUrl,
      canonicalUrl: input.canonicalUrl,
      rank: input.rank ?? null,
      snippet: input.snippet?.slice(0, 2_000) ?? null,
      observedAt: input.observedAt,
      rawMetadata: input.rawMetadata ?? {},
    })
    .onConflictDoNothing()
    .returning();
  if (inserted) return { discovery: inserted, isNew: true };

  const queryCondition = input.query?.trim()
    ? eq(candidateDiscoveriesTable.query, input.query.trim().slice(0, 500))
    : isNull(candidateDiscoveriesTable.query);
  const [existing] = await executor
    .select()
    .from(candidateDiscoveriesTable)
    .where(and(
      eq(candidateDiscoveriesTable.runId, input.runId),
      eq(candidateDiscoveriesTable.sourceKey, input.sourceKey),
      eq(candidateDiscoveriesTable.canonicalUrl, input.canonicalUrl),
      queryCondition,
    ))
    .limit(1);
  if (!existing) throw new Error("A provider discovery could not be recorded.");
  if (!existing.candidateId && input.candidateId) {
    const [linked] = await executor
      .update(candidateDiscoveriesTable)
      .set({ candidateId: input.candidateId })
      .where(eq(candidateDiscoveriesTable.id, existing.id))
      .returning();
    if (linked) return { discovery: linked, isNew: false };
  }
  return { discovery: existing, isNew: false };
}

const DOCUMENT_BASE_SELECTION = {
  id: sourceDocumentsTable.id,
  canonicalUrl: sourceDocumentsTable.canonicalUrl,
  contentHash: sourceDocumentsTable.contentHash,
  contentFingerprint: sourceDocumentsTable.contentFingerprint,
  copyClusterId: sourceDocumentsTable.copyClusterId,
  title: sourceDocumentsTable.title,
  domain: sourceDocumentsTable.domain,
  pageKind: sourceDocumentsTable.pageKind,
  publishedAt: sourceDocumentsTable.publishedAt,
  retrievedAt: sourceDocumentsTable.retrievedAt,
  httpStatus: sourceDocumentsTable.httpStatus,
  contentType: sourceDocumentsTable.contentType,
  contentLength: sourceDocumentsTable.contentLength,
  textExcerpt: sourceDocumentsTable.textExcerpt,
  extractionVersion: sourceDocumentsTable.extractionVersion,
  createdAt: sourceDocumentsTable.createdAt,
  updatedAt: sourceDocumentsTable.updatedAt,
};

const DOCUMENT_HARDENED_SELECTION = {
  ...DOCUMENT_BASE_SELECTION,
  publisherKey: sourceDocumentsTable.publisherKey,
  publisherName: sourceDocumentsTable.publisherName,
  declaredOriginUrl: sourceDocumentsTable.declaredOriginUrl,
  declaredOriginPublisherKey: sourceDocumentsTable.declaredOriginPublisherKey,
  cycleState: sourceDocumentsTable.cycleState,
};

const DOCUMENT_VALIDATOR_SELECTION = {
  etag: sourceDocumentsTable.etag,
  lastModified: sourceDocumentsTable.lastModified,
};

/**
 * The 0004 and 0013 columns are selected only when their migrations are present,
 * so the pipeline keeps working against a partially migrated database.
 */
function documentSelection(hardening: boolean, validators = false) {
  return {
    ...(hardening ? DOCUMENT_HARDENED_SELECTION : DOCUMENT_BASE_SELECTION),
    ...(validators ? DOCUMENT_VALIDATOR_SELECTION : {}),
  };
}

type DocumentSelection = ReturnType<typeof documentSelection>;

export type DocumentRow =
  Pick<SourceDocument, keyof typeof DOCUMENT_BASE_SELECTION> &
  Partial<Pick<SourceDocument, keyof typeof DOCUMENT_HARDENED_SELECTION>> &
  Partial<Pick<SourceDocument, keyof typeof DOCUMENT_VALIDATOR_SELECTION>>;

const CLUSTER_SCAN_LIMIT = 50;

function canonicalOriginUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return canonicalizeSourceUrl(value);
  } catch {
    return null;
  }
}

/** The stored key wins; a legacy row falls back to its hostname only. */
function publisherOf(document: DocumentRow, overrides: PublisherGroupConfig): string | null {
  return document.publisherKey ?? publisherKey({ hostname: document.domain, overrides }).key ?? null;
}

function originKeyForUrl(url: string, overrides: PublisherGroupConfig): string | null {
  try {
    return publisherKey({ hostname: new URL(url).hostname, overrides }).key ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves the declared origin without requiring the origin document to exist.
 * Self-origin is compared by publisher key, not by string, so the same
 * publisher on another subdomain does not syndicate itself.
 */
function resolveDeclaredOrigin(
  declaredOriginUrl: string | null | undefined,
  canonicalUrl: string,
  ownKey: string | null,
  overrides: PublisherGroupConfig,
): { url: string | null; key: string | null } {
  const url = canonicalOriginUrl(declaredOriginUrl);
  if (!url) return { url: null, key: null };
  if (url === canonicalUrl) return { url, key: null };
  const key = originKeyForUrl(url, overrides);
  if (!key || key === ownKey) return { url, key: null };
  return { url, key };
}

function declaredOriginKey(document: DocumentRow, overrides: PublisherGroupConfig): string | null {
  if (document.declaredOriginPublisherKey) return document.declaredOriginPublisherKey;
  if (!document.declaredOriginUrl) return null;
  const key = originKeyForUrl(document.declaredOriginUrl, overrides);
  return key && key !== publisherOf(document, overrides) ? key : null;
}

function clusterContext(
  documents: readonly DocumentRow[],
  overrides: PublisherGroupConfig,
): DocumentClusterContext {
  const publisherKeys = new Set<string>();
  const declaredOriginKeys = new Set<string>();
  for (const document of documents) {
    const key = publisherOf(document, overrides);
    if (key) publisherKeys.add(key);
    const origin = declaredOriginKey(document, overrides);
    if (origin) declaredOriginKeys.add(origin);
  }
  return {
    publisherKeys: [...publisherKeys].sort(),
    declaredOriginKeys: [...declaredOriginKeys].sort(),
  };
}

async function loadClusterDocuments(
  executor: ProvenanceExecutor,
  clusterIds: readonly (string | null)[],
  columns: DocumentSelection,
): Promise<DocumentRow[]> {
  const ids = [...new Set(clusterIds.filter((id): id is string => Boolean(id)))];
  if (!ids.length) return [];
  return executor
    .select(columns)
    .from(sourceDocumentsTable)
    .where(inArray(sourceDocumentsTable.copyClusterId, ids))
    .orderBy(asc(sourceDocumentsTable.id))
    .limit(CLUSTER_SCAN_LIMIT);
}

/**
 * Fills metadata the 0003-era rows never had. An established value is never
 * overwritten: a publisher change is a reviewed migration, not a re-fetch side
 * effect.
 */
async function enrichDocumentMetadata(
  executor: ProvenanceExecutor,
  document: DocumentRow,
  values: {
    publisherKey: string | null;
    publisherName: string | null;
    publishedAt: Date | null;
    declaredOriginUrl: string | null;
    declaredOriginPublisherKey: string | null;
    cycleState: "current" | "undated" | "unknown" | null;
  },
): Promise<DocumentRow> {
  const patch: Record<string, unknown> = {};
  if (!document.publisherKey && values.publisherKey) patch.publisherKey = values.publisherKey;
  if (!document.publishedAt && values.publishedAt) patch.publishedAt = values.publishedAt;
  if (!document.publisherName && values.publisherName) {
    patch.publisherName = values.publisherName.slice(0, 300);
  }
  if (!document.declaredOriginUrl && values.declaredOriginUrl) patch.declaredOriginUrl = values.declaredOriginUrl;
  if (!document.declaredOriginPublisherKey && values.declaredOriginPublisherKey) {
    patch.declaredOriginPublisherKey = values.declaredOriginPublisherKey;
  }
  if (!document.cycleState && values.cycleState) patch.cycleState = values.cycleState;
  if (!Object.keys(patch).length) return document;
  const [updated] = await executor
    .update(sourceDocumentsTable)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(sourceDocumentsTable.id, document.id))
    .returning(DOCUMENT_HARDENED_SELECTION);
  return updated ?? document;
}

function publisherConflict(
  establishedKey: string | null,
  observedKey: string | null,
): { establishedKey: string; observedKey: string } | null {
  return establishedKey && observedKey && establishedKey !== observedKey
    ? { establishedKey, observedKey }
    : null;
}

export type DocumentClusterContext = {
  publisherKeys: string[];
  declaredOriginKeys: string[];
};

export type RecordedDocument = {
  document: DocumentRow;
  created: boolean;
  contentChanged: boolean;
  previousDocumentId: string | null;
  copyClusterId: string | null;
  cluster: DocumentClusterContext;
  exactDuplicateDocumentId: string | null;
  nearDuplicateDocumentId: string | null;
  declaredOriginDocumentId: string | null;
  declaredOriginPublisherKey: string | null;
  /**
   * Set when a re-fetch reports a different publisher than the one already
   * stored. The stored key always wins; this is only reported so the caller can
   * log the disagreement.
   */
  publisherConflict: { establishedKey: string; observedKey: string } | null;
};

/**
 * Stores one immutable document version. Repeated execution is metadata-only:
 * a repeated fetch of the same (canonical URL, content hash) reuses the
 * existing row, and publisher identity, declared origin and cycle state are
 * written once and never re-derived from a later page.
 */
export async function recordDocument(
  executor: ProvenanceExecutor,
  input: {
    canonicalUrl: string;
    title: string;
    domain: string;
    retrievedAt: Date;
    textContent: string;
    pageKind?: string | null;
    publishedAt?: Date | null;
    httpStatus?: number | null;
    contentType?: string | null;
    etag?: string | null;
    lastModified?: string | null;
    extractionVersion?: string | null;
    declaredOriginUrl?: string | null;
    publisherName?: string | null;
    cycleState?: "current" | "undated" | "unknown" | null;
    publisherOverrides?: PublisherGroupConfig;
  },
): Promise<RecordedDocument> {
  const overrides = input.publisherOverrides ?? PUBLISHER_GROUP_OVERRIDES;
  const hardening = await provenanceHardeningReady(executor);
  const validatorsReady = await provenanceHttpValidatorsReady(executor);
  const columns = documentSelection(hardening, validatorsReady);
  const receivedValidators = normalizeSourcePageValidators(input);
  const validatorsSupplied = input.etag !== undefined || input.lastModified !== undefined;
  const hash = contentHash(input.textContent);
  const fingerprint = simhash64(input.textContent);
  const own = publisherKey({
    publisherName: input.publisherName ?? null,
    hostname: input.domain,
    overrides,
  });
  const origin = resolveDeclaredOrigin(input.declaredOriginUrl, input.canonicalUrl, own.key, overrides);

  const [existing] = await executor
    .select(columns)
    .from(sourceDocumentsTable)
    .where(and(
      eq(sourceDocumentsTable.canonicalUrl, input.canonicalUrl),
      eq(sourceDocumentsTable.contentHash, hash),
    ))
    .limit(1);
  if (existing) {
    let enriched: DocumentRow = hardening ? await enrichDocumentMetadata(executor, existing, {
      publisherKey: own.key,
      publisherName: input.publisherName ?? null,
      publishedAt: input.publishedAt ?? null,
      declaredOriginUrl: origin.url,
      declaredOriginPublisherKey: origin.key,
      cycleState: input.cycleState ?? null,
    }) : existing;
    if (
      validatorsReady
      && validatorsSupplied
      && (enriched.etag !== receivedValidators.etag || enriched.lastModified !== receivedValidators.lastModified)
    ) {
      const [updated] = await executor
        .update(sourceDocumentsTable)
        .set({ etag: receivedValidators.etag, lastModified: receivedValidators.lastModified, updatedAt: new Date() })
        .where(eq(sourceDocumentsTable.id, existing.id))
        .returning(columns);
      if (updated) enriched = updated;
    }
    const establishedKey = enriched.publisherKey ?? own.key ?? null;
    return {
      document: enriched,
      created: false,
      contentChanged: false,
      previousDocumentId: null,
      copyClusterId: enriched.copyClusterId,
      cluster: clusterContext(
        await loadClusterDocuments(executor, [enriched.copyClusterId], columns),
        overrides,
      ),
      exactDuplicateDocumentId: null,
      nearDuplicateDocumentId: null,
      declaredOriginDocumentId: null,
      declaredOriginPublisherKey: declaredOriginKey(enriched, overrides),
      publisherConflict: publisherConflict(establishedKey, own.key),
    };
  }

  const [previous] = await executor
    .select({ id: sourceDocumentsTable.id })
    .from(sourceDocumentsTable)
    .where(eq(sourceDocumentsTable.canonicalUrl, input.canonicalUrl))
    .orderBy(desc(sourceDocumentsTable.retrievedAt), desc(sourceDocumentsTable.id))
    .limit(1);

  const exactMatches = await executor
    .select(columns)
    .from(sourceDocumentsTable)
    .where(and(
      eq(sourceDocumentsTable.contentHash, hash),
      ne(sourceDocumentsTable.canonicalUrl, input.canonicalUrl),
    ))
    .orderBy(desc(sourceDocumentsTable.retrievedAt))
    .limit(10);

  let nearDuplicate: DocumentRow | null = null;
  if (!exactMatches.length) {
    const recent = await executor
      .select(columns)
      .from(sourceDocumentsTable)
      .where(and(
        ne(sourceDocumentsTable.canonicalUrl, input.canonicalUrl),
        sql`${sourceDocumentsTable.contentFingerprint} IS NOT NULL`,
      ))
      .orderBy(desc(sourceDocumentsTable.retrievedAt))
      .limit(NEAR_DUPLICATE_SCAN_LIMIT);
    for (const candidate of recent) {
      if (
        candidate.contentFingerprint
        && hammingDistance(candidate.contentFingerprint, fingerprint) <= MAX_SIMHASH_DISTANCE
      ) {
        nearDuplicate = candidate;
        break;
      }
    }
  }

  let declaredOriginDocument: DocumentRow | null = null;
  if (origin.url) {
    [declaredOriginDocument] = await executor
      .select(columns)
      .from(sourceDocumentsTable)
      .where(eq(sourceDocumentsTable.canonicalUrl, origin.url))
      .orderBy(desc(sourceDocumentsTable.retrievedAt))
      .limit(1);
  }

  // Deterministic target selection: a declared origin wins, then the smallest
  // existing cluster ID, then the hash-derived cluster. Clusters are never
  // merged; every matched document still contributes to the context below.
  const knownClusterIds = [...new Set(
    [
      ...exactMatches.map((document) => document.copyClusterId),
      nearDuplicate?.copyClusterId ?? null,
      declaredOriginDocument?.copyClusterId ?? null,
    ].filter((id): id is string => Boolean(id)),
  )].sort();
  const clusterId = declaredOriginDocument?.copyClusterId
    ?? knownClusterIds[0]
    ?? copyClusterIdForHash(hash);

  const clusterRows = await loadClusterDocuments(
    executor,
    [...new Set([...knownClusterIds, clusterId])],
    columns,
  );
  const declaredOriginPublisherKey = declaredOriginDocument
    ? (declaredOriginKey(declaredOriginDocument, overrides) ?? publisherKey({
        hostname: declaredOriginDocument.domain,
        overrides,
      }).key)
    : origin.key;

  const newDocumentValues = {
    id: randomUUID(),
    canonicalUrl: input.canonicalUrl,
    contentHash: hash,
    contentFingerprint: fingerprint,
    copyClusterId: clusterId,
    title: input.title.slice(0, 500),
    domain: input.domain.slice(0, 253),
    pageKind: input.pageKind ?? null,
    publishedAt: input.publishedAt ?? null,
    retrievedAt: input.retrievedAt,
    httpStatus: input.httpStatus ?? null,
    contentType: input.contentType ?? null,
    contentLength: Buffer.byteLength(input.textContent, "utf8"),
    textExcerpt: input.textContent.slice(0, DOCUMENT_EXCERPT_LIMIT),
    extractionVersion: input.extractionVersion ?? null,
    ...(validatorsReady ? {
      etag: receivedValidators.etag,
      lastModified: receivedValidators.lastModified,
    } : {}),
    ...(hardening ? {
      publisherKey: own.key,
      publisherName: input.publisherName?.slice(0, 300) ?? null,
      declaredOriginUrl: origin.url,
      declaredOriginPublisherKey: origin.key,
      cycleState: input.cycleState ?? null,
    } : {}),
  };
  const [inserted] = await executor
    .insert(sourceDocumentsTable)
    .values(newDocumentValues)
    .onConflictDoNothing()
    .returning(columns);

  if (inserted) {
    return {
      document: inserted,
      created: true,
      contentChanged: Boolean(previous),
      previousDocumentId: previous?.id ?? null,
      copyClusterId: inserted.copyClusterId,
      cluster: clusterContext([
        ...clusterRows,
        ...exactMatches,
        inserted,
        ...(declaredOriginDocument ? [declaredOriginDocument] : []),
        ...(nearDuplicate ? [nearDuplicate] : []),
      ], overrides),
      exactDuplicateDocumentId: exactMatches[0]?.id ?? null,
      nearDuplicateDocumentId: nearDuplicate?.id ?? null,
      declaredOriginDocumentId: declaredOriginDocument?.id ?? null,
      declaredOriginPublisherKey,
      publisherConflict: null,
    };
  }

  const [raced]: DocumentRow[] = await executor
    .select(columns)
    .from(sourceDocumentsTable)
    .where(and(
      eq(sourceDocumentsTable.canonicalUrl, input.canonicalUrl),
      eq(sourceDocumentsTable.contentHash, hash),
    ))
    .limit(1);
  if (!raced) throw new Error("A source document version could not be recorded.");
  const racedMembers = await loadClusterDocuments(executor, [raced.copyClusterId], columns);
  return {
    document: raced,
    created: false,
    contentChanged: false,
    previousDocumentId: null,
    copyClusterId: raced.copyClusterId,
    cluster: clusterContext(
      [...racedMembers, ...clusterRows, ...exactMatches, ...(declaredOriginDocument ? [declaredOriginDocument] : [])],
      overrides,
    ),
    exactDuplicateDocumentId: exactMatches[0]?.id ?? null,
    nearDuplicateDocumentId: nearDuplicate?.id ?? null,
    declaredOriginDocumentId: declaredOriginDocument?.id ?? null,
    declaredOriginPublisherKey,
    publisherConflict: publisherConflict(raced.publisherKey ?? null, own.key),
  };
}

export async function loadDocumentById(
  executor: ProvenanceExecutor,
  documentId: string,
): Promise<DocumentRow | null> {
  const hardening = await provenanceHardeningReady(executor);
  const validators = await provenanceHttpValidatorsReady(executor);
  const [document] = await executor
    .select(documentSelection(hardening, validators))
    .from(sourceDocumentsTable)
    .where(eq(sourceDocumentsTable.id, documentId))
    .limit(1);
  return document ?? null;
}

export async function loadLatestDocumentForUrl(
  executor: ProvenanceExecutor,
  canonicalUrl: string,
): Promise<DocumentRow | null> {
  const hardening = await provenanceHardeningReady(executor);
  const validators = await provenanceHttpValidatorsReady(executor);
  const [document] = await executor
    .select(documentSelection(hardening, validators))
    .from(sourceDocumentsTable)
    .where(eq(sourceDocumentsTable.canonicalUrl, canonicalUrl))
    .orderBy(desc(sourceDocumentsTable.retrievedAt), desc(sourceDocumentsTable.id))
    .limit(1);
  return document ?? null;
}

export async function confirmDocumentRevalidation(
  executor: ProvenanceExecutor,
  input: { documentId: string; retrievedAt: Date; httpStatus: number; validators: { etag?: string | null; lastModified?: string | null } },
): Promise<boolean> {
  if (!await provenanceHttpValidatorsReady(executor)) return false;
  const validators = normalizeSourcePageValidators(input.validators);
  const result = await executor.execute(sql`
    UPDATE source_documents
    SET etag = ${validators.etag}, last_modified = ${validators.lastModified},
        http_status = ${input.httpStatus}, retrieved_at = greatest(retrieved_at, ${input.retrievedAt}), updated_at = now()
    WHERE id = ${input.documentId}
    RETURNING id
  `);
  return result.rows.length > 0;
}

/**
 * The fields needed to decide whether a fetched page is an older edition of a
 * URL the source already holds. Selection is column-explicit so it works
 * against a database that has 0003 but not 0004.
 */
export async function loadDocumentVersion(
  executor: ProvenanceExecutor,
  documentId: string,
): Promise<{ id: string; publishedAt: Date | null; retrievedAt: Date; copyClusterId: string | null } | null> {
  const [row] = await executor
    .select({
      id: sourceDocumentsTable.id,
      publishedAt: sourceDocumentsTable.publishedAt,
      retrievedAt: sourceDocumentsTable.retrievedAt,
      copyClusterId: sourceDocumentsTable.copyClusterId,
    })
    .from(sourceDocumentsTable)
    .where(eq(sourceDocumentsTable.id, documentId))
    .limit(1);
  return row ?? null;
}

export type ClusterIndependenceUpdate = {
  sourceId: string;
  before: { group: string | null; status: string; basis: string | null };
  after: { group: string | null; status: IndependenceStatus; basis: IndependenceBasis | null; reason: string };
};

/**
 * Re-derives independence for every source whose current document belongs to a
 * copy cluster. A new member or a newly discovered origin changes the answer for
 * the whole cluster, not only for the page that triggered the fetch.
 *
 * Authority, visibility, reuse policy and claims are untouched: this is
 * provenance metadata and every changed row is logged as an event.
 */
export async function recomputeClusterIndependence(
  executor: ProvenanceExecutor,
  input: {
    copyClusterId: string | null;
    occurredAt: Date;
    publisherOverrides?: PublisherGroupConfig;
  },
): Promise<ClusterIndependenceUpdate[]> {
  if (!input.copyClusterId) return [];
  const overrides = input.publisherOverrides ?? PUBLISHER_GROUP_OVERRIDES;
  const hardening = await provenanceHardeningReady(executor);
  const members = await loadClusterDocuments(executor, [input.copyClusterId], documentSelection(hardening));
  if (!members.length) return [];
  const context = clusterContext(members, overrides);
  const documentsById = new Map(members.map((document) => [document.id, document]));

  const sources = await executor
    .select({
      id: opportunitySourcesTable.id,
      documentId: opportunitySourcesTable.documentId,
      independenceGroup: opportunitySourcesTable.independenceGroup,
      independenceStatus: opportunitySourcesTable.independenceStatus,
      independenceBasis: opportunitySourcesTable.independenceBasis,
    })
    .from(opportunitySourcesTable)
    .innerJoin(sourceDocumentsTable, eq(sourceDocumentsTable.id, opportunitySourcesTable.documentId))
    .where(eq(sourceDocumentsTable.copyClusterId, input.copyClusterId))
    .orderBy(asc(opportunitySourcesTable.id));

  const updates: ClusterIndependenceUpdate[] = [];
  for (const source of sources) {
    const document = source.documentId ? documentsById.get(source.documentId) ?? null : null;
    if (!document) continue;
    let ownKey = document.publisherKey ?? null;
    if (!ownKey) {
      ownKey = publisherKey({ hostname: document.domain, overrides }).key;
      if (ownKey && hardening) {
        await executor
          .update(sourceDocumentsTable)
          .set({ publisherKey: ownKey, updatedAt: new Date() })
          .where(and(
            eq(sourceDocumentsTable.id, document.id),
            isNull(sourceDocumentsTable.publisherKey),
          ));
        document.publisherKey = ownKey;
      }
    }
    const fromName = publisherKey({ publisherName: document.publisherName ?? null, hostname: document.domain, overrides });
    const fromHost = publisherKey({ hostname: document.domain, overrides });
    const assignment = assignIndependence({
      ownPublisherKey: ownKey,
      ownPublisherBasis: fromName.key === ownKey ? fromName.basis
        : fromHost.key === ownKey ? fromHost.basis
        : null,
      copyCluster: context,
      declaredOriginKey: declaredOriginKey(document, overrides),
    });
    if (
      assignment.group === source.independenceGroup
      && assignment.status === source.independenceStatus
      && assignment.basis === source.independenceBasis
    ) continue;

    await executor
      .update(opportunitySourcesTable)
      .set({
        independenceGroup: assignment.group,
        independenceStatus: assignment.status,
        independenceBasis: assignment.basis,
        updatedAt: new Date(),
      })
      .where(eq(opportunitySourcesTable.id, source.id));
    await recordSourceEvent(executor, {
      sourceId: source.id,
      documentId: document.id,
      eventType: "independence_updated",
      details: {
        groupBefore: source.independenceGroup,
        groupAfter: assignment.group,
        statusBefore: source.independenceStatus,
        statusAfter: assignment.status,
        basis: assignment.basis,
        reason: assignment.reason,
        copyClusterId: input.copyClusterId,
      },
      occurredAt: input.occurredAt,
    });
    updates.push({
      sourceId: source.id,
      before: {
        group: source.independenceGroup,
        status: source.independenceStatus,
        basis: source.independenceBasis,
      },
      after: {
        group: assignment.group,
        status: assignment.status,
        basis: assignment.basis,
        reason: assignment.reason,
      },
    });
  }
  return updates;
}

/**
 * A re-fetch of content identical to the source's current document confirms the
 * claims already extracted from it. No claim, evidence row, or event is created
 * and a confirmation never moves backward.
 */
export async function confirmClaimsForDocument(
  executor: ProvenanceExecutor,
  input: {
    opportunityId: string;
    sourceId: string;
    documentId: string;
    confirmedAt: Date;
  },
): Promise<number> {
  const confirmed = await executor
    .update(factClaimsTable)
    .set({
      lastConfirmedAt: sql`greatest(coalesce(${factClaimsTable.lastConfirmedAt}, ${input.confirmedAt}), ${input.confirmedAt})`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(factClaimsTable.opportunityId, input.opportunityId),
      eq(factClaimsTable.sourceId, input.sourceId),
      eq(factClaimsTable.documentId, input.documentId),
      isNull(factClaimsTable.supersededAt),
      inArray(factClaimsTable.claimStatus, ["stated", "derived"]),
    ))
    .returning({ id: factClaimsTable.id });
  return confirmed.length;
}

export async function recordSourceEvent(
  executor: ProvenanceExecutor,
  input: {
    sourceId: string;
    documentId?: string | null;
    eventType: string;
    roleBefore?: string | null;
    roleAfter?: string | null;
    details?: Record<string, unknown>;
    occurredAt?: Date;
  },
): Promise<SourceEvent> {
  const [event] = await executor
    .insert(sourceEventsTable)
    .values({
      id: randomUUID(),
      sourceId: input.sourceId,
      documentId: input.documentId ?? null,
      eventType: input.eventType,
      roleBefore: input.roleBefore ?? null,
      roleAfter: input.roleAfter ?? null,
      details: input.details ?? {},
      occurredAt: input.occurredAt ?? new Date(),
    })
    .returning();
  if (!event) throw new Error("A source event could not be recorded.");
  return event;
}

export type SourceProvenancePatch = {
  documentId?: string | null;
  authority?: string;
  authorityReason?: string | null;
  independenceGroup?: string | null;
  independenceStatus?: string;
  independenceBasis?: string | null;
  reusePolicy?: string;
  firstSeenAt?: Date | null;
  lastSeenAt?: Date | null;
  lastConfirmedAt?: Date | null;
  isActive?: boolean;
  unavailableAt?: Date | null;
  unavailableReason?: string | null;
  roleReason?: string | null;
  visibility?: string;
  sourceRole?: string;
  retrievedAt?: Date;
};

export async function updateSourceProvenance(
  executor: ProvenanceExecutor,
  sourceId: string,
  patch: SourceProvenancePatch,
): Promise<{ previous: typeof opportunitySourcesTable.$inferSelect; source: typeof opportunitySourcesTable.$inferSelect }> {
  const [previous] = await executor
    .select()
    .from(opportunitySourcesTable)
    .where(eq(opportunitySourcesTable.id, sourceId))
    .limit(1);
  if (!previous) throw new Error("The source link no longer exists.");
  const [source] = await executor
    .update(opportunitySourcesTable)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(opportunitySourcesTable.id, sourceId))
    .returning();
  if (!source) throw new Error("The source link could not be updated.");
  return { previous, source };
}

function claimId(input: {
  documentId: string;
  sourceId: string;
  factKey: string;
  valueHash: string;
  claimStatus: string;
  rejectionReason?: string | null;
}): string {
  return `claim_${createHash("sha256")
    .update([
      "claim-v1",
      input.documentId,
      input.sourceId,
      input.factKey,
      input.valueHash,
      input.claimStatus,
      input.rejectionReason ?? "",
    ].join("|"))
    .digest("hex")
    .slice(0, 32)}`;
}

function valueHashFor(normalizedValue: string | null): string {
  return createHash("md5").update(normalizedValue ?? "").digest("hex");
}

function claimRow(
  opportunityId: string,
  sourceId: string,
  documentId: string,
  claim: ValidatedClaim | RejectedClaim,
  confirmedAt?: Date,
) {
  const normalizedValue = claim.claimStatus === "rejected" ? (claim.normalizedValue ?? null) : claim.normalizedValue;
  const hash = valueHashFor(normalizedValue);
  const status = claim.claimStatus;
  const rejected = claim.claimStatus === "rejected";
  return {
    id: claimId({
      documentId,
      sourceId,
      factKey: claim.factKey,
      valueHash: hash,
      claimStatus: status,
      rejectionReason: rejected ? claim.rejectionReason : null,
    }),
    opportunityId,
    sourceId,
    documentId,
    factKey: claim.factKey,
    originalValue: claim.originalValue,
    valueText: claim.valueText ?? claim.originalValue,
    valueJson: claim.valueJson ?? null,
    normalizedValue,
    unit: claim.unit ?? null,
    currency: claim.currency ?? null,
    quote: claim.quote ?? null,
    locator: claim.locator ?? (rejected ? { selector: "rejected" } : null),
    confidence: (claim.confidence ?? 0.5).toFixed(3),
    claimStatus: status,
    extractionMethod: claim.extractionMethod,
    extractorVersion: claim.extractorVersion,
    extractionModel: claim.extractionModel ?? null,
    observedAt: claim.observedAt,
    extractedAt: claim.extractedAt,
    lastConfirmedAt: confirmedAt ?? claim.lastConfirmedAt ?? claim.observedAt,
    rejectedAt: rejected ? claim.extractedAt : null,
    rejectedBy: rejected ? "rule" : null,
    rejectionReason: rejected ? claim.rejectionReason : null,
  };
}

export type PersistedClaims = {
  accepted: FactClaim[];
  ambiguous: FactClaim[];
  rejected: FactClaim[];
  supersededClaimIds: string[];
};

/**
 * Persists validated claims and applies same-source supersession. Claims are
 * never updated in place: a new document version creates a new row and retires
 * every prior current claim for that fact — including one with the same value —
 * so exactly one claim per (source, fact) stays current.
 */
export async function persistClaimsForDocument(
  executor: ProvenanceExecutor,
  input: {
    opportunityId: string;
    sourceId: string;
    documentId: string;
    results: ClaimValidation[];
  },
): Promise<PersistedClaims> {
  const accepted: FactClaim[] = [];
  const ambiguous: FactClaim[] = [];
  const rejected: FactClaim[] = [];
  const supersededClaimIds: string[] = [];

  for (const result of input.results) {
    const claim = result.claim;
    const supersedes = result.status === "accepted" && claim.normalizedValue != null;
    let prior: Array<{ id: string; valueHash: string | null; lastConfirmedAt: Date | null }> = [];
    if (supersedes) {
      prior = await executor
        .select({
          id: factClaimsTable.id,
          valueHash: factClaimsTable.valueHash,
          lastConfirmedAt: factClaimsTable.lastConfirmedAt,
        })
        .from(factClaimsTable)
        .where(and(
          eq(factClaimsTable.opportunityId, input.opportunityId),
          eq(factClaimsTable.sourceId, input.sourceId),
          eq(factClaimsTable.factKey, claim.factKey),
          ne(factClaimsTable.documentId, input.documentId),
          inArray(factClaimsTable.claimStatus, ["stated", "derived"]),
          isNull(factClaimsTable.supersededAt),
          sql`${factClaimsTable.observedAt} <= ${claim.observedAt}`,
        ))
        .orderBy(asc(factClaimsTable.observedAt), asc(factClaimsTable.id))
        .limit(100);
    }

    // Re-stating the same value on a new page is a confirmation, not a new
    // fact, so the claim inherits the earliest honest confirmation time.
    const sameValuePrior = supersedes
      ? prior.find((row) => row.valueHash === valueHashFor(claim.normalizedValue ?? null))
      : undefined;
    const confirmedAt = sameValuePrior?.lastConfirmedAt && sameValuePrior.lastConfirmedAt > claim.observedAt
      ? sameValuePrior.lastConfirmedAt
      : undefined;

    const row = claimRow(input.opportunityId, input.sourceId, input.documentId, claim, confirmedAt);
    const [inserted] = await executor
      .insert(factClaimsTable)
      .values(row)
      .onConflictDoNothing()
      .returning();
    let stored = inserted;
    if (!stored) {
      const [existing] = await executor
        .select()
        .from(factClaimsTable)
        .where(eq(factClaimsTable.id, row.id))
        .limit(1);
      stored = existing;
    }
    if (!stored) continue;

    if (result.status === "accepted") accepted.push(stored);
    else if (result.status === "ambiguous") ambiguous.push(stored);
    else rejected.push(stored);

    if (!supersedes) continue;
    for (const previous of prior) {
      const retired = await executor
        .update(factClaimsTable)
        .set({ supersededAt: claim.observedAt, supersededByClaimId: stored.id, updatedAt: new Date() })
        .where(and(
          eq(factClaimsTable.id, previous.id),
          isNull(factClaimsTable.supersededAt),
        ))
        .returning({ id: factClaimsTable.id });
      if (retired.length) supersededClaimIds.push(previous.id);
    }
  }

  // A document cannot supersede its own contradictory claims, and a claim from
  // a different publisher never supersedes another source's claim.
  return { accepted, ambiguous, rejected, supersededClaimIds };
}

export async function recordIdentityDecision(
  executor: ProvenanceExecutor,
  input: {
    runId?: string | null;
    candidateId?: string | null;
    sourceKey?: string | null;
    discoveryUrl?: string | null;
    canonicalUrl: string;
    matchedOpportunityId?: string | null;
    createdOpportunityId?: string | null;
    decision: string;
    signals?: Record<string, unknown>;
    normalizedTitle?: string | null;
    normalizedOrganizer?: string | null;
    decidedBy?: string;
    policyVersion?: string;
    decidedAt?: Date;
  },
): Promise<OpportunityIdentityDecision> {
  const decisionKey = {
    runId: input.runId ?? null,
    candidateId: input.candidateId ?? null,
    canonicalUrl: input.canonicalUrl,
    decision: input.decision,
  };
  if (decisionKey.runId || decisionKey.candidateId) {
    const [existing] = await executor
      .select()
      .from(opportunityIdentityDecisionsTable)
      .where(and(
        decisionKey.runId
          ? eq(opportunityIdentityDecisionsTable.runId, decisionKey.runId)
          : isNull(opportunityIdentityDecisionsTable.runId),
        decisionKey.candidateId
          ? eq(opportunityIdentityDecisionsTable.candidateId, decisionKey.candidateId)
          : isNull(opportunityIdentityDecisionsTable.candidateId),
        eq(opportunityIdentityDecisionsTable.canonicalUrl, decisionKey.canonicalUrl),
        eq(opportunityIdentityDecisionsTable.decision, decisionKey.decision),
      ))
      .limit(1);
    if (existing) return existing;
  }
  const [decision] = await executor
    .insert(opportunityIdentityDecisionsTable)
    .values({
      id: randomUUID(),
      runId: input.runId ?? null,
      candidateId: input.candidateId ?? null,
      sourceKey: input.sourceKey ?? null,
      discoveryUrl: input.discoveryUrl ?? null,
      canonicalUrl: input.canonicalUrl,
      matchedOpportunityId: input.matchedOpportunityId ?? null,
      createdOpportunityId: input.createdOpportunityId ?? null,
      decision: input.decision,
      signals: input.signals ?? {},
      normalizedTitle: input.normalizedTitle ?? null,
      normalizedOrganizer: input.normalizedOrganizer ?? null,
      decidedBy: input.decidedBy ?? "rule",
      policyVersion: input.policyVersion ?? "identity-1",
      decidedAt: input.decidedAt ?? new Date(),
    })
    .returning();
  if (!decision) throw new Error("An identity decision could not be recorded.");
  return decision;
}

export async function sourceHasEvent(
  executor: ProvenanceExecutor,
  sourceId: string,
  eventType: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: sourceEventsTable.id })
    .from(sourceEventsTable)
    .where(and(eq(sourceEventsTable.sourceId, sourceId), eq(sourceEventsTable.eventType, eventType)))
    .limit(1);
  return Boolean(row);
}

export function isNearDuplicateFingerprint(left: string | null, right: string | null): boolean {
  return isNearDuplicate(
    { fingerprint: left, text: undefined },
    { fingerprint: right, text: undefined },
  );
}
