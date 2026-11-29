import { and, asc, desc, eq, gt, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  agentRunsTable,
  evidenceRecordsTable,
  matchResultsTable,
  opportunitiesTable,
  opportunityEligibilityTable,
  opportunityRequirementsTable,
  opportunitySourcesTable,
  researchRunOpportunitiesTable,
  savedOpportunitiesTable,
  userProfilesTable,
  type MatchResult as MatchResultRow,
  type Opportunity,
  type UserProfile,
} from "@workspace/db";
import { db } from "@workspace/db";
import { randomUUID } from "node:crypto";
import {
  calculateEligibility,
  type EligibilityMatch,
  type EligibilityStatus,
} from "./eligibility.ts";
import {
  buildOpportunityDetails,
  OpportunityCatalogFilterError,
  parseOpportunityStatusFilter,
  type OpportunityStatusFilter,
} from "./opportunity-catalog.ts";
import { provenanceHardeningReady, provenanceSchemaReady } from "./provenance/repository.ts";
import {
  accessibleSourceCondition,
  contentSourceCondition,
  loadAccessibleSources,
  loadCardContentAccess,
  loadOperatorOrganizerNames,
  projectOpportunityEvidence,
  toEvidenceDto,
  type CardContentAccess,
} from "./provenance/read-model.ts";
import { logger } from "./logger.ts";
import { notifyNewMatching } from "./notifications.ts";

const ELIGIBILITY_STATUSES = new Set<EligibilityStatus>([
  "eligible",
  "potentially_eligible",
  "not_eligible",
  "insufficient_information",
]);
const CONSERVATIVE_MATCH_STATUSES = new Set<EligibilityStatus>([
  "eligible",
  "potentially_eligible",
]);

