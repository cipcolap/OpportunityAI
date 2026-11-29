import { createInsertSchema } from "drizzle-zod";
import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  date,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { z } from "zod/v4";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
};

export const usersTable = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email"),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  ...timestamps,
});

export const userProfilesTable = pgTable(
  "user_profiles",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    age: integer("age"),
    dateOfBirth: date("date_of_birth"),
    citizenship: text("citizenship"),
    country: text("country").notNull(),
    graduationYear: integer("graduation_year"),
    educationLevel: text("education_level").notNull(),
    fields: text("fields").array().notNull().default([]),
    careerInterests: text("career_interests").array().notNull().default([]),
    skills: text("skills").array().notNull().default([]),
    languages: text("languages").array().notNull().default([]),
    languageProficiency: jsonb("language_proficiency").$type<Array<{ language: string; level: string }>>().notNull().default([]),
    goals: text("goals").array().notNull().default([]),
    preferredTypes: text("preferred_types").array().notNull().default([]),
    preferredCountries: text("preferred_countries").array().notNull().default([]),
    participationPreference: text("participation_preference").notNull().default("no_preference"),
    fundingPreference: text("funding_preference").notNull().default("no_preference"),
    budgetPreference: text("budget_preference").notNull(),
    deadlinePreference: text("deadline_preference"),
    timezone: text("timezone").notNull().default("Asia/Almaty"),
    ...timestamps,
  },
  (table) => [uniqueIndex("user_profiles_user_id_idx").on(table.userId)],
);

export const agentRunsTable = pgTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    goal: text("goal").notNull(),
    status: text("status").notNull(),
    providerStatus: text("provider_status").notNull(),
    providerMessage: text("provider_message"),
    filters: jsonb("filters").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    plannedQueries: jsonb("planned_queries").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    totalSources: integer("total_sources").notNull().default(0),
    completedSources: integer("completed_sources").notNull().default(0),
    failedSources: integer("failed_sources").notNull().default(0),
    discoveredCandidates: integer("discovered_candidates").notNull().default(0),
    persistedOpportunities: integer("persisted_opportunities").notNull().default(0),
    errorSummary: text("error_summary"),
    ...timestamps,
  },
  (table) => [
    index("agent_runs_user_id_idx").on(table.userId),
    index("agent_runs_status_idx").on(table.status),
    index("agent_runs_user_created_idx").on(table.userId, table.createdAt),
  ],
);

export const agentEventsTable = pgTable(
  "agent_events",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => agentRunsTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    status: text("status").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (table) => [index("agent_events_run_id_idx").on(table.runId)],
);

export const opportunitiesTable = pgTable(
  "opportunities",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    slug: text("slug").notNull(),
    type: text("type").notNull(),
    description: text("description").notNull(),
    organizerName: text("organizer_name").notNull(),
    organizerWebsite: text("organizer_website"),
    officialUrl: text("official_url").notNull(),
    applicationUrl: text("application_url"),
    countries: text("countries").array().notNull().default([]),
    fields: text("fields").array().notNull().default([]),
    languages: text("languages").array().notNull().default([]),
    ageMin: integer("age_min"),
    ageMax: integer("age_max"),
    deadline: timestamp("deadline", { withTimezone: true }),
    registrationOpenAt: timestamp("registration_open_at", { withTimezone: true }),
    programStartAt: timestamp("program_start_at", { withTimezone: true }),
    programEndAt: timestamp("program_end_at", { withTimezone: true }),
    expectedNextCycleAt: timestamp("expected_next_cycle_at", { withTimezone: true }),
    deadlineType: text("deadline_type").notNull(),
    costAmount: numeric("cost_amount", { precision: 12, scale: 2 }),
    costCurrency: text("cost_currency"),
    isFree: boolean("is_free"),
    fundingType: text("funding_type").notNull().default("unknown"),
    travelFunding: boolean("travel_funding"),
    accommodationFunding: boolean("accommodation_funding"),
    stipendAvailable: boolean("stipend_available"),
    applicationFeeAmount: numeric("application_fee_amount", { precision: 12, scale: 2 }),
    eligibilityModel: jsonb("eligibility_model").$type<{
      citizenship: string[] | null;
      residenceCountries: string[] | null;
      ageMin: number | null;
      ageMax: number | null;
      educationLevels: string[] | null;
      gradeLevels: string[] | null;
      enrollmentRequired: boolean | null;
      academicRequirements: string[] | null;
      languages: string[] | null;
      previousExperience: string[] | null;
      geographicRestrictions: string[] | null;
      participationModes: string[] | null;
      evidenceIds: string[];
    }>().notNull().default(sql`'{"evidenceIds":[]}'::jsonb`),
    eligibilityStatus: text("eligibility_status").notNull(),
    availabilityStatus: text("availability_status").notNull(),
    qualityStatus: text("quality_status").notNull().default("unreviewed"),
    qualityIssues: text("quality_issues").array().notNull().default([]),
    nextVerificationAt: timestamp("next_verification_at", { withTimezone: true }),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    provenanceStatus: text("provenance_status").notNull().default("discovery_only"),
    lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("opportunities_slug_idx").on(table.slug),
    index("opportunities_type_idx").on(table.type),
    index("opportunities_deadline_idx").on(table.deadline),
    index("opportunities_program_start_idx").on(table.programStartAt),
    index("opportunities_next_verification_idx").on(table.nextVerificationAt),
    index("opportunities_quality_status_idx").on(table.qualityStatus),
    index("opportunities_status_idx").on(table.availabilityStatus),
    index("opportunities_countries_idx").using("gin", table.countries),
    index("opportunities_fields_idx").using("gin", table.fields),
  ],
);

