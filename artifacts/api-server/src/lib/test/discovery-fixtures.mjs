import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { declaringPageHtml } from "./publication-fixture.mjs";

export const PUBLISHER = "Example Foundation";
export const NOW = new Date();
/** A date the fixture pages declare for themselves; always in the past. */
export const DECLARED_PUBLISHED_AT = new Date(NOW.getTime() - 60 * 86_400_000);

const PUBLISHER_TRUST_ENV = "APPROVED_PUBLISHER_DOMAINS";
const PUBLISHER_ALIAS_ENV = "APPROVED_PUBLISHER_ALIASES";
const PAGE_OWNERSHIP_ENV = "APPROVED_PAGE_OWNERSHIP_CONFIRMATIONS";
/** The host every fixture page is served from, and the subject of its approval record. */
export const PUBLISHER_HOST = "example.org";
/**
 * A host-only approval: the operator vouched for the host, whatever publisher the
 * page binds to it. Page-side preconditions still have to be met on their own, so
 * a silent page on this host fails on authority rather than on trust.
 */
export const FIXTURE_PUBLISHER_APPROVAL = PUBLISHER_HOST;
/** The stricter record, naming the one organizer the host was verified for. */
export const FIXTURE_PUBLISHER_APPROVAL_FOR_ORGANIZER = `${PUBLISHER_HOST}=${PUBLISHER}`;

/**
 * Nothing is published until an operator has approved the publisher's host, so a
 * fixture that expects a grant names its approval here rather than letting a page
 * vouch for itself. Returns the restore function for the caller's `finally`.
 */
export function setApprovedPublisherDomains(value) {
  const previous = process.env[PUBLISHER_TRUST_ENV];
  if (value) process.env[PUBLISHER_TRUST_ENV] = value;
  else delete process.env[PUBLISHER_TRUST_ENV];
  return () => {
    if (previous === undefined) delete process.env[PUBLISHER_TRUST_ENV];
    else process.env[PUBLISHER_TRUST_ENV] = previous;
  };
}

/**
 * The alias list is a second, narrower operator record: it never approves a host
 * on its own and only applies to a host the list above already carries, so a
 * fixture that expects an alias to decide sets it here rather than adding a
 * record to the host allowlist.
 */
export function setApprovedPublisherAliases(value) {
  const previous = process.env[PUBLISHER_ALIAS_ENV];
  if (value) process.env[PUBLISHER_ALIAS_ENV] = value;
  else delete process.env[PUBLISHER_ALIAS_ENV];
  return () => {
    if (previous === undefined) delete process.env[PUBLISHER_ALIAS_ENV];
    else process.env[PUBLISHER_ALIAS_ENV] = previous;
  };
}

/**
 * The third operator record: a confirmation that one exact page belongs to the
 * organizer its host record names. It answers ownership only, so a fixture that
 * expects a page to be published still has to meet every other precondition, and
 * a fixture that withdraws it sets this to null rather than touching the host
 * allowlist or the alias list.
 */
export function setApprovedPageOwnership(value) {
  const previous = process.env[PAGE_OWNERSHIP_ENV];
  if (value) process.env[PAGE_OWNERSHIP_ENV] = value;
  else delete process.env[PAGE_OWNERSHIP_ENV];
  return () => {
    if (previous === undefined) delete process.env[PAGE_OWNERSHIP_ENV];
    else process.env[PAGE_OWNERSHIP_ENV] = previous;
  };
}

/**
 * One ingestion, shaped exactly like the adapter and the worker produce it: the
 * page's own publication metadata is read out of real markup by the real
 * extractor, then handed to `persistSourcePage` with the Source Registry terms
 * status the caller asks for. Fixtures therefore never assert a visibility by
 * writing it — the central policy decides it.
 */