export function iso(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toProfileView(profile: UserProfile) {
  return {
    id: profile.id,
    displayName: profile.displayName,
    age: profile.age,
    dateOfBirth: profile.dateOfBirth,
    citizenship: profile.citizenship,
    country: profile.country,
    graduationYear: profile.graduationYear,
    educationLevel: profile.educationLevel,
    fields: profile.fields,
    careerInterests: profile.careerInterests,
    skills: profile.skills,
    languages: profile.languages,
    languageProficiency: profile.languageProficiency,
    goals: profile.goals,
    preferredTypes: profile.preferredTypes,
    preferredCountries: profile.preferredCountries,
    participationPreference: profile.participationPreference,
    fundingPreference: profile.fundingPreference,
    budgetPreference: profile.budgetPreference,
    deadlinePreference: profile.deadlinePreference,
    timezone: profile.timezone,
  };
}

export function toMatchResult(row: EligibilityMatch | MatchResultRow) {
  const status = "eligibility" in row
    ? row.eligibility
    : ELIGIBILITY_STATUSES.has(row.scoreStatus as EligibilityStatus)
      ? row.scoreStatus as EligibilityStatus
      : "insufficient_information";
  return {
    eligibility: status,
    score: null,
    scoreStatus: status,
    matchedFactors: row.matchedFactors,
    mismatchedFactors: row.mismatchedFactors,
    unknownFactors: row.unknownFactors,
    blockers: row.blockers,
    explanations: row.explanations,
    evidenceIds: row.evidenceIds,
  };
}

export function calculateMatch(profile: UserProfile | null, opportunity: Opportunity): EligibilityMatch {
  return calculateEligibility(profile, opportunity);
}

export async function calculateAndPersistMatch(userId: string, opportunityId: string): Promise<EligibilityMatch> {
  const persisted = await db.transaction(async (tx) => {
    const [profile] = await tx.select().from(userProfilesTable)
      .where(eq(userProfilesTable.userId, userId))
      .for("update");
    const [opportunity] = await tx.select().from(opportunitiesTable)
      .where(eq(opportunitiesTable.id, opportunityId))
      .for("update");
    if (!opportunity) throw new Error("Opportunity not found");
    const [existing] = await tx.select().from(matchResultsTable)
      .where(and(
        eq(matchResultsTable.userId, userId),
        eq(matchResultsTable.opportunityId, opportunity.id),
      ))
      .limit(1)
      .for("update");
    const match = calculateMatch(profile ?? null, opportunity);
    const now = new Date();
    const stored = {
      score: null,
      scoreStatus: match.scoreStatus,
      matchedFactors: match.matchedFactors,
      mismatchedFactors: match.mismatchedFactors,
      unknownFactors: match.unknownFactors,
      blockers: match.blockers,
      explanations: match.explanations,
      evidenceIds: match.evidenceIds,
      updatedAt: now,
    };
    await tx.insert(matchResultsTable).values({
      id: randomUUID(),
      userId,
      opportunityId: opportunity.id,
      ...stored,
    }).onConflictDoUpdate({
      target: [matchResultsTable.userId, matchResultsTable.opportunityId],
      set: stored,
    });
    const newConservativeMatch = CONSERVATIVE_MATCH_STATUSES.has(match.scoreStatus)
      && (!existing || !CONSERVATIVE_MATCH_STATUSES.has(existing.scoreStatus as EligibilityStatus));
    return {
      match,
      newMatchAt: newConservativeMatch ? now : null,
      newMatchVersion: newConservativeMatch
        ? `${existing?.id ?? "new"}:${existing?.scoreStatus ?? "none"}->${match.scoreStatus}:${now.toISOString()}`
        : null,
    };
  });

  if (persisted.newMatchAt && persisted.newMatchVersion) {
    try {
      await notifyNewMatching({
        opportunityId,
        userId,
        version: persisted.newMatchVersion,
        occurredAt: persisted.newMatchAt,
      });
    } catch (error) {
      logger.error({ err: error, userId, opportunityId }, "New matching notification failed");
    }
  }
  return persisted.match;
}

export async function getProfile(userId: string) {
  const [profile] = await db.select().from(userProfilesTable).where(eq(userProfilesTable.userId, userId));
  return profile ?? null;
}

export async function isSaved(userId: string, opportunityId: string) {
  const [row] = await db.select({ id: savedOpportunitiesTable.id }).from(savedOpportunitiesTable).where(and(eq(savedOpportunitiesTable.userId, userId), eq(savedOpportunitiesTable.opportunityId, opportunityId)));
  return Boolean(row);
}

function discoveredByUserSql(userId: string): SQL {
  return sql`exists (
    select 1
    from ${researchRunOpportunitiesTable}
    inner join ${agentRunsTable} on ${agentRunsTable.id} = ${researchRunOpportunitiesTable.runId}
    where ${researchRunOpportunitiesTable.opportunityId} = ${opportunitiesTable.id}
      and ${agentRunsTable.userId} = ${userId}
  )`;
}

function savedByUserSql(userId: string): SQL {
  return sql`exists (
    select 1
    from ${savedOpportunitiesTable}
    where ${savedOpportunitiesTable.opportunityId} = ${opportunitiesTable.id}
      and ${savedOpportunitiesTable.userId} = ${userId}
  )`;
}

/** A card enters the shared catalog only through a source the publication policy published. */
function sharedCatalogSql(): SQL {
  return sql`exists (
    select 1
    from ${opportunitySourcesTable}
    where ${opportunitySourcesTable.opportunityId} = ${opportunitiesTable.id}
      and ${opportunitySourcesTable.visibility} = 'public'
      and ${opportunitySourcesTable.isActive} = true
  )`;
}

/**
 * `catalogEligible` is false only while the 0003 visibility columns are absent;
 * without them there is no publication vocabulary, so the historical owner-only
 * rule applies.
 */
export function visibleOpportunityCondition(userId: string, catalogEligible: boolean) {
  const branches = [discoveredByUserSql(userId), savedByUserSql(userId)];
  if (catalogEligible) branches.push(sharedCatalogSql());
  return or(...branches)!;
}

/** Text a reader may match and read: their own runs and prose a published policy displays. */
function readableDescriptionEvidenceSql(userId: string, valueSearch: SQL, quoteSearch: SQL): SQL {
  return sql`exists (
    select 1
    from ${evidenceRecordsTable}
    inner join ${opportunitySourcesTable}
      on ${opportunitySourcesTable.id} = ${evidenceRecordsTable.sourceId}
     and ${opportunitySourcesTable.opportunityId} = ${evidenceRecordsTable.opportunityId}
    left join ${researchRunOpportunitiesTable}
      on ${researchRunOpportunitiesTable.sourceId} = ${opportunitySourcesTable.id}
     and ${researchRunOpportunitiesTable.opportunityId} = ${opportunitiesTable.id}
    left join ${agentRunsTable}
      on ${agentRunsTable.id} = ${researchRunOpportunitiesTable.runId}
    where ${evidenceRecordsTable.opportunityId} = ${opportunitiesTable.id}
      and ${evidenceRecordsTable.field} = 'description'
      and ${opportunitySourcesTable.isActive} = true
      and ${opportunitySourcesTable.reusePolicy} in ('excerpt', 'quote_only')
      and (
        (
          ${opportunitySourcesTable.visibility} = 'public'
          and ${opportunitySourcesTable.reusePolicy} = 'excerpt'
        )
        or ${agentRunsTable.userId} = ${userId}
      )
      and (
        (${opportunitySourcesTable.reusePolicy} = 'excerpt' and ((${valueSearch}) or (${quoteSearch})))
        or (${opportunitySourcesTable.reusePolicy} = 'quote_only' and (${quoteSearch}))
      )
  )`;
}

async function catalogEligibility(): Promise<boolean> {
  return provenanceSchemaReady(db);
}

export async function isOpportunityVisible(userId: string, opportunityId: string) {
  const catalogEligible = await catalogEligibility();
  const [row] = await db.select({ id: opportunitiesTable.id }).from(opportunitiesTable)
    .where(and(eq(opportunitiesTable.id, opportunityId), visibleOpportunityCondition(userId, catalogEligible)))
    .limit(1);
  return Boolean(row);
}

/**
 * The card's prose is an entitlement, not the row's stored text. Page text stays
 * on the card only for the run that ingested it or for a published `excerpt`
 * source; a `quote_only` card shows its stored quote and every other reader gets
 * attribution. Without the 0003 columns there is no policy vocabulary to apply,
 * so the historical row description is all there is.
 */
function cardDescription(opportunity: Opportunity, content: CardContentAccess | null): string {
  if (!content) return opportunity.description;
  return content.text || opportunity.title;
}

function toOpportunityView(
  opportunity: Opportunity,
  profile: UserProfile | null,
  saved: boolean,
  match: EligibilityMatch | MatchResultRow,
  content: CardContentAccess | null,
  organizerDisplayName: string | null,
) {
  return {
    id: opportunity.id,
    title: opportunity.title,
    slug: opportunity.slug,
    type: opportunity.type,
    description: cardDescription(opportunity, content),
    organizerName: organizerDisplayName ?? opportunity.organizerName,
    organizerWebsite: opportunity.organizerWebsite,
    officialUrl: opportunity.officialUrl,
    applicationUrl: opportunity.applicationUrl,
    countries: opportunity.countries,
    fields: opportunity.fields,
    languages: opportunity.languages,
    ageMin: opportunity.ageMin,
    ageMax: opportunity.ageMax,
    deadline: iso(opportunity.deadline),
    deadlineType: opportunity.deadlineType,
    registrationOpenAt: iso(opportunity.registrationOpenAt),
    programStartAt: iso(opportunity.programStartAt),
    programEndAt: iso(opportunity.programEndAt),
    expectedNextCycleAt: iso(opportunity.expectedNextCycleAt),
    costAmount: opportunity.costAmount == null ? null : Number(opportunity.costAmount),
    costCurrency: opportunity.costCurrency,
    isFree: opportunity.isFree,
    fundingType: opportunity.fundingType,
    travelFunding: opportunity.travelFunding,
    accommodationFunding: opportunity.accommodationFunding,
    stipendAvailable: opportunity.stipendAvailable,
    applicationFeeAmount: opportunity.applicationFeeAmount == null ? null : Number(opportunity.applicationFeeAmount),
    eligibilityStatus: opportunity.eligibilityStatus,
    availabilityStatus: opportunity.availabilityStatus,
    lastVerifiedAt: iso(opportunity.lastVerifiedAt),
    createdAt: iso(opportunity.createdAt),
    updatedAt: iso(opportunity.updatedAt),
    match: toMatchResult(match),
    isSaved: saved,
  };
}

export async function buildOpportunityViews(userId: string, rows: Opportunity[]) {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const catalogEligible = await catalogEligibility();
  const [profile, savedRows, persistedMatches, contentAccess, organizerNames] = await Promise.all([
    getProfile(userId),
    db.select({ opportunityId: savedOpportunitiesTable.opportunityId }).from(savedOpportunitiesTable)
      .where(and(eq(savedOpportunitiesTable.userId, userId), inArray(savedOpportunitiesTable.opportunityId, ids))),
    db.select().from(matchResultsTable)
      .where(and(eq(matchResultsTable.userId, userId), inArray(matchResultsTable.opportunityId, ids))),
    catalogEligible
      ? loadCardContentAccess(ids, userId)
      : Promise.resolve(new Map<string, CardContentAccess>()),
    catalogEligible
      ? loadOperatorOrganizerNames(ids)
      : Promise.resolve(new Map<string, string>()),
  ]);
  const savedIds = new Set(savedRows.map((row) => row.opportunityId));
  const persistedByOpportunity = new Map(persistedMatches.map((row) => [row.opportunityId, row]));
  return rows.map((opportunity) => {
    const persisted = persistedByOpportunity.get(opportunity.id);
    // A stored match is a snapshot. Never reuse it after profile or opportunity
    // changes, including source revocation, without recalculating from the
    // currently readable row.
    const persistedIsCurrent = persisted
      && ELIGIBILITY_STATUSES.has(persisted.scoreStatus as EligibilityStatus)
      && persisted.updatedAt >= opportunity.updatedAt
      && (!profile || persisted.updatedAt >= profile.updatedAt);
    return toOpportunityView(
      opportunity,
      profile,
      savedIds.has(opportunity.id),
      persistedIsCurrent ? persisted : calculateMatch(profile, opportunity),
      contentAccess.get(opportunity.id) ?? null,
      organizerNames.get(opportunity.id) ?? null,
    );
  });
}

export async function getOpportunityView(userId: string, opportunity: Opportunity) {
  const [view] = await buildOpportunityViews(userId, [opportunity]);
  return view!;
}

/**
 * The detail read model gates itself. A caller that has not proved visibility —
 * a route that forgot its pre-check, a script, or a later function that reuses
 * this one — gets `null` rather than an object, so a private opportunity's
 * sources, evidence, requirements and prose cannot be read through it directly.
 */
export async function getOpportunityDetail(
  userId: string,
  opportunity: Opportunity,
): Promise<OpportunityDetail | null> {
  if (!(await isOpportunityVisible(userId, opportunity.id))) return null;
  return composeOpportunityDetail(userId, opportunity);
}

type OpportunityDetail = Awaited<ReturnType<typeof composeOpportunityDetail>>;

async function composeOpportunityDetail(userId: string, opportunity: Opportunity) {
  const base = await getOpportunityView(userId, opportunity);
  // Visibility is resolved in SQL. Role alone is no longer a proxy for public
  // access because a run-owned discovery source can have any role.
  const provenanceReady = await provenanceSchemaReady(db);
  const hardeningReady = provenanceReady && await provenanceHardeningReady(db);

  const [sourceRows, requirements, eligibility] = await Promise.all([
    loadAccessibleSources(opportunity.id, userId, provenanceReady),
    db.select().from(opportunityRequirementsTable).where(eq(opportunityRequirementsTable.opportunityId, opportunity.id)),
    db.select().from(opportunityEligibilityTable).where(eq(opportunityEligibilityTable.opportunityId, opportunity.id)),
  ]);

  const referencedEvidenceIds = new Set<string>([
    ...requirements.flatMap((item) => item.evidenceIds),
    ...eligibility.flatMap((item) => item.evidenceIds),
  ]);

  let projection = await projectOpportunityEvidence({
    opportunityId: opportunity.id,
    userId,
    provenanceReady,
    hardeningReady,
    referencedEvidenceIds,
  });

  if (!projection.available) {
    // The provenance tables are absent, so the compatibility shape is the only
    // one available. Reuse and visibility still apply to what is readable here.
    const sourceIds = sourceRows.map((source) => source.id);
    const sourceUrls = [...new Set(sourceRows.map((source) => source.url))];
    const policyBySourceId = new Map<string, string>(sourceRows.map((source) => [source.id, source.reusePolicy]));
    const policyByUrl = new Map<string, string>();
    for (const source of sourceRows) {
      if (policyByUrl.get(source.url) !== "link_only") policyByUrl.set(source.url, source.reusePolicy);
    }
    const evidenceRows = sourceIds.length || sourceUrls.length
      ? await db.select().from(evidenceRecordsTable).where(and(
          eq(evidenceRecordsTable.opportunityId, opportunity.id),
          or(
            sourceIds.length ? inArray(evidenceRecordsTable.sourceId, sourceIds) : sql`false`,
            and(
              isNull(evidenceRecordsTable.sourceId),
              sourceUrls.length ? inArray(evidenceRecordsTable.sourceUrl, sourceUrls) : sql`false`,
            ),
          ),
        ))
      : [];
    const readable = evidenceRows.filter((item) => {
      const policy = item.sourceId
        ? policyBySourceId.get(item.sourceId) ?? "quote_only"
        : policyByUrl.get(item.sourceUrl) ?? "quote_only";
      return policy !== "link_only";
    });
    projection = {
      available: true,
      droppedEvidenceIds: [],
      evidence: readable.flatMap((item) => {
        const policy = item.sourceId
          ? policyBySourceId.get(item.sourceId) ?? "quote_only"
          : policyByUrl.get(item.sourceUrl) ?? "quote_only";
        if (policy === "quote_only" && !item.quote) return [];
        return [{
          id: item.id,
          field: item.field,
          value: policy === "quote_only" ? item.quote! : item.value,
          matchValue: item.value,
          sourceUrl: item.sourceUrl,
          sourceTitle: item.sourceTitle,
          sourceType: item.sourceType,
          retrievedAt: item.retrievedAt,
          confidence: Number(item.confidence),
          quote: item.quote,
          evidenceStatus: item.evidenceStatus,
          authority: "unknown" as const,
          corroborationCount: 0,
          lastConfirmedAt: null,
        }];
      }),
    };
  }

  const visibleEvidenceIds = new Set(projection.evidence.map((item) => item.id));
  const keepEvidenceIds = (ids: string[]) => ids.filter((id) => visibleEvidenceIds.has(id));
  const normalizeEvidenceText = (value: string) => value.trim().replace(/\s+/g, " ");
  const childFactKey = (prefix: string, value: string): string | null => {
    const key = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return key ? `${prefix}.${key}` : null;
  };
  const supportedEvidenceIds = (
    item: { evidenceIds: string[] },
    factKey: string | null,
    text: string,
  ): string[] => {
    const linked = keepEvidenceIds(item.evidenceIds);
    // A stale explicit link must not be replaced with support from a different
    // source. Newly projected child rows have no link yet, so bind those to an
    // accessible claim only when its value is the text stored on the row.
    if (linked.length || item.evidenceIds.length || !factKey) return linked;
    const normalizedText = normalizeEvidenceText(text);
    return projection.evidence
      .filter((item) => item.field === factKey && normalizeEvidenceText(item.matchValue) === normalizedText)
      .map((item) => item.id);
  };
  const requirementViews = requirements.flatMap((item) => {
    const evidenceIds = supportedEvidenceIds(item, childFactKey("requirements", item.label), item.description);
    return evidenceIds.length ? [{
      id: item.id,
      label: item.label,
      description: item.description,
      isMandatory: item.isMandatory,
      evidenceIds,
    }] : [];
  });
  const eligibilityViews = eligibility.flatMap((item) => {
    const evidenceIds = supportedEvidenceIds(item, childFactKey("eligibility", item.criterion), item.explanation);
    return evidenceIds.length ? [{
      criterion: item.criterion,
      status: item.status,
      explanation: item.explanation,
      evidenceIds,
    }] : [];
  });

  return {
    ...base,
    sources: sourceRows.map((source) => {
      let domain = source.domain;
      if (!domain) {
        try {
          domain = new URL(source.url).hostname;
        } catch {
          domain = "Unknown source host";
        }
      }
      return { id: source.id, url: source.url, title: source.title, domain, sourceType: source.sourceType, sourceRole: source.sourceRole, retrievedAt: iso(source.retrievedAt) };
    }),
    evidence: projection.evidence.map(toEvidenceDto),
    requirements: requirementViews,
    eligibility: eligibilityViews,
    details: buildOpportunityDetails(projection.evidence),
  };
}

export type OpportunityListInput = {
  q?: string;
  type?: string;
  status?: string;
  statuses?: string;
  source?: string;
  category?: string;
  upcoming?: boolean;
  historical?: boolean;
  savedOnly?: boolean;
  includeNonOpportunities?: boolean;
  sort?: "newest" | "deadline" | "recommended";
  limit: number;
  offset?: number;
};

const UPCOMING_STATUSES = ["OPENING_SOON", "UPCOMING_CYCLE"];
const HISTORICAL_STATUSES = ["CLOSED", "EXPIRED"];

function availabilityStatusCondition(statuses: OpportunityStatusFilter["availabilityStatuses"]): SQL | null {
  if (!statuses.length) return null;
  const values = [...new Set(statuses.flatMap((status) => status === "OPEN_NOW" ? [status, "open"] : [status]))];
  return inArray(sql`lower(${opportunitiesTable.availabilityStatus})`, values.map((value) => value.toLowerCase()));
}

function sourceCondition(userId: string, source: string): SQL {
  const sourceKey = source.trim().toLowerCase();
  if (!/^[a-z0-9_:-]{1,80}$/.test(sourceKey)) {
    throw new OpportunityCatalogFilterError("source must contain only lowercase letters, numbers, underscores, colons, or hyphens.");
  }
  const sourceIdentity = sourceKey === "jasa"
    ? sql`${opportunitySourcesTable.id} like 'jasa:source:%'`
    : sourceKey === "official"
      ? inArray(opportunitySourcesTable.authority, ["official_primary", "official_secondary"])
      : sql`exists (
          select 1
          from ${researchRunOpportunitiesTable}
          where ${researchRunOpportunitiesTable.sourceId} = ${opportunitySourcesTable.id}
            and ${researchRunOpportunitiesTable.opportunityId} = ${opportunitySourcesTable.opportunityId}
            and ${researchRunOpportunitiesTable.sourceKey} = ${sourceKey}
        )`;
  return sql`exists (
    select 1
    from ${opportunitySourcesTable}
    where ${opportunitySourcesTable.opportunityId} = ${opportunitiesTable.id}
      and ${opportunitySourcesTable.isActive} = true
      and ${accessibleSourceCondition(userId)}
      and (${sourceIdentity})
  )`;
}

function categoryCondition(userId: string, category: string): SQL {
  const value = category.trim().slice(0, 120);
  if (!value) return sql`true`;
  return sql`exists (
    select 1
    from ${evidenceRecordsTable}
    inner join ${opportunitySourcesTable}
      on ${opportunitySourcesTable.id} = ${evidenceRecordsTable.sourceId}
     and ${opportunitySourcesTable.opportunityId} = ${evidenceRecordsTable.opportunityId}
    where ${evidenceRecordsTable.opportunityId} = ${opportunitiesTable.id}
      and ${evidenceRecordsTable.field} = 'category'
      and lower(${evidenceRecordsTable.value}) = lower(${value})
      and ${contentSourceCondition(userId)}
  )`;
}

function opportunityListWhere(userId: string, input: OpportunityListInput, catalogEligible: boolean) {
  const conditions: SQL[] = [visibleOpportunityCondition(userId, catalogEligible)!];
  if (!input.includeNonOpportunities) {
    conditions.push(sql`lower(${opportunitiesTable.availabilityStatus}) <> 'not_an_opportunity'`);
  }
  if (input.upcoming && input.historical) {
    throw new OpportunityCatalogFilterError("upcoming and historical cannot be combined.");
  }
  if (input.type) conditions.push(eq(opportunitiesTable.type, input.type));
  const statusFilter = parseOpportunityStatusFilter(input.status, input.statuses);
  const availability = availabilityStatusCondition(statusFilter.availabilityStatuses);
  if (availability) conditions.push(availability);
  if (statusFilter.eligibilityStatuses.length) {
    conditions.push(inArray(sql`lower(${opportunitiesTable.eligibilityStatus})`, statusFilter.eligibilityStatuses));
  }
  if (input.upcoming) {
    conditions.push(inArray(sql`lower(${opportunitiesTable.availabilityStatus})`, UPCOMING_STATUSES.map((status) => status.toLowerCase())));
  }
  if (input.historical) {
    conditions.push(inArray(sql`lower(${opportunitiesTable.availabilityStatus})`, HISTORICAL_STATUSES.map((status) => status.toLowerCase())));
  }
  if (input.source) conditions.push(sourceCondition(userId, input.source));
  if (input.category) conditions.push(categoryCondition(userId, input.category));
  if (input.q) {
    const escaped = input.q.trim().slice(0, 200).replace(/[\\%_]/g, "\\$&");
    if (escaped) {
      const descriptionMatch = catalogEligible
        ? readableDescriptionEvidenceSql(
          userId,
          ilike(evidenceRecordsTable.value, `%${escaped}%`),
          ilike(evidenceRecordsTable.quote, `%${escaped}%`),
        )
        : and(
          ilike(opportunitiesTable.description, `%${escaped}%`),
          discoveredByUserSql(userId),
        );
      conditions.push(or(
        ilike(opportunitiesTable.title, `%${escaped}%`),
        descriptionMatch,
      )!);
    }
  }
  if (input.savedOnly) {
    conditions.push(inArray(opportunitiesTable.id, db.select({ opportunityId: savedOpportunitiesTable.opportunityId })
      .from(savedOpportunitiesTable)
      .where(eq(savedOpportunitiesTable.userId, userId))));
  }
  return and(...conditions)!;
}

function preferenceValue(value: string): string {
  return value.trim().toLowerCase().replace(/[_-]+/g, " ");
}

function textArrayOverlaps(column: AnyPgColumn, candidates: string[]): SQL {
  const normalized = [...new Set(candidates.map(preferenceValue).filter(Boolean))];
  if (!normalized.length) return sql`false`;
  const allowed = sql.join(normalized.map((value) => sql`${value}`), sql`, `);
  return sql`exists (
    select 1 from unnest(${column}) as item(value)
    where lower(replace(replace(item.value, '_', ' '), '-', ' ')) in (${allowed})
  )`;
}

function modelArrayHasValues(key: string): SQL {
  return sql`jsonb_typeof(${opportunitiesTable.eligibilityModel} -> ${key}) = 'array'
    and jsonb_array_length(${opportunitiesTable.eligibilityModel} -> ${key}) > 0`;
}

function modelArrayOverlaps(key: string, candidates: string[]): SQL {
  if (!candidates.length) return sql`false`;
  const normalized = [...new Set(candidates.map(preferenceValue))];
  const allowed = sql.join(normalized.map((value) => sql`${value}`), sql`, `);
  return sql`exists (
    select 1
    from jsonb_array_elements_text(
      case when jsonb_typeof(${opportunitiesTable.eligibilityModel} -> ${key}) = 'array'
        then ${opportunitiesTable.eligibilityModel} -> ${key}
        else '[]'::jsonb
      end
    ) as item(value)
    where lower(item.value) in (${allowed})
       or lower(item.value) in ('global', 'worldwide', 'any country', 'all countries')
  )`;
}

function recommendedOrder(profile: UserProfile | null, now: Date): SQL[] {
  if (!profile) return [desc(opportunitiesTable.updatedAt), desc(opportunitiesTable.id)];
  const age = profile.age;
  const ageMismatch = age == null ? sql`false` : sql`(
    (${opportunitiesTable.ageMin} is not null and ${age} < ${opportunitiesTable.ageMin})
    or (${opportunitiesTable.ageMax} is not null and ${age} > ${opportunitiesTable.ageMax})
  )`;
  const ageMatch = age == null ? sql`false` : sql`(
    (${opportunitiesTable.ageMin} is null or ${age} >= ${opportunitiesTable.ageMin})
    and (${opportunitiesTable.ageMax} is null or ${age} <= ${opportunitiesTable.ageMax})
    and (${opportunitiesTable.ageMin} is not null or ${opportunitiesTable.ageMax} is not null)
  )`;
  const citizenshipMismatch = profile.citizenship
    ? sql`${modelArrayHasValues("citizenship")} and not ${modelArrayOverlaps("citizenship", [profile.citizenship])}`
    : sql`false`;
  const residenceMismatch = profile.country
    ? sql`${modelArrayHasValues("residenceCountries")} and not ${modelArrayOverlaps("residenceCountries", [profile.country])}`
    : sql`false`;
  const schoolAliases = ["high school", "secondary school", "school", "highschool", "secondary education"];
  const universityAliases = ["undergraduate", "bachelor", "bachelors", "university student", "undergraduate student", "graduate", "master", "masters", "postgraduate", "phd", "doctoral", "doctorate"];
  const educationAliases = [profile.educationLevel, ...(schoolAliases.includes(preferenceValue(profile.educationLevel))
    ? schoolAliases
    : universityAliases.includes(preferenceValue(profile.educationLevel))
      ? [...universityAliases, "university", "college", "higher education"]
      : [])];
  const educationMismatch = sql`${modelArrayHasValues("educationLevels")}
    and not ${modelArrayOverlaps("educationLevels", educationAliases)}`;
  const enrollmentMismatch = schoolAliases.includes(preferenceValue(profile.educationLevel))
    ? sql`coalesce((${opportunitiesTable.eligibilityModel} ->> 'enrollmentRequired')::boolean, false) = true`
    : sql`false`;
  const gradeMismatch = !schoolAliases.includes(preferenceValue(profile.educationLevel))
    ? modelArrayHasValues("gradeLevels")
    : sql`false`;
  const hardMismatch = sql`(${ageMismatch}) or (${citizenshipMismatch}) or (${residenceMismatch})
    or (${educationMismatch}) or (${enrollmentMismatch}) or (${gradeMismatch})`;
  const knownMatch = sql`(${ageMatch})
    or (${modelArrayHasValues("citizenship")} and ${modelArrayOverlaps("citizenship", [profile.citizenship ?? ""])})
    or (${modelArrayHasValues("residenceCountries")} and ${modelArrayOverlaps("residenceCountries", [profile.country])})
    or (${modelArrayHasValues("educationLevels")} and ${modelArrayOverlaps("educationLevels", educationAliases)})
    or (coalesce((${opportunitiesTable.eligibilityModel} ->> 'enrollmentRequired')::boolean, false) = false
        and ${opportunitiesTable.eligibilityModel} ? 'enrollmentRequired')`;
  const eligibilityRank = sql<number>`case when ${hardMismatch} then 4 when ${knownMatch} then 0 else 2 end`;
  const preferenceTerms: SQL[] = [];
  if (profile.fields.length) preferenceTerms.push(sql`case when ${textArrayOverlaps(opportunitiesTable.fields, profile.fields)} then 20 else 0 end`);
  const careerInterests = [...new Set(profile.careerInterests.map(preferenceValue).filter(Boolean))];
  if (careerInterests.length) preferenceTerms.push(sql`case when ${textArrayOverlaps(opportunitiesTable.fields, careerInterests)} then 12 else 0 end`);
  const goals = [...new Set(profile.goals.map(preferenceValue).filter(Boolean))];
  if (goals.length) preferenceTerms.push(sql`case when ${textArrayOverlaps(opportunitiesTable.fields, goals)} then 8 else 0 end`);
  if (profile.preferredTypes.length) preferenceTerms.push(sql`case when lower(replace(replace(${opportunitiesTable.type}, '_', ' '), '-', ' ')) in (${sql.join(profile.preferredTypes.map((value) => sql`${preferenceValue(value)}`), sql`, `)}) then 10 else 0 end`);
  if (profile.preferredCountries.length) preferenceTerms.push(sql`case when ${textArrayOverlaps(opportunitiesTable.countries, profile.preferredCountries)} then 10 else 0 end`);
  if (profile.languages.length || profile.languageProficiency.length) {
    const languages = [...profile.languages, ...profile.languageProficiency.map((item) => item.language)];
    preferenceTerms.push(sql`case when ${textArrayOverlaps(opportunitiesTable.languages, languages)} then 5 else 0 end`);
  }
  if (preferenceValue(profile.budgetPreference) === "free only") {
    preferenceTerms.push(sql`case when ${opportunitiesTable.isFree} is true then 10 else 0 end`);
  }
  if (preferenceValue(profile.budgetPreference) === "paid preferred") {
    preferenceTerms.push(sql`case when ${opportunitiesTable.isFree} is false then 5 else 0 end`);
  }
  const fundingPreference = preferenceValue(profile.fundingPreference ?? "no_preference");
  if (fundingPreference !== "no_preference") {
    const fundingType = sql`lower(replace(replace(${opportunitiesTable.fundingType}, '_', ' '), '-', ' '))`;
    if (fundingPreference === "funding required") {
      preferenceTerms.push(sql`case when ${fundingType} in ('fully funded', 'partially funded', 'tuition free') then 12 else 0 end`);
    } else if (["fully funded", "partially funded", "tuition free", "paid"].includes(fundingPreference)) {
      preferenceTerms.push(sql`case when ${fundingType} = ${fundingPreference} then 15 else 0 end`);
    }
  }
  if (profile.participationPreference !== "no_preference") {
    preferenceTerms.push(sql`case when ${modelArrayOverlaps("participationModes", [profile.participationPreference])} then 5 else 0 end`);
  }
  const deadlineDays = preferenceValue(profile.deadlinePreference ?? "").match(/within\s+(30|90)\s+days/)?.[1];
  if (deadlineDays) {
    const until = new Date(now.getTime() + Number(deadlineDays) * 86_400_000);
    preferenceTerms.push(sql`case when ${opportunitiesTable.deadline} between ${now} and ${until} then 10 else 0 end`);
  }
  const preferenceRank = preferenceTerms.length
    ? sql<number>`${sql.join(preferenceTerms, sql` + `)}`
    : sql<number>`0`;
  return [
    eligibilityRank,
    desc(preferenceRank),
    sql`${opportunitiesTable.deadline} is null`,
    sql`${opportunitiesTable.deadline} asc nulls last`,
    desc(opportunitiesTable.updatedAt),
    desc(opportunitiesTable.id),
  ];
}

function opportunityOrder(input: OpportunityListInput, profile: UserProfile | null): SQL[] {
  if (input.sort === "recommended") return recommendedOrder(profile, new Date());
  if (input.sort === "deadline") {
    return [
      sql`${opportunitiesTable.deadline} is null`,
      sql`${opportunitiesTable.deadline} asc nulls last`,
      desc(opportunitiesTable.updatedAt),
      desc(opportunitiesTable.id),
    ];
  }
  return [desc(opportunitiesTable.updatedAt), desc(opportunitiesTable.id)];
}

export async function listOpportunityViews(userId: string, input: OpportunityListInput) {
  const catalogEligible = await catalogEligibility();
  const profile = input.sort === "recommended" ? await getProfile(userId) : null;
  const rows = await db.select().from(opportunitiesTable)
    .where(opportunityListWhere(userId, input, catalogEligible))
    .orderBy(...opportunityOrder(input, profile))
    .limit(input.limit)
    .offset(input.offset ?? 0);
  return buildOpportunityViews(userId, rows);
}

export async function countOpportunityViews(userId: string, input: OpportunityListInput) {
  const catalogEligible = await catalogEligibility();
  const [row] = await db.select({ value: sql<number>`count(*)::int` }).from(opportunitiesTable)
    .where(opportunityListWhere(userId, input, catalogEligible));
  return row?.value ?? 0;
}

export async function listUpcomingOpportunities(userId: string, limit: number) {
  const catalogEligible = await catalogEligibility();
  const rows = await db.select().from(opportunitiesTable)
    .where(and(
      visibleOpportunityCondition(userId, catalogEligible),
      sql`lower(${opportunitiesTable.availabilityStatus}) <> 'not_an_opportunity'`,
      isNotNull(opportunitiesTable.deadline),
      gt(opportunitiesTable.deadline, new Date()),
    ))
    .orderBy(asc(opportunitiesTable.deadline), asc(opportunitiesTable.id))
    .limit(limit);
  return buildOpportunityViews(userId, rows);
}

export async function countUpcomingOpportunities(userId: string) {
  const catalogEligible = await catalogEligibility();
  const [row] = await db.select({ value: sql<number>`count(*)::int` }).from(opportunitiesTable)
    .where(and(
      visibleOpportunityCondition(userId, catalogEligible),
      sql`lower(${opportunitiesTable.availabilityStatus}) <> 'not_an_opportunity'`,
      isNotNull(opportunitiesTable.deadline),
      gt(opportunitiesTable.deadline, new Date()),
    ));
  return row?.value ?? 0;
}

export { createPlan, getPlan } from "./application-workspace.ts";