export const sourceDocumentsTable = pgTable(
  "source_documents",
  {
    id: text("id").primaryKey(),
    canonicalUrl: text("canonical_url").notNull(),
    contentHash: text("content_hash").notNull(),
    contentFingerprint: text("content_fingerprint"),
    copyClusterId: text("copy_cluster_id"),
    title: text("title").notNull(),
    domain: text("domain").notNull(),
    pageKind: text("page_kind"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    retrievedAt: timestamp("retrieved_at", { withTimezone: true }).notNull(),
    httpStatus: integer("http_status"),
    contentType: text("content_type"),
    etag: text("etag"),
    lastModified: text("last_modified"),
    contentLength: integer("content_length"),
    textExcerpt: text("text_excerpt"),
    extractionVersion: text("extraction_version"),
    publisherKey: text("publisher_key"),
    publisherName: text("publisher_name"),
    declaredOriginUrl: text("declared_origin_url"),
    declaredOriginPublisherKey: text("declared_origin_publisher_key"),
    cycleState: text("cycle_state"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("source_documents_url_hash_idx").on(table.canonicalUrl, table.contentHash),
    index("source_documents_url_retrieved_idx").on(table.canonicalUrl, table.retrievedAt),
    index("source_documents_content_hash_idx").on(table.contentHash),
    index("source_documents_fingerprint_idx").on(table.contentFingerprint),
    index("source_documents_copy_cluster_idx").on(table.copyClusterId),
    index("source_documents_domain_retrieved_idx").on(table.domain, table.retrievedAt),
    index("source_documents_cluster_publisher_idx").on(table.copyClusterId, table.publisherKey),
    index("source_documents_publisher_idx").on(table.publisherKey),
  ],
);

export const opportunitySourcesTable = pgTable(
  "opportunity_sources",
  {
    id: text("id").primaryKey(),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    title: text("title").notNull(),
    domain: text("domain"),
    sourceType: text("source_type").notNull(),
    sourceRole: text("source_role").notNull().default("discovery"),
    documentId: text("document_id").references(() => sourceDocumentsTable.id, { onDelete: "set null" }),
    authority: text("authority").notNull().default("unknown"),
    authorityReason: text("authority_reason"),
    independenceGroup: text("independence_group"),
    independenceStatus: text("independence_status").notNull().default("unknown"),
    independenceBasis: text("independence_basis"),
    reusePolicy: text("reuse_policy").notNull().default("quote_only"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastConfirmedAt: timestamp("last_confirmed_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    unavailableAt: timestamp("unavailable_at", { withTimezone: true }),
    unavailableReason: text("unavailable_reason"),
    roleReason: text("role_reason"),
    visibility: text("visibility").notNull().default("run_private"),
    retrievedAt: timestamp("retrieved_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    index("opportunity_sources_opportunity_id_idx").on(table.opportunityId),
    index("opportunity_sources_opportunity_visibility_idx").on(table.opportunityId, table.visibility),
    index("opportunity_sources_document_id_idx").on(table.documentId),
    uniqueIndex("opportunity_sources_opportunity_url_idx").on(table.opportunityId, table.url),
  ],
);

export const factClaimsTable = pgTable(
  "fact_claims",
  {
    id: text("id").primaryKey(),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    sourceId: text("source_id").notNull().references(() => opportunitySourcesTable.id, { onDelete: "cascade" }),
    documentId: text("document_id").notNull().references(() => sourceDocumentsTable.id, { onDelete: "restrict" }),
    factKey: text("fact_key").notNull(),
    originalValue: text("original_value"),
    valueText: text("value_text"),
    valueJson: jsonb("value_json").$type<unknown>(),
    normalizedValue: text("normalized_value"),
    valueHash: text("value_hash").generatedAlwaysAs(sql`md5(coalesce(normalized_value, ''))`),
    unit: text("unit"),
    currency: text("currency"),
    quote: text("quote"),
    locator: jsonb("locator").$type<Record<string, unknown>>(),
    confidence: numeric("confidence", { precision: 4, scale: 3 }).notNull(),
    claimStatus: text("claim_status").notNull(),
    extractionMethod: text("extraction_method").notNull(),
    extractorVersion: text("extractor_version").notNull(),
    extractionModel: text("extraction_model"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    extractedAt: timestamp("extracted_at", { withTimezone: true }).notNull(),
    lastConfirmedAt: timestamp("last_confirmed_at", { withTimezone: true }).notNull(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    supersededByClaimId: text("superseded_by_claim_id").references((): AnyPgColumn => factClaimsTable.id, { onDelete: "set null" }),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    rejectedBy: text("rejected_by"),
    rejectionReason: text("rejection_reason"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("fact_claims_document_source_fact_value_idx")
      .on(table.documentId, table.sourceId, table.factKey, table.valueHash)
      .where(sql`claim_status not in ('rejected', 'ambiguous')`),
    index("fact_claims_opportunity_fact_observed_idx").on(table.opportunityId, table.factKey, table.observedAt),
    index("fact_claims_source_fact_idx").on(table.sourceId, table.factKey),
    index("fact_claims_document_idx").on(table.documentId),
    index("fact_claims_superseded_idx").on(table.supersededAt),
    index("fact_claims_status_idx").on(table.claimStatus),
    index("fact_claims_value_hash_idx").on(table.valueHash),
    index("fact_claims_opportunity_fact_value_idx")
      .on(table.opportunityId, table.factKey, table.valueHash)
      .where(sql`superseded_at is null and claim_status in ('stated', 'derived')`),
  ],
);

export const sourceEventsTable = pgTable(
  "source_events",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id").notNull().references(() => opportunitySourcesTable.id, { onDelete: "cascade" }),
    documentId: text("document_id").references(() => sourceDocumentsTable.id, { onDelete: "set null" }),
    eventType: text("event_type").notNull(),
    roleBefore: text("role_before"),
    roleAfter: text("role_after"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("source_events_source_occurred_idx").on(table.sourceId, table.occurredAt),
    index("source_events_type_occurred_idx").on(table.eventType, table.occurredAt),
  ],
);

export const evidenceRecordsTable = pgTable(
  "evidence_records",
  {
    id: text("id").primaryKey(),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    sourceId: text("source_id").references(() => opportunitySourcesTable.id, { onDelete: "set null" }),
    documentId: text("document_id").references(() => sourceDocumentsTable.id, { onDelete: "set null" }),
    factClaimId: text("fact_claim_id").references(() => factClaimsTable.id, { onDelete: "set null" }),
    field: text("field").notNull(),
    value: text("value").notNull(),
    sourceUrl: text("source_url").notNull(),
    sourceTitle: text("source_title").notNull(),
    sourceType: text("source_type").notNull(),
    retrievedAt: timestamp("retrieved_at", { withTimezone: true }).notNull(),
    confidence: numeric("confidence", { precision: 4, scale: 3 }).notNull(),
    quote: text("quote"),
    evidenceStatus: text("evidence_status").notNull(),
    ...timestamps,
  },
  (table) => [
    index("evidence_records_opportunity_id_idx").on(table.opportunityId),
    index("evidence_records_source_url_idx").on(table.sourceUrl),
    index("evidence_records_source_id_idx").on(table.sourceId),
    index("evidence_records_fact_claim_id_idx").on(table.factClaimId),
  ],
);

export const opportunityRequirementsTable = pgTable(
  "opportunity_requirements",
  {
    id: text("id").primaryKey(),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    description: text("description").notNull(),
    isMandatory: boolean("is_mandatory").notNull().default(false),
    evidenceIds: text("evidence_ids").array().notNull().default([]),
    ...timestamps,
  },
  (table) => [index("opportunity_requirements_opportunity_id_idx").on(table.opportunityId)],
);

export const opportunityEligibilityTable = pgTable(
  "opportunity_eligibility",
  {
    id: text("id").primaryKey(),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    criterion: text("criterion").notNull(),
    status: text("status").notNull(),
    explanation: text("explanation").notNull(),
    evidenceIds: text("evidence_ids").array().notNull().default([]),
    ...timestamps,
  },
  (table) => [index("opportunity_eligibility_opportunity_id_idx").on(table.opportunityId)],
);

export const savedOpportunitiesTable = pgTable(
  "saved_opportunities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("saved_opportunities_user_opportunity_idx").on(table.userId, table.opportunityId),
    index("saved_opportunities_user_id_idx").on(table.userId),
  ],
);

export const matchResultsTable = pgTable(
  "match_results",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    score: integer("score"),
    scoreStatus: text("score_status").notNull(),
    matchedFactors: text("matched_factors").array().notNull().default([]),
    mismatchedFactors: text("mismatched_factors").array().notNull().default([]),
    unknownFactors: text("unknown_factors").array().notNull().default([]),
    blockers: text("blockers").array().notNull().default([]),
    explanations: text("explanations").array().notNull().default([]),
    evidenceIds: text("evidence_ids").array().notNull().default([]),
    ...timestamps,
  },
  (table) => [uniqueIndex("match_results_user_opportunity_idx").on(table.userId, table.opportunityId), index("match_results_user_id_idx").on(table.userId)],
);

export const applicationPlansTable = pgTable(
  "application_plans",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    status: text("status").notNull().default("interested"),
    notes: text("notes").notNull().default(""),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    interviewAt: timestamp("interview_at", { withTimezone: true }),
    result: text("result"),
    reminderAt: timestamp("reminder_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("application_plans_user_id_idx").on(table.userId),
    index("application_plans_user_status_idx").on(table.userId, table.status),
    uniqueIndex("application_plans_user_opportunity_idx").on(table.userId, table.opportunityId),
  ],
);

export const applicationStatusHistoryTable = pgTable(
  "application_status_history",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id").notNull().references(() => applicationPlansTable.id, { onDelete: "cascade" }),
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
    note: text("note").notNull().default(""),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("application_status_history_plan_changed_idx").on(table.planId, table.changedAt)],
);

export const applicationTasksTable = pgTable(
  "application_tasks",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id").notNull().references(() => applicationPlansTable.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").notNull(),
    status: text("status").notNull().default("todo"),
    priority: text("priority").notNull().default("medium"),
    dueDate: timestamp("due_date", { withTimezone: true }),
    suggested: boolean("suggested").notNull().default(false),
    sourceEvidenceIds: text("source_evidence_ids").array().notNull().default([]),
    ...timestamps,
  },
  (table) => [
    index("application_tasks_plan_id_idx").on(table.planId),
    index("application_tasks_plan_status_idx").on(table.planId, table.status),
    index("application_tasks_due_idx").on(table.dueDate),
  ],
);

export const applicationDocumentsTable = pgTable(
  "application_documents",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id").notNull().references(() => applicationPlansTable.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    completed: boolean("completed").notNull().default(false),
    required: boolean("required").notNull().default(true),
    custom: boolean("custom").notNull().default(false),
    dueDate: timestamp("due_date", { withTimezone: true }),
    sourceEvidenceIds: text("source_evidence_ids").array().notNull().default([]),
    ...timestamps,
  },
  (table) => [index("application_documents_plan_id_idx").on(table.planId)],
);

export const notificationPreferencesTable = pgTable(
  "notification_preferences",
  {
    userId: text("user_id").primaryKey().references(() => usersTable.id, { onDelete: "cascade" }),
    inAppEnabled: boolean("in_app_enabled").notNull().default(true),
    emailEnabled: boolean("email_enabled").notNull().default(false),
    frequency: text("frequency").notNull().default("daily"),
    deadlineReminderDays: integer("deadline_reminder_days").array().notNull().default(sql`ARRAY[7, 1]::integer[]`),
    categories: text("categories").array().notNull().default(sql`ARRAY['deadlines', 'applications', 'tasks', 'opportunities']::text[]`),
    timezone: text("timezone").notNull().default("Asia/Almaty"),
    locale: text("locale").notNull().default("en"),
    ...timestamps,
  },
);

export const notificationsTable = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    category: text("category").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    opportunityId: text("opportunity_id").references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    planId: text("plan_id").references(() => applicationPlansTable.id, { onDelete: "cascade" }),
    dedupeKey: text("dedupe_key").notNull(),
    status: text("status").notNull().default("pending"),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("notifications_user_dedupe_idx").on(table.userId, table.dedupeKey),
    index("notifications_user_created_idx").on(table.userId, table.createdAt),
    index("notifications_due_idx").on(table.status, table.scheduledFor),
  ],
);

