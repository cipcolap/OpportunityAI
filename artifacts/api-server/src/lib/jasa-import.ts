import { and, eq, inArray, ne, notInArray, notLike, or, sql } from "drizzle-orm";
import {
  db,
  evidenceRecordsTable,
  opportunityEligibilityTable,
  opportunityIdentityDecisionsTable,
  opportunitiesTable,
  opportunityRequirementsTable,
  opportunitySourcesTable,
  sourceDocumentsTable,
  sourceEventsTable,
  type Opportunity,
} from "@workspace/db";
import {
  JASA_ARCHIVE_VERSION,
  JASA_CATALOG_URL,
  eligibleCountryList,
  jasaArchiveText,
  jasaCycle,
  jasaEvidenceValues,
  jasaIdentityMatches,
  jasaRecordIsCatalogVisible,
  jasaRecordIsExpired,
  normalizeJasaOrganizer,
  normalizeJasaTitle,
  prepareJasaArchive,
  type JasaArchiveField,
  type JasaArchiveRecord,
} from "./jasa-archive.ts";
import {
  evaluateSourcePublication,
  PUBLICATION_POLICY_VERSION,
  type OperatorCatalogGrant,
  type PublicationDecision,
} from "./provenance/publication.ts";
import { loadPublicationLock } from "./provenance/revocation.ts";
import { provenanceHardeningReady, provenanceSchemaReady } from "./provenance/repository.ts";
import { logger } from "./logger.ts";
import { notifyDeadlineChanged, notifyReopened } from "./notifications.ts";

export const JASA_AUTHORIZATION_DATE = "2026-11-28T00:00:00+05:00";

