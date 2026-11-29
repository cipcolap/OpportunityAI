import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  agentRunsTable,
  db,
  evidenceRecordsTable,
  opportunitiesTable,
  opportunitySourcesTable,
  researchRunOpportunitiesTable,
} from "@workspace/db";
import { canonicalizeSourceUrl } from "./research-source.ts";
import type { SourceCandidate } from "./sources/types.ts";

const ACTIVE_AVAILABILITY_STATUSES = ["OPEN_NOW", "ROLLING_ADMISSIONS", "OPENING_SOON"] as const;
const MAX_INTERNAL_RESULTS = 20;
const MAX_QUERIES = 8;
const MAX_QUERY_CHARS = 500;
const MAX_TOKENS_PER_QUERY = 8;
const JASA_SOURCE_PREFIX = "jasa:source:";
const JASA_CATALOG_URL = "https://www.jasa.dev/opportunities";
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it", "of", "on", "or",
  "the", "to", "with", "find", "looking", "opportunities", "opportunity", "program", "programs", "student",
  "students", "undergraduate", "graduate", "research", "scholarship", "fellowship", "internship",
]);

export type InternalCatalogSearchInput = {
  queries: string[];
  limit: number;
  userId?: string;
};

export type InternalCatalogRow = {
  opportunityId: string;
  title: string;
  organizerName: string;
  type: string;
  availabilityStatus: string;
  lastVerifiedAt: Date | null;
  sourceId: string;
  sourceUrl: string;
  sourceType: string;
  authority: string;
  reusePolicy: string;
  visibility: string;
  isActive: boolean;
};

function boundedLimit(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(MAX_INTERNAL_RESULTS, Math.floor(value))) : 5;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function queryTokens(query: string): string[] {
  const normalized = query
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!normalized) return [];
  return [...new Set(normalized.split(/\s+/).filter((token) => token.length >= 2 && !STOP_WORDS.has(token)))]
    .slice(0, MAX_TOKENS_PER_QUERY);
}

function normalizedQueries(queries: string[]): string[] {
  return [...new Set(queries
    .filter((query): query is string => typeof query === "string")
    .map((query) => query.replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_CHARS))
    .filter(Boolean))]
    .slice(0, MAX_QUERIES);
}

/**
 * Builds the public-catalog query without interpolating user text into SQL.
 * Description/category matching is restricted to evidence attached to the same
 * active public source; link-only sources contribute attribution, never prose.
 */