export const notificationDeliveriesTable = pgTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    notificationId: text("notification_id").notNull().references(() => notificationsTable.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    providerMessageId: text("provider_message_id"),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("notification_deliveries_notification_channel_idx").on(table.notificationId, table.channel),
    index("notification_deliveries_status_idx").on(table.status),
    index("notification_deliveries_pending_due_idx")
      .on(table.status, table.nextAttemptAt, table.notificationId)
      .where(sql`status = 'pending'`),
  ],
);

export const researchJobsTable = pgTable(
  "research_jobs",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").references(() => agentRunsTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    sourceKey: text("source_key").notNull().default(""),
    status: text("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    lockedBy: text("locked_by"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("research_jobs_run_kind_source_idx").on(table.runId, table.kind, table.sourceKey),
    uniqueIndex("research_jobs_active_maintenance_idx")
      .on(table.sourceKey)
      .where(sql`run_id is null and kind = 'maintenance' and status in ('queued', 'processing')`),
    uniqueIndex("research_jobs_active_notification_idx")
      .on(table.sourceKey)
      .where(sql`run_id is null and kind = 'notification' and status in ('queued', 'processing')`),
    index("research_jobs_status_available_idx").on(table.status, table.availableAt),
    index("research_jobs_run_id_idx").on(table.runId),
  ],
);