export async function ingest(m, runId, input) {
  const html = input.html ?? declaringPageHtml({
    url: input.url,
    publisher: PUBLISHER,
    publishedAt: input.publishedAt ?? null,
    title: input.title,
    text: input.text,
  });
  const publication = m.extractPagePublicationSignals({
    html,
    host: new URL(input.url).hostname,
    canonicalUrl: m.canonicalizeSourceUrl(input.url),
    now: input.retrievedAt ?? NOW,
  });
  const page = {
    finalUrl: input.url,
    title: input.title,
    domain: new URL(input.url).hostname,
    retrievedAt: input.retrievedAt ?? NOW,
    textContent: input.text,
    links: input.links ?? [],
    publication,
    publishedAt: publication.publishedAt,
    publisherName: publication.declaredPublisher,
    httpStatus: 200,
    contentType: "text/html",
  };
  const candidate = m.normalizeCandidate({
    title: input.title,
    url: input.url,
    snippet: `PROVIDER_SNIPPET_${input.suffix}`,
    domain: new URL(input.url).hostname,
    sourceKey: input.sourceKey ?? "tavily",
    query: `PRIVATE_QUERY_${input.suffix}`,
    rank: 1,
    rawMetadata: { retrievalMethod: "web_search" },
  });
  const { row, discovery } = await m.ensureCandidate(runId, candidate, undefined, {
    provenanceReady: true,
    observedAt: input.retrievedAt ?? NOW,
  });
  const restoreApproval = input.approvedPublishers === undefined
    ? null
    : setApprovedPublisherDomains(input.approvedPublishers);
  let bundle;
  try {
    bundle = await m.persistSourcePage({
      runId,
      candidate,
      page,
      classification: "opportunity",
      candidateId: row.id,
      discoveryId: discovery?.id ?? null,
      sourceKey: input.sourceKey ?? "tavily",
      provenance: {
        termsStatus: input.termsStatus ?? null,
        ...(input.reusePolicy ? { reusePolicy: input.reusePolicy } : {}),
        ...(input.provenanceExtra ?? {}),
      },
    });
  } finally {
    restoreApproval?.();
  }
  return { bundle, page, html, candidateRow: row, discovery };
}

/** Page prose long enough that its first 480 characters and its full 1.200 are different texts. */
export function programText(title, suffix, extra = []) {
  const year = NOW.getUTCFullYear() + 1;
  return [
    `${title}.`,
    `The ${year} cohort is open to applicants.`,
    `Applications close on 30 September ${year}.`,
    ...extra,
    "The programme supports climate research with partner institutions across several regions.".repeat(6),
    `PROSE_MARKER_${suffix} appears only well past the first four hundred and eighty characters.`,
  ].join(" ");
}

export async function seedUser(m, label, suffix) {
  const userId = `vis_${label}_${suffix}`;
  await m.db.insert(m.usersTable).values({ id: userId });
  return userId;
}

export async function makeRun(m, userId, goal) {
  const runId = randomUUID();
  await m.db.insert(m.agentRunsTable).values({
    id: runId, userId, goal, status: "running", providerStatus: "available",
  });
  return runId;
}