export function buildInternalCatalogQuery(
  input: InternalCatalogSearchInput,
  database: typeof db = db,
) {
  const queries = normalizedQueries(input.queries);
  const tokenGroups = queries.map(queryTokens).filter((tokens) => tokens.length > 0);
  const userId = typeof input.userId === "string" && input.userId.trim() ? input.userId.trim() : null;

  const catalogSource = database
    .select({
      opportunityId: opportunitySourcesTable.opportunityId,
      id: opportunitySourcesTable.id,
      url: opportunitySourcesTable.url,
      sourceType: opportunitySourcesTable.sourceType,
      authority: opportunitySourcesTable.authority,
      reusePolicy: opportunitySourcesTable.reusePolicy,
      visibility: opportunitySourcesTable.visibility,
      isActive: opportunitySourcesTable.isActive,
      sourcePriority: sql<number>`case when ${opportunitySourcesTable.id} like ${`${JASA_SOURCE_PREFIX}%`} then 1 else 0 end`.as("source_priority"),
      sourceRank: sql<number>`row_number() over (
        partition by ${opportunitySourcesTable.opportunityId}
        order by
          case when ${opportunitySourcesTable.id} like ${`${JASA_SOURCE_PREFIX}%`} then 0 else 1 end,
          ${opportunitySourcesTable.retrievedAt} desc nulls last,
          ${opportunitySourcesTable.id} asc
      )`.as("source_rank"),
    })
    .from(opportunitySourcesTable)
    .where(and(
      eq(opportunitySourcesTable.visibility, "public"),
      eq(opportunitySourcesTable.isActive, true),
    ))
    .as("internal_catalog_source");

  const sourceId = sql`${catalogSource.id}`;
  const reusePolicy = sql`${catalogSource.reusePolicy}`;

  const evidenceMatch = (fields: string[], pattern: string, descriptionPolicy = false): SQL => sql<boolean>`exists (
    select 1
    from ${evidenceRecordsTable}
    where ${evidenceRecordsTable.opportunityId} = ${opportunitiesTable.id}
      and ${evidenceRecordsTable.sourceId} = ${sourceId}
      and ${evidenceRecordsTable.field} in (${sql.join(fields.map((field) => sql`${field}`), sql`, `)})
      and ${
        descriptionPolicy
          ? or(
            and(
              eq(reusePolicy, "excerpt"),
              or(ilike(evidenceRecordsTable.value, pattern), ilike(evidenceRecordsTable.quote, pattern)),
            ),
            and(eq(reusePolicy, "quote_only"), ilike(evidenceRecordsTable.quote, pattern)),
          )!
          : or(
            ilike(evidenceRecordsTable.value, pattern),
            ilike(evidenceRecordsTable.quote, pattern),
          )!
      }
  )`;

  const tokenMatch = (token: string): SQL => {
    const pattern = `%${escapeLike(token)}%`;
    return or(
      ilike(opportunitiesTable.title, pattern),
      ilike(opportunitiesTable.organizerName, pattern),
      ilike(opportunitiesTable.type, pattern),
      ilike(catalogSource.id, pattern),
      ilike(catalogSource.url, pattern),
      evidenceMatch(["category", "subcategory", "opportunity_type"], pattern),
      evidenceMatch(["description"], pattern, true),
    )!;
  };

  const relevanceFor = (tokens: string[]): SQL => sql<number>`(${sql.join(tokens.map((token) =>
    sql<number>`case when ${tokenMatch(token)} then 1 else 0 end`,
  ), sql` + `)})`;
  const relevance = tokenGroups.length
    ? sql<number>`(${sql.join(tokenGroups.map(relevanceFor), sql` + `)})`
    : sql<number>`0`;
  const hasQueryTokens = tokenGroups.length > 0;
  const active = sql<boolean>`${opportunitiesTable.availabilityStatus} in (${sql.join(
    ACTIVE_AVAILABILITY_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  )})`;
  const history = userId
    ? sql<number>`case when exists (
      select 1
      from ${researchRunOpportunitiesTable}
      inner join ${agentRunsTable} on ${agentRunsTable.id} = ${researchRunOpportunitiesTable.runId}
      where ${researchRunOpportunitiesTable.opportunityId} = ${opportunitiesTable.id}
        and ${agentRunsTable.userId} = ${userId}
    ) then 1 else 0 end`
    : sql<number>`0`;
  const relevant = sql<boolean>`${relevance} > 0`;

  return database
    .select({
      opportunityId: opportunitiesTable.id,
      title: opportunitiesTable.title,
      organizerName: opportunitiesTable.organizerName,
      type: opportunitiesTable.type,
      availabilityStatus: opportunitiesTable.availabilityStatus,
      lastVerifiedAt: opportunitiesTable.lastVerifiedAt,
      sourceId: catalogSource.id,
      sourceUrl: catalogSource.url,
      sourceType: catalogSource.sourceType,
      authority: catalogSource.authority,
      reusePolicy: catalogSource.reusePolicy,
      visibility: catalogSource.visibility,
      isActive: catalogSource.isActive,
    })
    .from(opportunitiesTable)
    .innerJoin(catalogSource, and(
      eq(catalogSource.opportunityId, opportunitiesTable.id),
      eq(catalogSource.sourceRank, 1),
    ))
    .where(or(
      relevant,
      hasQueryTokens ? sql<boolean>`false` : or(active, sql<boolean>`${history} > 0`),
    ))
    .orderBy(
      desc(catalogSource.sourcePriority),
      ...(hasQueryTokens ? [desc(relevance)] : []),
      desc(active),
      ...(userId ? [desc(history)] : []),
      desc(opportunitiesTable.lastVerifiedAt),
      asc(opportunitiesTable.id),
    )
    .limit(boundedLimit(input.limit));
}

export function mapInternalCatalogRows(rows: InternalCatalogRow[]): SourceCandidate[] {
  const candidates: SourceCandidate[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    // Defense in depth for injected stores and future query changes.
    if (row.visibility !== "public" || row.isActive !== true) continue;
    const isJasa = row.sourceId.startsWith(JASA_SOURCE_PREFIX);
    let canonical: string;
    try {
      const archiveId = isJasa
        ? row.sourceId.slice(JASA_SOURCE_PREFIX.length) || row.opportunityId.replace(/^jasa:/, "")
        : null;
      canonical = canonicalizeSourceUrl(archiveId
        ? `${JASA_CATALOG_URL}?archive_id=${encodeURIComponent(archiveId)}`
        : row.sourceUrl);
    } catch {
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const sourceKey = isJasa ? "jasa" : "internal_catalog";
    candidates.push({
      title: row.title,
      url: canonical,
      snippet: `${row.organizerName} · ${row.type.replace(/[_-]+/g, " ")} · ${row.availabilityStatus.replace(/[_-]+/g, " ")}`,
      domain: new URL(canonical).hostname,
      sourceKey,
      rank: candidates.length + 1,
      rawMetadata: {
        internalCatalog: true,
        internalOpportunityId: row.opportunityId,
        internalSourceId: row.sourceId,
        provider: "internal_catalog",
        sourceKey,
        sourceProvider: isJasa ? "jasa" : row.sourceType,
        authority: row.authority,
        availabilityStatus: row.availabilityStatus,
        reusePolicy: row.reusePolicy,
        visibility: "public",
      },
    });
    if (candidates.length >= MAX_INTERNAL_RESULTS) break;
  }
  return candidates;
}

export async function searchInternalCatalog(
  input: InternalCatalogSearchInput,
  options: { database?: typeof db } = {},
): Promise<SourceCandidate[]> {
  const rows = await buildInternalCatalogQuery(input, options.database ?? db);
  return mapInternalCatalogRows(rows);
}