export const sourceSyncAuditsTable = pgTable(
  "source_sync_audits",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id").unique().references(() => researchJobsTable.id, { onDelete: "set null" }),
    sourceKey: text("source_key").notNull(),
    status: text("status").notNull().default("scheduled"),
    triggerKind: text("trigger_kind").notNull().default("schedule"),
    attempts: integer("attempts").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    total: integer("total").notNull().default(0),
    inserted: integer("inserted").notNull().default(0),
    updated: integer("updated").notNull().default(0),
    skipped: integer("skipped").notNull().default(0),
    rejected: integer("rejected").notNull().default(0),
    matchedExisting: integer("matched_existing").notNull().default(0),
    protectedOfficial: integer("protected_official").notNull().default(0),
    publicSources: integer("public_sources").notNull().default(0),
    privateSources: integer("private_sources").notNull().default(0),
    error: text("error"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    ...timestamps,
  },
  (table) => [
    index("source_sync_audits_source_finished_idx").on(table.sourceKey, table.finishedAt),
    index("source_sync_audits_status_idx").on(table.status),
  ],
);

export const researchCandidatesTable = pgTable(
  "research_candidates",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => agentRunsTable.id, { onDelete: "cascade" }),
    sourceKey: text("source_key").notNull(),
    title: text("title").notNull(),
    snippet: text("snippet").notNull().default(""),
    discoveryUrl: text("discovery_url").notNull(),
    canonicalUrl: text("canonical_url").notNull(),
    domain: text("domain").notNull(),
    status: text("status").notNull().default("discovered"),
    dedupeDecision: text("dedupe_decision").notNull().default("distinct"),
    opportunityId: text("opportunity_id").references(() => opportunitiesTable.id, { onDelete: "set null" }),
    documentId: text("document_id").references(() => sourceDocumentsTable.id, { onDelete: "set null" }),
    extractionStatus: text("extraction_status").notNull().default("pending"),
    lastProcessedAt: timestamp("last_processed_at", { withTimezone: true }),
    rawMetadata: jsonb("raw_metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    discoveredAt: timestamp("discovered_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("research_candidates_run_canonical_idx").on(table.runId, table.canonicalUrl),
    index("research_candidates_run_id_idx").on(table.runId),
    index("research_candidates_opportunity_id_idx").on(table.opportunityId),
    index("research_candidates_document_id_idx").on(table.documentId),
  ],
);