export type JasaImportReport = {
  total: number;
  inserted: number;
  updated: number;
  skipped: number;
  rejected: number;
  matchedExisting: number;
  protectedOfficial: number;
  publicSources: number;
  privateSources: number;
  unavailable: number;
  recovered: number;
  removalReconciliationSkipped: boolean;
  categories: Record<string, number>;
  statuses: Record<string, number>;
  rejections: { id: string | null; reason: string }[];
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

type ImportOptions = {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  assertWritable?: () => void;
  reconcileRemovals?: boolean;
};

function approved(env: NodeJS.ProcessEnv, key: string): boolean {
  return env[key]?.trim().toLowerCase() === "true";
}

export function jasaDisplayApproved(env: NodeJS.ProcessEnv = process.env): boolean {
  return approved(env, "JASA_DISPLAY_APPROVED");
}

export function jasaCatalogGrant(env: NodeJS.ProcessEnv = process.env): OperatorCatalogGrant | null {
  if (!jasaDisplayApproved(env)) return null;
  return {
    sourceKey: "jasa",
    scope: "ingest_and_display",
    authorized: true,
    approvedAt: env.JASA_AUTHORIZATION_DATE?.trim() || JASA_AUTHORIZATION_DATE,
  };
}

function evidenceId(record: JasaArchiveRecord, field: JasaArchiveField): string {
  return `jasa:evidence:${record.id}:${field}`;
}

function requirementId(record: JasaArchiveRecord, key: string): string {
  return `jasa:requirement:${record.id}:${key}`;
}

function eligibilityId(record: JasaArchiveRecord, key: string): string {
  return `jasa:eligibility:${record.id}:${key}`;
}

function opportunityValues(record: JasaArchiveRecord, slug: string, now: Date, id: string = record.opportunityId) {
  const cost = record.tuitionCost && /^(\d+(?:[.,]\d+)?)\s*(USD|EUR|KZT|₸|\$|€)?$/i.exec(record.tuitionCost);
  const currency = cost?.[2]?.toUpperCase();
  return {
    id,
    title: record.title,
    slug,
    type: record.type,
    description: record.description,
    organizerName: record.organizer || "Unknown organizer",
    organizerWebsite: record.officialWebsiteUrl,
    officialUrl: record.officialUrl,
    applicationUrl: record.applicationUrl,
    countries: eligibleCountryList(record.eligibleCountries),
    fields: [],
    languages: [],
    ageMin: record.minAge,
    ageMax: record.maxAge,
    deadline: record.deadline,
    deadlineType: record.deadline ? "exact" : "unknown",
    costAmount: cost ? String(Number(cost[1].replace(",", "."))) : null,
    costCurrency: currency === "$" ? "USD" : currency === "€" ? "EUR" : currency === "₸" ? "KZT" : currency ?? null,
    isFree: record.tuitionCost ? /^(free|no cost|бесплатн\w*)$/i.test(record.tuitionCost) : null,
    eligibilityStatus: "unverified",
    availabilityStatus: jasaRecordIsExpired(record, now) ? "EXPIRED" : record.status,
    lastVerifiedAt: record.verifiedAt,
    provenanceStatus: "third_party_supported",
    lastReconciledAt: record.verifiedAt,
  };
}

function sameValues(current: Opportunity, desired: ReturnType<typeof opportunityValues>): boolean {
  return current.title === desired.title
    && current.slug === desired.slug
    && current.type === desired.type
    && current.description === desired.description
    && current.organizerName === desired.organizerName
    && current.organizerWebsite === desired.organizerWebsite
    && current.officialUrl === desired.officialUrl
    && current.applicationUrl === desired.applicationUrl
    && JSON.stringify(current.countries) === JSON.stringify(desired.countries)
    && JSON.stringify(current.fields) === JSON.stringify(desired.fields)
    && JSON.stringify(current.languages) === JSON.stringify(desired.languages)
    && current.ageMin === desired.ageMin
    && current.ageMax === desired.ageMax
    && current.deadline?.getTime() === desired.deadline?.getTime()
    && current.deadlineType === desired.deadlineType
    && current.costAmount === desired.costAmount
    && current.costCurrency === desired.costCurrency
    && current.isFree === desired.isFree
    && current.eligibilityStatus === desired.eligibilityStatus
    && current.availabilityStatus === desired.availabilityStatus
    && current.lastVerifiedAt?.getTime() === desired.lastVerifiedAt.getTime()
    && current.provenanceStatus === desired.provenanceStatus;
}

async function hasOfficialProtection(tx: Transaction, opportunity: Opportunity): Promise<boolean> {
  if (opportunity.provenanceStatus === "official_supported") return true;
  const sources = await tx.select({ authority: opportunitySourcesTable.authority, isActive: opportunitySourcesTable.isActive })
    .from(opportunitySourcesTable)
    .where(eq(opportunitySourcesTable.opportunityId, opportunity.id));
  return sources.some((source) => source.isActive
    && (source.authority === "official_primary" || source.authority === "official_secondary"));
}

async function loadMatch(tx: Transaction, record: JasaArchiveRecord): Promise<{ opportunity: Opportunity | null; protectedOfficial: boolean }> {
  const [existingSource] = await tx.select({ opportunityId: opportunitySourcesTable.opportunityId })
    .from(opportunitySourcesTable)
    .where(eq(opportunitySourcesTable.id, `jasa:source:${record.id}`))
    .limit(1)
    .for("update");
  if (existingSource) {
    if (existingSource.opportunityId.startsWith("jasa:") && existingSource.opportunityId !== record.opportunityId) {
      throw Object.assign(new Error("The JASA source is attached to another archive record."), { code: "JASA_SOURCE_IDENTITY_CONFLICT" });
    }
    const [opportunity] = await tx.select().from(opportunitiesTable)
      .where(eq(opportunitiesTable.id, existingSource.opportunityId))
      .limit(1)
      .for("update");
    if (!opportunity) throw new Error("The JASA source has no opportunity.");
    return { opportunity, protectedOfficial: await hasOfficialProtection(tx, opportunity) };
  }

  const [stable] = await tx.select().from(opportunitiesTable)
    .where(eq(opportunitiesTable.id, record.opportunityId))
    .limit(1)
    .for("update");
  if (stable) return { opportunity: stable, protectedOfficial: await hasOfficialProtection(tx, stable) };

  const urls = [...new Set([
    record.canonicalUrl,
    record.officialWebsiteUrl,
    record.officialUrl,
  ].filter((value): value is string => Boolean(value)))];
  const organizer = normalizeJasaOrganizer(record.organizer);
  const sourceMatches = tx.select({ opportunityId: opportunitySourcesTable.opportunityId })
    .from(opportunitySourcesTable)
    .where(inArray(opportunitySourcesTable.url, urls));
  const candidates = await tx.select().from(opportunitiesTable)
    .where(and(
      notLike(opportunitiesTable.id, "jasa:%"),
      or(
        inArray(opportunitiesTable.officialUrl, urls),
        inArray(opportunitiesTable.id, sourceMatches),
        organizer ? inArray(opportunitiesTable.organizerWebsite, urls) : sql`false`,
        organizer ? inArray(sql`lower(${opportunitiesTable.organizerName})`, [record.organizer.toLowerCase()]) : sql`false`,
        and(
          normalizeJasaTitle(record.title) ? eq(sql`lower(${opportunitiesTable.title})`, record.title.toLowerCase()) : sql`false`,
          record.organizer ? eq(sql`lower(${opportunitiesTable.organizerName})`, record.organizer.toLowerCase()) : sql`false`,
        ),
      ),
    ))
    .limit(100)
    .for("update");
  const matched = candidates.find((candidate) => jasaIdentityMatches(record, candidate));
  if (!matched) return { opportunity: null, protectedOfficial: false };
  return { opportunity: matched, protectedOfficial: await hasOfficialProtection(tx, matched) };
}

function sourceValues(
  record: JasaArchiveRecord,
  opportunityId: string,
  documentId: string,
  reusePolicy: "excerpt" | "link_only",
  firstSeenAt: Date | null,
  url: string = record.referenceUrl ?? record.officialUrl,
) {
  return {
    opportunityId,
    url,
    title: `JASA archive · ${record.title}`,
    domain: new URL(url).hostname,
    sourceType: "catalog",
    sourceRole: "discovery",
    documentId,
    authority: "third_party_unverified" as const,
    authorityReason: "JASA operator-authorized archive; not organizer-owned evidence",
    independenceGroup: "jasa",
    independenceStatus: "unknown",
    independenceBasis: "single_operator_catalog",
    reusePolicy,
    firstSeenAt: firstSeenAt ?? record.verifiedAt,
    lastSeenAt: record.verifiedAt,
    lastConfirmedAt: record.verifiedAt,
    isActive: true,
    unavailableAt: null,
    unavailableReason: null,
    roleReason: "Operator-authorized JASA archive record",
    retrievedAt: record.verifiedAt,
  };
}

async function ensureDocument(tx: Transaction, record: JasaArchiveRecord, now: Date) {
  const id = `jasa:document:${record.id}:${record.contentHash.slice(0, 24)}`;
  const [existing] = await tx.select({ id: sourceDocumentsTable.id }).from(sourceDocumentsTable)
    .where(eq(sourceDocumentsTable.id, id)).limit(1);
  if (existing) return existing.id;
  const values = {
    id,
    canonicalUrl: "https://www.jasa.dev/opportunities",
    contentHash: record.contentHash,
    title: record.title,
    domain: "www.jasa.dev",
    pageKind: "directory",
    publishedAt: record.publishedAt,
    retrievedAt: record.verifiedAt,
    httpStatus: 200,
    contentType: "application/json",
    contentLength: Buffer.byteLength(jasaArchiveText(record), "utf8"),
    textExcerpt: jasaArchiveText(record).slice(0, 20_000),
    extractionVersion: JASA_ARCHIVE_VERSION,
    publisherKey: "jasa",
    publisherName: "JASA",
    declaredOriginUrl: record.referenceUrl,
    cycleState: jasaRecordIsCatalogVisible(record, now) ? "current" : "undated",
  };
  const [inserted] = await tx.insert(sourceDocumentsTable).values(values)
    .onConflictDoNothing({ target: [sourceDocumentsTable.canonicalUrl, sourceDocumentsTable.contentHash] })
    .returning({ id: sourceDocumentsTable.id });
  if (inserted) return inserted.id;
  const [conflict] = await tx.select({ id: sourceDocumentsTable.id }).from(sourceDocumentsTable)
    .where(and(
      eq(sourceDocumentsTable.canonicalUrl, values.canonicalUrl),
      eq(sourceDocumentsTable.contentHash, values.contentHash),
    )).limit(1);
  if (!conflict) throw new Error("JASA archive document could not be stored.");
  return conflict.id;
}

function kazakhstanStatus(value: string | null): string | null {
  if (!value) return null;
  if (/^YES\b/i.test(value)) return "eligible";
  if (/^NO\b/i.test(value)) return "not_eligible";
  if (/^CONDITIONAL\b/i.test(value)) return "conditional";
  return "unknown";
}

function requirementRows(record: JasaArchiveRecord) {
  const rows: { id: string; label: string; description: string; isMandatory: boolean; evidenceIds: string[] }[] = [];
  const add = (key: string, label: string, value: string | null, mandatory = false) => {
    if (!value) return;
    rows.push({
      id: requirementId(record, key),
      label,
      description: value,
      isMandatory: mandatory,
      evidenceIds: [evidenceId(record, key as JasaArchiveField)],
    });
  };
  add("eligibility_requirements", "Eligibility requirements", record.eligibilityRequirements, true);
  add("required_documents", "Required documents", record.requiredDocuments, true);
  add("application_procedure", "Application procedure", record.applicationProcedure, true);
  add("selection_criteria", "Selection criteria", record.selectionCriteria);
  return rows;
}

function eligibilityRows(record: JasaArchiveRecord) {
  const rows: { id: string; criterion: string; status: string; explanation: string; evidenceIds: string[] }[] = [];
  const add = (key: string, criterion: string, status: string, explanation: string, fields: JasaArchiveField[]) => {
    rows.push({ id: eligibilityId(record, key), criterion, status, explanation, evidenceIds: fields.map((field) => evidenceId(record, field)) });
  };
  if (record.eligibilityRequirements) {
    add("eligibility", "eligibility", "unverified", record.eligibilityRequirements, ["eligibility_requirements"]);
  }
  if (record.kazakhstanEligible) {
    add("kazakhstan_eligibility", "kazakhstan_eligibility", kazakhstanStatus(record.kazakhstanEligible) ?? "unknown", record.kazakhstanEligible, ["kazakhstan_eligible"]);
  }
  if (record.eligibleGradesLevels) {
    add("education_level", "education_level", "unverified", record.eligibleGradesLevels, ["eligible_grades_levels"]);
  }
  if (record.eligibleCountries) {
    add("eligible_countries", "eligible_countries", "unverified", record.eligibleCountries, ["eligible_countries"]);
  }
  if (record.minAge !== null || record.maxAge !== null) {
    const explanation = record.minAge !== null && record.maxAge !== null
      ? `Age ${record.minAge}–${record.maxAge}`
      : record.minAge !== null
        ? `Minimum age ${record.minAge}`
        : `Maximum age ${record.maxAge}`;
    const fields: JasaArchiveField[] = [];
    if (record.minAge !== null) fields.push("min_age");
    if (record.maxAge !== null) fields.push("max_age");
    add("age_range", "age_range", "unverified", explanation, fields);
  }
  return rows;
}

async function writeEvidence(
  tx: Transaction,
  record: JasaArchiveRecord,
  opportunityId: string,
  documentId: string,
  sourceId: string,
  sourceUrl: string,
) {
  const values = jasaEvidenceValues(record).map(({ field, value }) => ({
    id: evidenceId(record, field),
    opportunityId,
    sourceId,
    documentId,
    factClaimId: null,
    field,
    value,
    sourceUrl,
    sourceTitle: `JASA archive · ${record.title}`,
    sourceType: "catalog",
    retrievedAt: record.verifiedAt,
    confidence: "0.700",
    quote: value.slice(0, 2_000),
    evidenceStatus: "archive_recorded",
  }));
  if (values.length) {
    await tx.insert(evidenceRecordsTable).values(values).onConflictDoUpdate({
      target: evidenceRecordsTable.id,
      set: {
        opportunityId: sql`excluded.opportunity_id`,
        sourceId: sql`excluded.source_id`,
        documentId: sql`excluded.document_id`,
        value: sql`excluded.value`,
        sourceUrl: sql`excluded.source_url`,
        sourceTitle: sql`excluded.source_title`,
        retrievedAt: sql`excluded.retrieved_at`,
        quote: sql`excluded.quote`,
        updatedAt: new Date(),
      },
    });
    const fields = values.map((value) => value.field);
    await tx.delete(evidenceRecordsTable).where(and(
      eq(evidenceRecordsTable.opportunityId, opportunityId),
      sql`${evidenceRecordsTable.id} like ${`jasa:evidence:${record.id}:%`}`,
      notInArray(evidenceRecordsTable.field, fields),
    ));
  }

  const requirements = requirementRows(record);
  for (const row of requirements) {
    await tx.insert(opportunityRequirementsTable).values({ ...row, opportunityId })
      .onConflictDoUpdate({
        target: opportunityRequirementsTable.id,
        set: {
          opportunityId: sql`excluded.opportunity_id`,
          label: sql`excluded.label`,
          description: sql`excluded.description`,
          isMandatory: sql`excluded.is_mandatory`,
          evidenceIds: sql`excluded.evidence_ids`,
          updatedAt: new Date(),
        },
      });
  }
  const requirementIds = requirements.map((row) => row.id);
  await tx.delete(opportunityRequirementsTable).where(and(
    eq(opportunityRequirementsTable.opportunityId, opportunityId),
    sql`${opportunityRequirementsTable.id} like ${`jasa:requirement:${record.id}:%`}`,
    requirementIds.length ? notInArray(opportunityRequirementsTable.id, requirementIds) : sql`true`,
  ));

  const eligibility = eligibilityRows(record);
  for (const row of eligibility) {
    await tx.insert(opportunityEligibilityTable).values({ ...row, opportunityId })
      .onConflictDoUpdate({
        target: opportunityEligibilityTable.id,
        set: {
          opportunityId: sql`excluded.opportunity_id`,
          status: sql`excluded.status`,
          explanation: sql`excluded.explanation`,
          evidenceIds: sql`excluded.evidence_ids`,
          updatedAt: new Date(),
        },
      });
  }
  const eligibilityIds = eligibility.map((row) => row.id);
  await tx.delete(opportunityEligibilityTable).where(and(
    eq(opportunityEligibilityTable.opportunityId, opportunityId),
    sql`${opportunityEligibilityTable.id} like ${`jasa:eligibility:${record.id}:%`}`,
    eligibilityIds.length ? notInArray(opportunityEligibilityTable.id, eligibilityIds) : sql`true`,
  ));
}

async function recordIdentity(tx: Transaction, record: JasaArchiveRecord, opportunityId: string, decision: string, protectedOfficial: boolean) {
  const id = `jasa:identity:${record.id}:${record.contentHash.slice(0, 24)}`;
  await tx.insert(opportunityIdentityDecisionsTable).values({
    id,
    runId: null,
    candidateId: null,
    sourceKey: "jasa",
    discoveryUrl: record.referenceUrl,
    canonicalUrl: record.officialUrl,
    matchedOpportunityId: decision === "created_new" ? null : opportunityId,
    createdOpportunityId: decision === "created_new" ? opportunityId : null,
    decision,
    signals: {
      archiveId: record.id,
      dedupKey: record.dedupKey,
      contentHash: record.contentHash,
      cycle: jasaCycle(`${record.title} ${record.dedupKey}`),
      protectedOfficial,
    },
    normalizedTitle: normalizeJasaTitle(record.title),
    normalizedOrganizer: normalizeJasaOrganizer(record.organizer),
    decidedBy: "jasa-archive-import",
    policyVersion: JASA_ARCHIVE_VERSION,
    decidedAt: record.verifiedAt,
  }).onConflictDoNothing();
}

async function importRecord(
  record: JasaArchiveRecord,
  env: NodeJS.ProcessEnv,
  now: Date,
  assertWritable?: () => void,
) {
  return db.transaction(async (tx) => {
    assertWritable?.();
    const match = await loadMatch(tx, record);
    const existingOpportunity = match.opportunity;
    const opportunityId = existingOpportunity?.id ?? record.opportunityId;
    const slug = existingOpportunity?.slug ?? record.id;
    const desired = opportunityValues(record, slug, now, opportunityId);
    const documentId = await ensureDocument(tx, record, now);
    const sourceId = `jasa:source:${record.id}`;
    const [lockedSource] = await tx.select().from(opportunitySourcesTable)
      .where(eq(opportunitySourcesTable.id, sourceId)).limit(1).for("update");
    const currentSource = lockedSource ?? null;
    if (currentSource && currentSource.opportunityId !== opportunityId) {
      throw Object.assign(new Error("The JASA source is attached to a different opportunity."), { code: "JASA_SOURCE_OWNER_CONFLICT" });
    }

    const preferredUrl = record.referenceUrl ?? record.officialUrl;
    let sourceUrl = currentSource?.url ?? preferredUrl;
    if (!currentSource || currentSource.url !== preferredUrl) {
      const [collision] = await tx.select({ id: opportunitySourcesTable.id }).from(opportunitySourcesTable)
        .where(and(
          eq(opportunitySourcesTable.opportunityId, opportunityId),
          eq(opportunitySourcesTable.url, preferredUrl),
          currentSource ? ne(opportunitySourcesTable.id, sourceId) : sql`true`,
        )).limit(1).for("update");
      if (collision) {
        sourceUrl = `${JASA_CATALOG_URL}?archive_id=${encodeURIComponent(record.id)}`;
        const [archiveCollision] = await tx.select({ id: opportunitySourcesTable.id }).from(opportunitySourcesTable)
          .where(and(
            eq(opportunitySourcesTable.opportunityId, opportunityId),
            eq(opportunitySourcesTable.url, sourceUrl),
            currentSource ? ne(opportunitySourcesTable.id, sourceId) : sql`true`,
          )).limit(1).for("update");
        if (archiveCollision) {
          throw Object.assign(new Error("No unused JASA archive source URL is available."), { code: "JASA_SOURCE_URL_CONFLICT" });
        }
      }
    }

    const lock = currentSource ? await loadPublicationLock(tx, currentSource.id) : { revoked: false, event: null };
    const temporaryCatalogSuspension = lock.revoked
      && lock.event?.initiatedBy === "jasa-archive-import"
      && lock.event.eventId.startsWith("jasa:event:")
      && (lock.event.ruleId === "restricted_by_caller" || lock.event.ruleId === "operator_catalog_withdrawn");
    const desiredSource = sourceValues(
      record,
      opportunityId,
      documentId,
      match.protectedOfficial ? "link_only" : "excerpt",
      currentSource?.firstSeenAt ?? null,
      sourceUrl,
    );
    const displayApproved = jasaDisplayApproved(env);
    const catalogVisible = jasaRecordIsCatalogVisible(record, now) && displayApproved;
    const evaluated = evaluateSourcePublication({
      termsStatus: "allowed",
      reusePolicy: desiredSource.reusePolicy,
      authority: desiredSource.authority,
      currentCycle: "unknown",
      publishedAt: record.publishedAt,
      currentVisibility: currentSource?.visibility ?? "run_private",
      publisherTrust: null,
      revoked: lock.revoked && !temporaryCatalogSuspension,
      authorityRuleId: currentSource?.visibility === "public" ? "operator_authorized_catalog_published" : null,
      operatorCatalogGrant: jasaCatalogGrant(env),
    });
    const publication: PublicationDecision = catalogVisible
      ? evaluated
      : evaluated.ruleId === "revocation_in_force" || evaluated.ruleId === "operator_catalog_withdrawn"
        ? evaluated
        : {
          visibility: "run_private",
          ruleId: "restricted_by_caller",
          reason: jasaRecordIsExpired(record, now)
            ? "Expired or past-deadline JASA archive records are retained but not published."
            : "JASA display authorization is not in force or this record is outside the active catalog grant.",
          granted: false,
        };
    const sourceChanged = !currentSource
      || currentSource.opportunityId !== desiredSource.opportunityId
      || currentSource.documentId !== documentId
      || currentSource.visibility !== publication.visibility
      || currentSource.reusePolicy !== desiredSource.reusePolicy
      || currentSource.url !== desiredSource.url
      || currentSource.title !== desiredSource.title
      || currentSource.domain !== desiredSource.domain
      || currentSource.authority !== desiredSource.authority
      || currentSource.independenceStatus !== desiredSource.independenceStatus
      || currentSource.isActive !== desiredSource.isActive
      || currentSource.unavailableAt !== null
      || currentSource.unavailableReason !== null
      || currentSource.lastConfirmedAt?.getTime() !== desiredSource.lastConfirmedAt.getTime();
    const opportunityChanged = !existingOpportunity
      || (!match.protectedOfficial && !sameValues(existingOpportunity, desired));
    const changed = sourceChanged || opportunityChanged;

    assertWritable?.();
    if (!existingOpportunity) {
      await tx.insert(opportunitiesTable).values(desired).onConflictDoNothing({ target: opportunitiesTable.id });
    } else if (!match.protectedOfficial && opportunityChanged) {
      await tx.update(opportunitiesTable).set({ ...desired, updatedAt: now }).where(eq(opportunitiesTable.id, opportunityId));
    }

    if (!currentSource) {
      await tx.insert(opportunitySourcesTable).values({
        ...desiredSource,
        id: sourceId,
        visibility: publication.visibility,
      });
    } else if (sourceChanged) {
      await tx.update(opportunitySourcesTable).set({
        ...desiredSource,
        visibility: publication.visibility,
        updatedAt: now,
      }).where(eq(opportunitySourcesTable.id, currentSource.id));
    }

    if (changed) {
      await writeEvidence(tx, record, opportunityId, documentId, currentSource?.id ?? sourceId, sourceUrl);
      await tx.insert(sourceEventsTable).values({
        id: `jasa:event:${record.id}:${record.contentHash.slice(0, 24)}:retrieved`,
        sourceId: currentSource?.id ?? sourceId,
        documentId,
        eventType: "retrieved",
        details: {
          archiveId: record.id,
          archiveVersion: JASA_ARCHIVE_VERSION,
          contentHash: record.contentHash,
          applicationStatus: record.status,
          matchedExisting: Boolean(existingOpportunity),
          protectedOfficial: match.protectedOfficial,
        },
        occurredAt: record.verifiedAt,
      }).onConflictDoNothing();
      if (currentSource && currentSource.documentId !== documentId) {
        await tx.insert(sourceEventsTable).values({
          id: `jasa:event:${record.id}:${record.contentHash.slice(0, 24)}:content_changed`,
          sourceId: currentSource.id,
          documentId,
          eventType: "content_changed",
          details: {
            archiveId: record.id,
            previousDocumentId: currentSource.documentId,
            documentId,
            contentHash: record.contentHash,
          },
          occurredAt: record.verifiedAt,
        }).onConflictDoNothing();
      }
      if (currentSource && (!currentSource.isActive || currentSource.unavailableAt)) {
        await tx.insert(sourceEventsTable).values({
          id: `jasa:event:${record.id}:${record.contentHash.slice(0, 24)}:recovered:${currentSource.unavailableAt?.getTime() ?? 0}`,
          sourceId: currentSource.id,
          documentId,
          eventType: "recovered",
          details: {
            archiveId: record.id,
            unavailableAt: currentSource.unavailableAt,
            unavailableReason: currentSource.unavailableReason,
            contentHash: record.contentHash,
          },
          occurredAt: record.verifiedAt,
        }).onConflictDoNothing();
      }
      if (currentSource && currentSource.lastConfirmedAt?.getTime() !== record.verifiedAt.getTime()) {
        await tx.insert(sourceEventsTable).values({
          id: `jasa:event:${record.id}:${record.contentHash.slice(0, 24)}:reverified:${record.verifiedAt.getTime()}`,
          sourceId: currentSource.id,
          documentId,
          eventType: "reverified",
          details: { archiveId: record.id, contentHash: record.contentHash, verifiedAt: record.verifiedAt },
          occurredAt: record.verifiedAt,
        }).onConflictDoNothing();
      }
      if (!currentSource || currentSource.visibility !== publication.visibility) {
        await tx.insert(sourceEventsTable).values({
          id: `jasa:event:${record.id}:${record.contentHash.slice(0, 24)}:visibility:${currentSource?.visibility ?? "none"}:${publication.visibility}:${now.getTime()}`,
          sourceId: currentSource?.id ?? sourceId,
          documentId,
          eventType: "visibility_changed",
          details: {
            publicationAction: publication.visibility === "public"
              ? "granted"
              : publication.ruleId === "revocation_in_force"
                ? "revoked"
                : currentSource?.visibility === "public" ? "suspended" : "withheld",
            visibilityBefore: currentSource?.visibility ?? "run_private",
            visibilityAfter: publication.visibility,
            ruleId: publication.ruleId,
            reason: publication.reason,
            policy: PUBLICATION_POLICY_VERSION,
            initiatedBy: "jasa-archive-import",
            archiveId: record.id,
          },
          occurredAt: record.verifiedAt,
        }).onConflictDoNothing();
      }
    }

    await recordIdentity(
      tx,
      record,
      opportunityId,
      existingOpportunity ? (match.protectedOfficial ? "matched_protected_official" : "matched_existing") : "created_new",
      match.protectedOfficial,
    );
    const recovered = Boolean(currentSource && (!currentSource.isActive || currentSource.unavailableAt));
    const deadlineChanged = !match.protectedOfficial && existingOpportunity !== null && (
      existingOpportunity.deadline?.getTime() !== desired.deadline?.getTime()
      || existingOpportunity.deadlineType !== desired.deadlineType
    );
    const previousAvailability = existingOpportunity?.availabilityStatus.toUpperCase();
    const currentAvailability = desired.availabilityStatus.toUpperCase();
    const reopened = !match.protectedOfficial && existingOpportunity !== null
      && ((previousAvailability !== undefined && ["CLOSED", "EXPIRED"].includes(previousAvailability))
        || recovered)
      && ["OPEN_NOW", "ROLLING_ADMISSIONS", "OPENING_SOON", "OPEN"].includes(currentAvailability);
    const opportunityNotifications = deadlineChanged || reopened
      ? {
        deadlineChanged,
        reopened,
        occurredAt: now,
        version: `${record.contentHash}:${currentSource?.unavailableAt?.getTime() ?? "status"}`,
      }
      : null;
    return {
      outcome: !existingOpportunity ? "inserted" : changed ? "updated" : "skipped",
      matchedExisting: Boolean(existingOpportunity),
      protectedOfficial: match.protectedOfficial,
      visibility: publication.visibility,
      recovered,
      opportunityId,
      opportunityNotifications,
    } as const;
  });
}

async function reconcileMissingRecords(
  presentIds: Set<string>,
  now: Date,
  assertWritable?: () => void,
): Promise<number> {
  return db.transaction(async (tx) => {
    assertWritable?.();
    const missing = await tx.select({
      id: opportunitySourcesTable.id,
      opportunityId: opportunitySourcesTable.opportunityId,
      visibility: opportunitySourcesTable.visibility,
    }).from(opportunitySourcesTable).where(and(
      sql`${opportunitySourcesTable.id} like 'jasa:source:%'`,
      eq(opportunitySourcesTable.isActive, true),
      presentIds.size ? notInArray(opportunitySourcesTable.id, [...presentIds].map((id) => `jasa:source:${id}`)) : sql`true`,
    )).limit(1_000).for("update");
    for (const source of missing) {
      assertWritable?.();
      await tx.update(opportunitySourcesTable).set({
        isActive: false,
        visibility: "run_private",
        unavailableAt: now,
        unavailableReason: "The record is absent from the current authorized JASA archive.",
        updatedAt: now,
      }).where(eq(opportunitySourcesTable.id, source.id));
      if (source.opportunityId.startsWith("jasa:")) {
        const [opportunity] = await tx.select({ provenanceStatus: opportunitiesTable.provenanceStatus })
          .from(opportunitiesTable).where(eq(opportunitiesTable.id, source.opportunityId)).limit(1);
        if (opportunity?.provenanceStatus !== "official_supported") {
          await tx.update(opportunitiesTable).set({ availabilityStatus: "UNVERIFIED", updatedAt: now })
            .where(eq(opportunitiesTable.id, source.opportunityId));
        }
      }
      await tx.insert(sourceEventsTable).values({
        id: `jasa:event:${source.id}:unavailable:${now.getTime()}`,
        sourceId: source.id,
        eventType: "unavailable",
        details: {
          reason: "Record absent from the current authorized JASA archive.",
          visibilityBefore: source.visibility,
          visibilityAfter: "run_private",
        },
        occurredAt: now,
      });
      if (source.visibility === "public") {
        await tx.insert(sourceEventsTable).values({
          id: `jasa:event:${source.id}:unavailable-visibility:${now.getTime()}`,
          sourceId: source.id,
          eventType: "visibility_changed",
          details: {
            publicationAction: "revoked",
            visibilityBefore: "public",
            visibilityAfter: "run_private",
            ruleId: "source_unavailable",
            initiatedBy: "jasa-archive-import",
          },
          occurredAt: now,
        });
      }
    }
    return missing.length;
  });
}

export async function importJasaArchive(input: unknown, options: ImportOptions = {}): Promise<JasaImportReport> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  if (!approved(env, "JASA_INGESTION_APPROVED")) {
    throw new Error("JASA_INGESTION_APPROVED=true is required for the authorized archive import.");
  }
  if (!(await provenanceSchemaReady(db)) || !(await provenanceHardeningReady(db))) {
    throw new Error("The provenance schema migrations must be applied before importing JASA records.");
  }
  const prepared = prepareJasaArchive(input);
  const report: JasaImportReport = {
    total: prepared.records.length + prepared.rejected.length,
    inserted: 0,
    updated: 0,
    skipped: 0,
    rejected: prepared.rejected.length,
    matchedExisting: 0,
    protectedOfficial: 0,
    publicSources: 0,
    privateSources: 0,
    unavailable: 0,
    recovered: 0,
    removalReconciliationSkipped: false,
    categories: {},
    statuses: {},
    rejections: [...prepared.rejected],
  };
  for (const record of prepared.records) {
    report.categories[record.category] = (report.categories[record.category] ?? 0) + 1;
    report.statuses[record.status] = (report.statuses[record.status] ?? 0) + 1;
    options.assertWritable?.();
    try {
      const result = await importRecord(record, env, now, options.assertWritable);
      report[result.outcome] += 1;
      if (result.matchedExisting) report.matchedExisting += 1;
      if (result.protectedOfficial) report.protectedOfficial += 1;
      if (result.visibility === "public") report.publicSources += 1;
      else report.privateSources += 1;
      if (result.recovered) report.recovered += 1;
      const notification = result.opportunityNotifications;
      if (notification?.deadlineChanged) {
        try {
          await notifyDeadlineChanged({
            opportunityId: result.opportunityId,
            version: notification.version,
            occurredAt: notification.occurredAt,
          });
        } catch (error) {
          logger.error({ err: error, opportunityId: result.opportunityId }, "JASA deadline change notification failed");
        }
      }
      if (notification?.reopened) {
        try {
          await notifyReopened({
            opportunityId: result.opportunityId,
            version: notification.version,
            occurredAt: notification.occurredAt,
          });
        } catch (error) {
          logger.error({ err: error, opportunityId: result.opportunityId }, "JASA reopened opportunity notification failed");
        }
      }
    } catch (error) {
      options.assertWritable?.();
      report.rejected += 1;
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unknown";
      report.rejections.push({ id: record.id, reason: `Database write failed (${code}).` });
    }
  }
  const presentIds = new Set([
    ...prepared.records.map((record) => record.id),
    ...prepared.rejected.flatMap((rejection) => rejection.id ? [rejection.id] : []),
  ]);
  const canReconcileRemovals = options.reconcileRemovals !== false
    && prepared.records.length > 0
    && prepared.rejected.every((rejection) => rejection.id !== null);
  if (canReconcileRemovals) {
    report.unavailable = await reconcileMissingRecords(presentIds, now, options.assertWritable);
  } else {
    report.removalReconciliationSkipped = true;
  }
  return report;
}