export async function visibilityEvents(m, sourceId) {
  return m.db
    .select()
    .from(m.sourceEventsTable)
    .where(and(
      eq(m.sourceEventsTable.sourceId, sourceId),
      eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
}

/** Every audited publication change for one source: grants, revocations, re-approvals. */
export async function publicationEvents(m, sourceId) {
  return m.db
    .select()
    .from(m.sourceEventsTable)
    .where(and(
      eq(m.sourceEventsTable.sourceId, sourceId),
      inArray(m.sourceEventsTable.eventType, [
        "visibility_changed",
        "publication_revoked",
        "publication_reapproved",
      ]),
    ))
    .orderBy(m.sourceEventsTable.occurredAt, m.sourceEventsTable.createdAt);
}

export async function opportunityRow(m, opportunityId) {
  const [row] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
  return row;
}

/** Removes only records the run created, preserving opportunities it merely deduplicated. */
export async function cleanupRun(m, { runId, userIds = [] }) {
  const created = await m.db.select({
    opportunityId: m.opportunityIdentityDecisionsTable.createdOpportunityId,
  }).from(m.opportunityIdentityDecisionsTable)
    .where(and(
      eq(m.opportunityIdentityDecisionsTable.runId, runId),
      isNotNull(m.opportunityIdentityDecisionsTable.createdOpportunityId),
    ));
  const opportunityIds = [...new Set(created.map((row) => row.opportunityId).filter(Boolean))];
  let documentIds = [];
  if (opportunityIds.length) {
    const candidates = await m.db.select({ documentId: m.researchCandidatesTable.documentId })
      .from(m.researchCandidatesTable)
      .where(and(
        eq(m.researchCandidatesTable.runId, runId),
        inArray(m.researchCandidatesTable.opportunityId, opportunityIds),
      ));
    documentIds = [...new Set(candidates.map((row) => row.documentId).filter(Boolean))];
  }
  await cleanup(m, { runIds: [runId], userIds, opportunityIds, documentIds });
}

/** Removes exactly the rows a fixture created, so the shared test schema stays clean. */
export async function cleanup(m, fixture) {
  const {
    db, opportunitySourcesTable, sourceEventsTable, factClaimsTable, evidenceRecordsTable,
    researchRunOpportunitiesTable, opportunityIdentityDecisionsTable, sourceDocumentsTable,
    researchCandidatesTable, candidateDiscoveriesTable, researchJobsTable, agentRunsTable,
    savedOpportunitiesTable, applicationPlansTable, applicationTasksTable,
    opportunityRequirementsTable, opportunityEligibilityTable, opportunitiesTable, usersTable,
    agentEventsTable,
  } = m;
  const {
    opportunityIds = [], runIds = [], userIds = [], documentUrls = [], documentIds = [], sourceIds = [],
  } = fixture;
  if (opportunityIds.length) {
    const linkedSourceIds = db.select({ id: opportunitySourcesTable.id }).from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, opportunityIds));
    await db.delete(sourceEventsTable).where(inArray(sourceEventsTable.sourceId, linkedSourceIds));
    await db.delete(factClaimsTable).where(inArray(factClaimsTable.opportunityId, opportunityIds));
    await db.delete(evidenceRecordsTable).where(inArray(evidenceRecordsTable.opportunityId, opportunityIds));
    await db.delete(researchRunOpportunitiesTable).where(inArray(researchRunOpportunitiesTable.opportunityId, opportunityIds));
    // A `linked_exact_identity` row names the opportunity it matched, not one it
    // created, so deleting only the created half leaves the audit row orphaned by
    // the foreign keys' `set null` once the opportunity is gone.
    await db.delete(opportunityIdentityDecisionsTable).where(or(
      inArray(opportunityIdentityDecisionsTable.createdOpportunityId, opportunityIds),
      inArray(opportunityIdentityDecisionsTable.matchedOpportunityId, opportunityIds),
    ));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.opportunityId, opportunityIds));
    await db.delete(opportunityRequirementsTable).where(inArray(opportunityRequirementsTable.opportunityId, opportunityIds));
    await db.delete(opportunityEligibilityTable).where(inArray(opportunityEligibilityTable.opportunityId, opportunityIds));
    await db.delete(savedOpportunitiesTable).where(inArray(savedOpportunitiesTable.opportunityId, opportunityIds));
    const planIds = db.select({ id: applicationPlansTable.id }).from(applicationPlansTable)
      .where(inArray(applicationPlansTable.opportunityId, opportunityIds));
    await db.delete(applicationTasksTable).where(inArray(applicationTasksTable.planId, planIds));
    await db.delete(applicationPlansTable).where(inArray(applicationPlansTable.opportunityId, opportunityIds));
    await db.delete(opportunitiesTable).where(inArray(opportunitiesTable.id, opportunityIds));
  }
  if (sourceIds.length) {
    await db.delete(sourceEventsTable).where(inArray(sourceEventsTable.sourceId, sourceIds));
  }
  if (runIds.length) {
    await db.delete(agentEventsTable).where(inArray(agentEventsTable.runId, runIds));
    await db.delete(opportunityIdentityDecisionsTable).where(inArray(opportunityIdentityDecisionsTable.runId, runIds));
    await db.delete(candidateDiscoveriesTable).where(inArray(candidateDiscoveriesTable.runId, runIds));
    await db.delete(researchCandidatesTable).where(inArray(researchCandidatesTable.runId, runIds));
    await db.delete(researchJobsTable).where(inArray(researchJobsTable.runId, runIds));
    await db.delete(agentRunsTable).where(inArray(agentRunsTable.id, runIds));
  }
  if (documentUrls.length || documentIds.length) {
    // `fact_claims.document_id` restricts deletion, so a fixture that recorded
    // claims outside the opportunities it names would otherwise strand every
    // row after it and leave residue in the shared test schema.
    const documentConditions = [];
    if (documentIds.length) documentConditions.push(inArray(sourceDocumentsTable.id, documentIds));
    if (documentUrls.length) documentConditions.push(inArray(sourceDocumentsTable.canonicalUrl, documentUrls));
    const docs = db.select({ id: sourceDocumentsTable.id }).from(sourceDocumentsTable)
      .where(or(...documentConditions));
    await db.delete(factClaimsTable).where(inArray(factClaimsTable.documentId, docs));
    await db.delete(sourceDocumentsTable).where(or(...documentConditions));
  }
  if (userIds.length) {
    await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  }
}