export const candidateDiscoveriesTable = pgTable(
  "candidate_discoveries",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => agentRunsTable.id, { onDelete: "cascade" }),
    candidateId: text("candidate_id").references(() => researchCandidatesTable.id, { onDelete: "set null" }),
    sourceKey: text("source_key").notNull(),
    query: text("query"),
    discoveryUrl: text("discovery_url").notNull(),
    canonicalUrl: text("canonical_url").notNull(),
    rank: integer("rank"),
    snippet: text("snippet"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    rawMetadata: jsonb("raw_metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("candidate_discoveries_run_source_url_query_idx")
      .on(table.runId, table.sourceKey, table.canonicalUrl, sql`coalesce(${table.query}, '')`),
    index("candidate_discoveries_run_source_idx").on(table.runId, table.sourceKey),
    index("candidate_discoveries_candidate_idx").on(table.candidateId),
    index("candidate_discoveries_canonical_idx").on(table.canonicalUrl),
    index("candidate_discoveries_observed_idx").on(table.observedAt),
  ],
);

export const researchRunOpportunitiesTable = pgTable(
  "research_run_opportunities",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => agentRunsTable.id, { onDelete: "cascade" }),
    opportunityId: text("opportunity_id").notNull().references(() => opportunitiesTable.id, { onDelete: "cascade" }),
    sourceId: text("source_id").notNull().references(() => opportunitySourcesTable.id, { onDelete: "cascade" }),
    candidateId: text("candidate_id").references(() => researchCandidatesTable.id, { onDelete: "set null" }),
    discoveryId: text("discovery_id").references(() => candidateDiscoveriesTable.id, { onDelete: "set null" }),
    documentId: text("document_id").references(() => sourceDocumentsTable.id, { onDelete: "set null" }),
    sourceKey: text("source_key"),
    discoveryUrl: text("discovery_url").notNull(),
    retrievalMethod: text("retrieval_method").notNull().default("web_search"),
    discoveredAt: timestamp("discovered_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("research_run_opportunities_run_opportunity_source_idx").on(table.runId, table.opportunityId, table.sourceId),
    index("research_run_opportunities_run_id_idx").on(table.runId),
    index("research_run_opportunities_opportunity_id_idx").on(table.opportunityId),
    index("research_run_opportunities_candidate_id_idx").on(table.candidateId),
    index("research_run_opportunities_discovery_id_idx").on(table.discoveryId),
  ],
);

export const sourceRegistryTable = pgTable("source_registry", {
  sourceKey: text("source_key").primaryKey(),
  name: text("name").notNull(),
  sourceType: text("source_type").notNull(),
  baseUrl: text("base_url").notNull(),
  adapterKey: text("adapter_key").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  status: text("status").notNull().default("unknown"),
  capabilities: jsonb("capabilities").$type<Record<string, boolean>>().notNull().default(sql`'{}'::jsonb`),
  rateLimit: jsonb("rate_limit").$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
  timeoutMs: integer("timeout_ms").notNull().default(8000),
  termsStatus: text("terms_status").notNull().default("unknown"),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  lastError: text("last_error"),
  ...timestamps,
});

export const opportunityIdentityDecisionsTable = pgTable(
  "opportunity_identity_decisions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").references(() => agentRunsTable.id, { onDelete: "set null" }),
    candidateId: text("candidate_id").references(() => researchCandidatesTable.id, { onDelete: "set null" }),
    sourceKey: text("source_key"),
    discoveryUrl: text("discovery_url"),
    canonicalUrl: text("canonical_url").notNull(),
    matchedOpportunityId: text("matched_opportunity_id").references(() => opportunitiesTable.id, { onDelete: "set null" }),
    createdOpportunityId: text("created_opportunity_id").references(() => opportunitiesTable.id, { onDelete: "set null" }),
    decision: text("decision").notNull(),
    signals: jsonb("signals").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    normalizedTitle: text("normalized_title"),
    normalizedOrganizer: text("normalized_organizer"),
    decidedBy: text("decided_by").notNull(),
    policyVersion: text("policy_version").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("opportunity_identity_decisions_created_idx").on(table.createdOpportunityId),
    index("opportunity_identity_decisions_matched_idx").on(table.matchedOpportunityId),
    index("opportunity_identity_decisions_canonical_idx").on(table.canonicalUrl),
    index("opportunity_identity_decisions_decided_idx").on(table.decidedAt),
  ],
);

export const insertUserSchema = createInsertSchema(usersTable);
export const insertUserProfileSchema = createInsertSchema(userProfilesTable);
export const insertAgentRunSchema = createInsertSchema(agentRunsTable);
export const insertAgentEventSchema = createInsertSchema(agentEventsTable);
export const insertOpportunitySchema = createInsertSchema(opportunitiesTable);
export const insertOpportunitySourceSchema = createInsertSchema(opportunitySourcesTable);
export const insertEvidenceRecordSchema = createInsertSchema(evidenceRecordsTable);
export const insertOpportunityRequirementSchema = createInsertSchema(opportunityRequirementsTable);
export const insertOpportunityEligibilitySchema = createInsertSchema(opportunityEligibilityTable);
export const insertSavedOpportunitySchema = createInsertSchema(savedOpportunitiesTable);
export const insertMatchResultSchema = createInsertSchema(matchResultsTable);
export const insertApplicationPlanSchema = createInsertSchema(applicationPlansTable);
export const insertApplicationTaskSchema = createInsertSchema(applicationTasksTable);
export const insertApplicationStatusHistorySchema = createInsertSchema(applicationStatusHistoryTable);
export const insertApplicationDocumentSchema = createInsertSchema(applicationDocumentsTable);
export const insertNotificationPreferencesSchema = createInsertSchema(notificationPreferencesTable);
export const insertNotificationSchema = createInsertSchema(notificationsTable);
export const insertNotificationDeliverySchema = createInsertSchema(notificationDeliveriesTable);
export const insertResearchRunOpportunitySchema = createInsertSchema(researchRunOpportunitiesTable);
export const insertResearchJobSchema = createInsertSchema(researchJobsTable);
export const insertResearchCandidateSchema = createInsertSchema(researchCandidatesTable);
export const insertSourceRegistrySchema = createInsertSchema(sourceRegistryTable);

export type User = typeof usersTable.$inferSelect;
export type UserProfile = typeof userProfilesTable.$inferSelect;
export type AgentRun = typeof agentRunsTable.$inferSelect;
export type AgentEvent = typeof agentEventsTable.$inferSelect;
export type Opportunity = typeof opportunitiesTable.$inferSelect;
export type OpportunitySource = typeof opportunitySourcesTable.$inferSelect;
export type EvidenceRecord = typeof evidenceRecordsTable.$inferSelect;
export type OpportunityRequirement = typeof opportunityRequirementsTable.$inferSelect;
export type OpportunityEligibility = typeof opportunityEligibilityTable.$inferSelect;
export type SavedOpportunity = typeof savedOpportunitiesTable.$inferSelect;
export type MatchResult = typeof matchResultsTable.$inferSelect;
export type ApplicationPlan = typeof applicationPlansTable.$inferSelect;
export type ApplicationTask = typeof applicationTasksTable.$inferSelect;
export type ApplicationStatusHistory = typeof applicationStatusHistoryTable.$inferSelect;
export type ApplicationDocument = typeof applicationDocumentsTable.$inferSelect;
export type NotificationPreferences = typeof notificationPreferencesTable.$inferSelect;
export type Notification = typeof notificationsTable.$inferSelect;
export type NotificationDelivery = typeof notificationDeliveriesTable.$inferSelect;
export type ResearchRunOpportunity = typeof researchRunOpportunitiesTable.$inferSelect;
export type ResearchJob = typeof researchJobsTable.$inferSelect;
export type ResearchCandidate = typeof researchCandidatesTable.$inferSelect;
export type SourceRegistry = typeof sourceRegistryTable.$inferSelect;
export type SourceDocument = typeof sourceDocumentsTable.$inferSelect;
export type CandidateDiscovery = typeof candidateDiscoveriesTable.$inferSelect;
export type SourceEvent = typeof sourceEventsTable.$inferSelect;
export type FactClaim = typeof factClaimsTable.$inferSelect;
export type OpportunityIdentityDecision = typeof opportunityIdentityDecisionsTable.$inferSelect;

export const opportunityTypes = z.enum([
  "olympiad",
  "competition",
  "hackathon",
  "scholarship",
  "summer_school",
  "internship",
  "research_program",
  "grant",
  "volunteering",
  "fellowship",
  "other",
]);