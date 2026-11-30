import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import { pagePublicationSignals } from "./test/publication-fixture.mjs";
import { setApprovedPublisherDomains } from "./test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

// Publication is a precondition of most of this suite, not its subject: the
// fixture plays the operator who approved the one host its program pages are
// served from, and the tests that are about publication itself name the state
// they need.
setApprovedPublisherDomains("example.org");

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../lib/db/migrations");
let migrationSql;
let backfillSql;
let correctiveSql;
let roleConstraintSql;

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const domain = await import("./domain.ts");
  const persist = await import("./research-engine/persist.ts");
  const jobRunner = await import("./research-engine/job-runner.ts");
  const candidateModule = await import("./sources/candidate.ts");
  const repository = await import("./provenance/repository.ts");
  const claims = await import("./provenance/claims.ts");
  const independence = await import("./provenance/independence.ts");
  const readModel = await import("./provenance/read-model.ts");
  if (!migrationSql) {
    migrationSql = await readFile(join(migrationsDir, "0003_phase2_6_provenance.sql"), "utf8");
    backfillSql = await readFile(join(migrationsDir, "0003_phase2_6_provenance_backfill.sql"), "utf8");
    correctiveSql = await readFile(join(migrationsDir, "0006_phase2_7_backfill_correction.sql"), "utf8");
    roleConstraintSql = await readFile(join(migrationsDir, "0005_phase2_7_role_constraint.sql"), "utf8");
  }
  return {
    ...dbModule,
    ...domain,
    ...persist,
    ...jobRunner,
    ...candidateModule,
    ...repository,
    ...claims,
    ...independence,
    ...readModel,
  };
}

function opportunityValues(id, title, suffix, overrides = {}) {
  return {
    id,
    title,
    slug: `provenance-${suffix}-${id.slice(0, 8)}`,
    type: "fellowship",
    description: "A source-backed opportunity used by provenance tests.",
    organizerName: "Example Foundation",
    officialUrl: `https://example.org/${suffix}/program`,
    deadlineType: "unknown",
    eligibilityStatus: "unknown",
    availabilityStatus: "unverified",
    ...overrides,
  };
}

async function cleanup(m, fixture) {
  const {
    db, opportunitySourcesTable, sourceEventsTable, factClaimsTable, evidenceRecordsTable,
    researchRunOpportunitiesTable, opportunityIdentityDecisionsTable, sourceDocumentsTable,
    researchCandidatesTable, candidateDiscoveriesTable, researchJobsTable, agentRunsTable,
    savedOpportunitiesTable, applicationPlansTable, applicationTasksTable,
    opportunityRequirementsTable, opportunityEligibilityTable, opportunitiesTable, usersTable,
  } = m;
  const { opportunityIds = [], runIds = [], userIds = [], documentUrls = [] } = fixture;
  if (opportunityIds.length) {
    const sourceIds = db.select({ id: opportunitySourcesTable.id }).from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, opportunityIds));
    await db.delete(sourceEventsTable).where(inArray(sourceEventsTable.sourceId, sourceIds));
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
  if (runIds.length) {
    await db.delete(opportunityIdentityDecisionsTable).where(inArray(opportunityIdentityDecisionsTable.runId, runIds));
    await db.delete(candidateDiscoveriesTable).where(inArray(candidateDiscoveriesTable.runId, runIds));
    await db.delete(researchCandidatesTable).where(inArray(researchCandidatesTable.runId, runIds));
    await db.delete(researchJobsTable).where(inArray(researchJobsTable.runId, runIds));
    await db.delete(agentRunsTable).where(inArray(agentRunsTable.id, runIds));
  }
  if (documentUrls.length) {
    await db.delete(sourceDocumentsTable).where(inArray(sourceDocumentsTable.canonicalUrl, documentUrls));
  }
  if (userIds.length) {
    await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  }
}

function pageView(url, title, text, retrievedAt, extra = {}) {
  return {
    finalUrl: url,
    title,
    domain: new URL(url).hostname,
    retrievedAt,
    textContent: text,
    links: [],
    ...extra,
  };
}

test("A. migration 0003 and backfill are idempotent and preserve user data", { skip }, async () => {
  const m = await loadModules();
  const {
    db, pool, usersTable, opportunitiesTable, opportunitySourcesTable, sourceDocumentsTable,
    factClaimsTable, opportunityIdentityDecisionsTable, evidenceRecordsTable,
    savedOpportunitiesTable, applicationPlansTable, applicationTasksTable,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_a_user_${suffix}`;
  const opportunityId = randomUUID();
  const evidenceId = randomUUID();
  const bookmarkId = randomUUID();
  const planId = randomUUID();
  const taskId = randomUUID();
  const sourceUrl = `https://example.org/${suffix}/legacy-program`;
  const retrievedAt = new Date("2026-10-01T09:00:00Z");

  const state = async () => {
    const [sources] = await db.select({ count: sql`count(*)::int` }).from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, [opportunityId]));
    const [documents] = await db.select({ count: sql`count(*)::int` }).from(sourceDocumentsTable)
      .where(inArray(sourceDocumentsTable.canonicalUrl, [sourceUrl]));
    const [claims] = await db.select({ count: sql`count(*)::int` }).from(factClaimsTable)
      .where(inArray(factClaimsTable.opportunityId, [opportunityId]));
    const [decisions] = await db.select({ count: sql`count(*)::int` })
      .from(opportunityIdentityDecisionsTable)
      .where(inArray(opportunityIdentityDecisionsTable.createdOpportunityId, [opportunityId]));
    const sourceRows = await db.select().from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, [opportunityId]));
    const documentRows = await db.select().from(sourceDocumentsTable)
      .where(inArray(sourceDocumentsTable.canonicalUrl, [sourceUrl]));
    const claimRows = await db.select().from(factClaimsTable)
      .where(inArray(factClaimsTable.opportunityId, [opportunityId]));
    const evidenceRows = await db.select().from(evidenceRecordsTable)
      .where(inArray(evidenceRecordsTable.opportunityId, [opportunityId]));
    return {
      sourceCount: sources.count,
      documentCount: documents.count,
      claimCount: claims.count,
      decisionCount: decisions.count,
      sourceIds: sourceRows.map((row) => row.id).sort(),
      documentIds: documentRows.map((row) => row.id).sort(),
      claimIds: claimRows.map((row) => row.id).sort(),
      evidenceRows,
    };
  };

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(opportunitiesTable).values(opportunityValues(opportunityId, `Legacy Fellowship ${suffix}`, suffix));
    await db.insert(evidenceRecordsTable).values({
      id: evidenceId,
      opportunityId,
      field: "description",
      value: "A legacy source-backed description.",
      sourceUrl,
      sourceTitle: "Legacy program",
      sourceType: "discovery",
      retrievedAt,
      confidence: "0.700",
      quote: "A legacy source-backed description.",
      evidenceStatus: "source_supported",
    });
    await db.insert(savedOpportunitiesTable).values({ id: bookmarkId, userId, opportunityId });
    await db.insert(applicationPlansTable).values({
      id: planId, userId, opportunityId, title: "Legacy plan", summary: "Preserve me.",
    });
    await db.insert(applicationTasksTable).values({
      id: taskId, planId, title: "Legacy task", description: "Preserve me.", status: "todo",
      priority: "medium", suggested: false, sourceEvidenceIds: [],
    });

    const before = await state();
    assert.equal(before.sourceCount, 0);
    assert.equal(before.documentCount, 0);

    await pool.query(migrationSql);
    await pool.query(backfillSql);
    const afterFirst = await state();
    assert.equal(afterFirst.sourceCount, before.sourceCount + 1, "one synthetic source for orphan evidence");
    assert.equal(afterFirst.documentCount, 1);
    assert.equal(afterFirst.claimCount, 1);
    assert.equal(afterFirst.decisionCount, 1);
    assert.ok(afterFirst.evidenceRows[0].sourceId, "legacy evidence is linked to the synthetic source");
    assert.ok(afterFirst.evidenceRows[0].factClaimId, "legacy evidence is linked to its claim");

    await pool.query(migrationSql);
    await pool.query(backfillSql);
    const afterSecond = await state();
    assert.equal(afterSecond.sourceCount, afterFirst.sourceCount);
    assert.equal(afterSecond.documentCount, afterFirst.documentCount);
    assert.equal(afterSecond.claimCount, afterFirst.claimCount);
    assert.equal(afterSecond.decisionCount, afterFirst.decisionCount);
    assert.deepEqual(afterSecond.sourceIds, afterFirst.sourceIds);
    assert.deepEqual(afterSecond.documentIds, afterFirst.documentIds);
    assert.deepEqual(afterSecond.claimIds, afterFirst.claimIds);

    const [opportunity] = await db.select().from(opportunitiesTable).where(inArray(opportunitiesTable.id, [opportunityId]));
    assert.equal(opportunity.description, "A source-backed opportunity used by provenance tests.");
    assert.equal(opportunity.lastVerifiedAt, null);
    const [bookmark] = await db.select().from(savedOpportunitiesTable).where(inArray(savedOpportunitiesTable.id, [bookmarkId]));
    assert.ok(bookmark);
    const [plan] = await db.select().from(applicationPlansTable).where(inArray(applicationPlansTable.id, [planId]));
    assert.ok(plan);
    const [task] = await db.select().from(applicationTasksTable).where(inArray(applicationTasksTable.id, [taskId]));
    assert.ok(task);
    const [claim] = await db.select().from(factClaimsTable).where(inArray(factClaimsTable.opportunityId, [opportunityId]));
    assert.equal(claim.extractionMethod, "legacy_backfill");
    assert.equal(claim.claimStatus, "stated");
    assert.equal(claim.originalValue, "A legacy source-backed description.");
  } finally {
    await cleanup(m, { opportunityIds: [opportunityId], userIds: [userId], documentUrls: [sourceUrl] });
  }
});

test("B. multiple providers on one canonical URL keep every discovery", { skip }, async () => {
  const m = await loadModules();
  const { db, usersTable, agentRunsTable, ensureCandidate, candidateDiscoveriesTable, researchCandidatesTable, normalizeCandidate } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_b_user_${suffix}`;
  const runId = randomUUID();
  const url = `https://example.org/${suffix}/shared-program?utm_source=newsletter`;
  const observedAt = new Date("2026-10-31T10:00:00Z");

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "Shared URL", status: "running", providerStatus: "available" });

    const tavily = normalizeCandidate({
      title: "Global Climate Fellowship",
      url,
      snippet: "Provider A snippet.",
      domain: "example.org",
      sourceKey: "tavily",
      query: "climate fellowship",
      rank: 1,
      rawMetadata: { retrievalMethod: "web_search" },
    });
    const brave = normalizeCandidate({
      title: "Global Climate Fellowship",
      url,
      snippet: "Provider B snippet.",
      domain: "example.org",
      sourceKey: "brave",
      query: "funded climate fellowship",
      rank: 3,
      rawMetadata: { retrievalMethod: "web_search" },
    });

    const first = await ensureCandidate(runId, tavily, undefined, { provenanceReady: true, observedAt });
    const second = await ensureCandidate(runId, brave, undefined, { provenanceReady: true, observedAt });
    assert.equal(first.isNew, true);
    assert.equal(second.isNew, false);
    assert.equal(first.row.id, second.row.id);
    assert.notEqual(first.discovery.id, second.discovery.id);

    const repeated = await ensureCandidate(runId, tavily, undefined, { provenanceReady: true, observedAt });
    assert.equal(repeated.discovery.id, first.discovery.id);

    const discoveries = await db.select().from(candidateDiscoveriesTable)
      .where(inArray(candidateDiscoveriesTable.runId, [runId]));
    assert.equal(discoveries.length, 2);
    assert.deepEqual(discoveries.map((row) => row.sourceKey).sort(), ["brave", "tavily"]);
    assert.ok(discoveries.every((row) => row.candidateId === first.row.id));
    assert.equal(discoveries.find((row) => row.sourceKey === "brave").rank, 3);
    assert.equal(discoveries.find((row) => row.sourceKey === "brave").query, "funded climate fellowship");

    const [candidate] = await db.select().from(researchCandidatesTable)
      .where(inArray(researchCandidatesTable.id, [first.row.id]));
    assert.equal(candidate.canonicalUrl, "https://example.org/" + suffix + "/shared-program");
  } finally {
    await cleanup(m, { runIds: [runId], userIds: [userId] });
  }
});

test("C. document versions and fact claims stay immutable across changes", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, opportunitiesTable, opportunitySourcesTable, sourceDocumentsTable,
    factClaimsTable, sourceEventsTable, evidenceRecordsTable, persistSourcePage, ensureCandidate,
    validateClaimCandidate, persistClaimsForDocument, normalizeCandidate, CLAIM_EXTRACTOR_VERSION,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_c_user_${suffix}`;
  const runId = randomUUID();
  const url = `https://example.org/${suffix}/versioned-program`;
  const title = `Global Climate Fellowship ${suffix}`;
  const v1At = new Date("2026-10-31T10:00:00Z");
  const v2At = new Date("2026-11-15T10:00:00Z");
  const v1Text = [
    `${title}.`,
    "Applications close on 31 October 2026.",
    "The participation fee is €5.000.",
    "The fellowship is free of charge.",
  ].join(" ");
  const v2Text = [
    `${title}.`,
    "Applications close on 30 November 2026.",
    "The participation fee is €5.000.",
    "The fellowship is free of charge.",
  ].join(" ");
  const opportunityIds = [];

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "Versioned source", status: "running", providerStatus: "available" });
    const candidate = normalizeCandidate({
      title,
      url,
      snippet: "Versioned source.",
      domain: "example.org",
      sourceKey: "tavily",
      query: "climate fellowship",
      rank: 1,
      rawMetadata: { retrievalMethod: "web_search" },
    });
    const { row, discovery } = await ensureCandidate(runId, candidate, undefined, { provenanceReady: true, observedAt: v1At });

    const v1 = await persistSourcePage({
      runId,
      candidate,
      page: pageView(url, title, v1Text, v1At, {
        publisherName: "Example Foundation",
        publication: pagePublicationSignals({
          url, publisher: "Example Foundation", publishedAt: new Date("2026-09-01T00:00:00Z"), title,
        }),
      }),
      classification: "opportunity",
      candidateId: row.id,
      discoveryId: discovery.id,
      sourceKey: "tavily",
      provenance: {
        publisherName: "Example Foundation",
        publishedAt: new Date("2026-09-01T00:00:00Z"),
        currentCycle: true,
        isPrimaryProgramPage: true,
        termsStatus: "allowed",
      },
    });
    opportunityIds.push(v1.opportunity.id);
    const v2 = await persistSourcePage({
      runId,
      candidate,
      page: pageView(url, title, v2Text, v2At, {
        publisherName: "Example Foundation",
        publication: pagePublicationSignals({
          url, publisher: "Example Foundation", publishedAt: new Date("2026-10-20T00:00:00Z"), title,
        }),
      }),
      classification: "opportunity",
      candidateId: row.id,
      discoveryId: discovery.id,
      sourceKey: "tavily",
      provenance: {
        publisherName: "Example Foundation",
        publishedAt: new Date("2026-10-20T00:00:00Z"),
        currentCycle: true,
        isPrimaryProgramPage: true,
        termsStatus: "allowed",
      },
    });
    assert.equal(v2.opportunity.id, v1.opportunity.id);
    assert.equal(v2.source.id, v1.source.id);
    assert.notEqual(v1.document.id, v2.document.id);

    const documents = await db.select().from(sourceDocumentsTable)
      .where(inArray(sourceDocumentsTable.canonicalUrl, [url]));
    assert.equal(documents.length, 2);
    assert.equal(new Set(documents.map((doc) => doc.contentHash)).size, 2);
    assert.equal(documents.find((doc) => doc.id === v1.document.id).textExcerpt.includes("31 October 2026"), true);
    assert.equal(documents.find((doc) => doc.id === v2.document.id).textExcerpt.includes("30 November 2026"), true);

    const [source] = await db.select().from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.id, [v1.source.id]));
    assert.equal(source.documentId, v2.document.id, "the source points at the newest version");
    assert.equal(source.visibility, "public");
    assert.equal(source.authority, "official_primary");

    const claims = await db.select().from(factClaimsTable)
      .where(inArray(factClaimsTable.opportunityId, [v1.opportunity.id]));
    const deadlineClaims = claims.filter((claim) => claim.factKey === "deadline");
    assert.equal(deadlineClaims.length, 2);
    const oldDeadline = deadlineClaims.find((claim) => claim.documentId === v1.document.id);
    const newDeadline = deadlineClaims.find((claim) => claim.documentId === v2.document.id);
    assert.equal(oldDeadline.normalizedValue, "2026-10-31");
    assert.equal(newDeadline.normalizedValue, "2026-11-30");
    assert.ok(oldDeadline.supersededAt, "the historical claim is marked superseded");
    assert.equal(oldDeadline.supersededByClaimId, newDeadline.id);
    assert.equal(oldDeadline.originalValue, "31 October 2026", "the historical value is never rewritten");
    assert.equal(
      oldDeadline.supersededAt.getTime(),
      v2At.getTime(),
      "retirement is dated by the observation that replaced it, not by the wall clock",
    );
    assert.equal(newDeadline.supersededAt, null);
    assert.equal(newDeadline.lastConfirmedAt.getTime(), v2At.getTime(), "a new claim is confirmed by its own observation");
    assert.equal(source.lastConfirmedAt.getTime(), v2At.getTime());

    const events = await db.select().from(sourceEventsTable)
      .where(inArray(sourceEventsTable.sourceId, [v1.source.id]));
    const eventTypes = events.map((event) => event.eventType);
    assert.ok(eventTypes.includes("retrieved"));
    assert.ok(eventTypes.includes("content_changed"));
    assert.ok(eventTypes.includes("claim_superseded"));

    const [evidence] = await db.select().from(evidenceRecordsTable)
      .where(inArray(evidenceRecordsTable.opportunityId, [v1.opportunity.id]));
    const descriptionClaim = claims.find((claim) => claim.id === evidence.factClaimId);
    assert.equal(descriptionClaim.factKey, "description");
    assert.equal(descriptionClaim.claimStatus, "stated");

    for (const claim of claims.filter((row) => row.claimStatus === "stated")) {
      const document = documents.find((doc) => doc.id === claim.documentId);
      assert.ok(claim.quote, `stated claim ${claim.factKey} has a quote`);
      assert.ok(
        document.textExcerpt.replace(/\s+/g, " ").includes(claim.quote.replace(/\s+/g, " ")),
        `quote for ${claim.factKey} is verbatim`,
      );
      if (claim.locator && claim.locator.selector === "text_span") {
        const span = document.textExcerpt.slice(claim.locator.charStart, claim.locator.charEnd);
        assert.ok(span.includes(claim.quote), `locator for ${claim.factKey} covers its quote`);
      }
    }

    const [opportunity] = await db.select().from(opportunitiesTable)
      .where(inArray(opportunitiesTable.id, [v1.opportunity.id]));
    assert.equal(opportunity.deadline?.toISOString(), "2026-11-30T18:59:59.999Z", "only the current edition's deadline survives onto the row");
    assert.equal(opportunity.eligibilityStatus, "unknown", "a deadline claim alone cannot verify eligibility");
    assert.equal(
      opportunity.availabilityStatus,
      opportunity.deadline.getTime() >= Date.now() ? "open" : "closed",
      "availability follows the projected date instead of staying unverified",
    );
    assert.equal(opportunity.deadlineType, "exact", "a stated closing date is exact, not rolling");
    assert.equal(opportunity.provenanceStatus, "official_supported");
    assert.equal(opportunity.isFree, null, "a page that states a fee and calls itself free is not resolved by guessing");
    assert.equal(opportunity.costAmount, null);
    assert.equal(opportunity.costCurrency, null);

    const rejectedCandidate = {
      factKey: "deadline",
      originalValue: "31 October 2026",
      normalizedValue: "2026-10-31",
      quote: "Applications close on 31 October 2026.",
      locator: { paragraph: 0, charStart: 9000, charEnd: 9040, selector: "text_span" },
      claimStatus: "stated",
      confidence: 0.7,
      extractionMethod: "deterministic_rule",
      extractorVersion: CLAIM_EXTRACTOR_VERSION,
      normalizationRule: "iso-date-v1",
      observedAt: v1At,
      extractedAt: v1At,
    };
    const rejected = validateClaimCandidate(rejectedCandidate, { documentText: v1.document.textExcerpt, currentCycle: true });
    assert.equal(rejected.status, "rejected");
    const persistedRejected = await persistClaimsForDocument(db, {
      opportunityId: v1.opportunity.id,
      sourceId: v1.source.id,
      documentId: v1.document.id,
      results: [rejected],
    });
    assert.equal(persistedRejected.rejected.length, 1);
    const [rejectedRow] = await db.select().from(factClaimsTable)
      .where(inArray(factClaimsTable.id, [persistedRejected.rejected[0].id]));
    assert.equal(rejectedRow.claimStatus, "rejected");
    assert.equal(rejectedRow.rejectionReason, "locator_invalid");
    assert.ok(rejectedRow.rejectedAt);
    assert.equal(rejectedRow.quote, "Applications close on 31 October 2026.");
  } finally {
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("D. authority prerequisites and independence decide visibility", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, opportunitySourcesTable, sourceEventsTable, persistSourcePage,
    ensureCandidate, normalizeCandidate, distinctIndependenceGroups,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_d_user_${suffix}`;
  const runId = randomUUID();
  const url = `https://example.org/${suffix}/claims-to-be-official`;
  const title = `Official Climate Fellowship ${suffix}`;
  const retrievedAt = new Date("2026-10-31T10:00:00Z");
  const text = `${title}. Applications close on 31 October 2026. The fellowship is free of charge.`;
  const opportunityIds = [];

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "Authority", status: "running", providerStatus: "available" });
    const candidate = normalizeCandidate({
      title, url, snippet: "Authority test.", domain: "example.org",
      sourceKey: "tavily", rawMetadata: { retrievalMethod: "web_search" },
    });
    const { row, discovery } = await ensureCandidate(runId, candidate, undefined, { provenanceReady: true, observedAt: retrievedAt });
    const bundle = await persistSourcePage({
      runId,
      candidate,
      page: pageView(url, title, text, retrievedAt),
      classification: "opportunity",
      candidateId: row.id,
      discoveryId: discovery.id,
      sourceKey: "tavily",
      provenance: { visibility: "public" },
    });
    opportunityIds.push(bundle.opportunity.id);

    assert.equal(bundle.source.authority, "unknown", "title and adapter signals cannot grant authority");
    assert.notEqual(bundle.source.visibility, "public", "unknown authority cannot become public");
    assert.equal(bundle.source.visibility, "run_private");
    assert.equal(bundle.source.sourceRole, "discovery");
    const events = await db.select().from(sourceEventsTable)
      .where(inArray(sourceEventsTable.sourceId, [bundle.source.id]));
    assert.equal(events.some((event) => event.eventType === "visibility_changed"), false);

    const [source] = await db.select().from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.id, [bundle.source.id]));
    assert.equal(source.independenceGroup, "domain:example.org");
    assert.equal(source.independenceStatus, "independent");
    assert.equal(source.independenceBasis, "copy_cluster");
    assert.equal(distinctIndependenceGroups([source]).length, 1);

    const independenceEvents = () => db
      .select().from(sourceEventsTable)
      .where(and(
        inArray(sourceEventsTable.sourceId, [bundle.source.id]),
        eq(sourceEventsTable.eventType, "independence_updated"),
      ));
    const afterFirst = await independenceEvents();
    assert.equal(afterFirst.length, 1, "the first fetch records one independence transition");
    assert.equal(afterFirst[0].details.statusBefore, "unknown");
    assert.equal(afterFirst[0].details.statusAfter, "independent");
    assert.equal(afterFirst[0].details.reason.length > 0, true);

    const refetch = await persistSourcePage({
      runId,
      candidate,
      page: pageView(url, title, text, new Date("2026-11-20T10:00:00Z")),
      classification: "opportunity",
      candidateId: row.id,
      discoveryId: discovery.id,
      sourceKey: "tavily",
      provenance: { visibility: "public" },
    });
    assert.equal(refetch.source.id, bundle.source.id);
    assert.equal(refetch.source.independenceStatus, "independent", "a re-fetch never changes independence");
    assert.equal(refetch.source.independenceGroup, "domain:example.org");
    assert.equal((await independenceEvents()).length, 1, "an unchanged assignment writes no event");
  } finally {
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("E. detail access is enforced in SQL for run_private sources and reuse policy", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, opportunitiesTable, opportunitySourcesTable, evidenceRecordsTable,
    researchRunOpportunitiesTable, candidateDiscoveriesTable, savedOpportunitiesTable,
    getOpportunityDetail, isOpportunityVisible,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const ownerId = `prov_e_owner_${suffix}`;
  const otherId = `prov_e_other_${suffix}`;
  const runId = randomUUID();
  const opportunityId = randomUUID();
  const publicSourceId = randomUUID();
  const linkOnlySourceId = randomUUID();
  const privateSourceId = randomUUID();
  const publicEvidenceId = randomUUID();
  const linkOnlyEvidenceId = randomUUID();
  const privateEvidenceId = randomUUID();
  const legacyEvidenceId = randomUUID();
  const discoveryId = randomUUID();
  const retrievedAt = new Date("2026-10-31T10:00:00Z");
  const publicUrl = `https://example.org/${suffix}/public`;
  const linkOnlyUrl = `https://example.org/${suffix}/link-only`;
  const privateUrl = `https://example.org/${suffix}/private`;

  try {
    await db.insert(usersTable).values([{ id: ownerId }, { id: otherId }]);
    await db.insert(opportunitiesTable).values(opportunityValues(opportunityId, `Privacy Fellowship ${suffix}`, suffix));
    await db.insert(agentRunsTable).values({ id: runId, userId: ownerId, goal: "Private run", status: "completed", providerStatus: "available" });
    await db.insert(opportunitySourcesTable).values([
      {
        id: publicSourceId, opportunityId, url: publicUrl, title: "Public official page",
        domain: "example.org", sourceType: "official", sourceRole: "official",
        authority: "official_primary", visibility: "public", reusePolicy: "quote_only", retrievedAt,
      },
      {
        id: linkOnlySourceId, opportunityId, url: linkOnlyUrl, title: "Link-only page",
        domain: "example.org", sourceType: "discovery", sourceRole: "discovery",
        visibility: "public", reusePolicy: "link_only", retrievedAt,
      },
      {
        id: privateSourceId, opportunityId, url: privateUrl, title: "Private discovery",
        domain: "example.org", sourceType: "discovery", sourceRole: "discovery",
        visibility: "run_private", reusePolicy: "quote_only", retrievedAt,
      },
    ]);
    await db.insert(evidenceRecordsTable).values([
      {
        id: publicEvidenceId, opportunityId, sourceId: publicSourceId, field: "description",
        value: "Public quote value.", sourceUrl: publicUrl, sourceTitle: "Public official page",
        sourceType: "official", retrievedAt, confidence: "0.700", quote: "Public quote.",
        evidenceStatus: "source_supported",
      },
      {
        id: linkOnlyEvidenceId, opportunityId, sourceId: linkOnlySourceId, field: "description",
        value: "Link-only value.", sourceUrl: linkOnlyUrl, sourceTitle: "Link-only page",
        sourceType: "discovery", retrievedAt, confidence: "0.700", quote: "Link-only quote.",
        evidenceStatus: "source_supported",
      },
      {
        id: privateEvidenceId, opportunityId, sourceId: privateSourceId, field: "description",
        value: "Private value that must never leak.", sourceUrl: privateUrl, sourceTitle: "Private discovery",
        sourceType: "discovery", retrievedAt, confidence: "0.700", quote: "Private quote.",
        evidenceStatus: "source_supported",
      },
      {
        id: legacyEvidenceId, opportunityId, sourceId: null, field: "description",
        value: "Legacy value via URL.", sourceUrl: publicUrl, sourceTitle: "Public official page",
        sourceType: "official", retrievedAt, confidence: "0.700", quote: "Legacy quote.",
        evidenceStatus: "source_supported",
      },
    ]);
    await db.insert(researchRunOpportunitiesTable).values({
      id: randomUUID(), runId, opportunityId, sourceId: privateSourceId,
      discoveryUrl: privateUrl, retrievalMethod: "web_search",
    });
    await db.insert(candidateDiscoveriesTable).values({
      id: discoveryId, runId, sourceKey: "tavily", query: "private research query",
      discoveryUrl: privateUrl, canonicalUrl: privateUrl, snippet: "private snippet",
      observedAt: retrievedAt,
    });
    await db.insert(savedOpportunitiesTable).values({ id: randomUUID(), userId: otherId, opportunityId });

    const [opportunity] = await db.select().from(opportunitiesTable)
      .where(inArray(opportunitiesTable.id, [opportunityId]));
    const ownerView = await getOpportunityDetail(ownerId, opportunity);
    const otherView = await getOpportunityDetail(otherId, opportunity);

    assert.deepEqual(ownerView.sources.map((source) => source.id).sort(), [linkOnlySourceId, privateSourceId, publicSourceId].sort());
    assert.deepEqual(otherView.sources.map((source) => source.id).sort(), [linkOnlySourceId, publicSourceId].sort());
    assert.equal(otherView.sources.some((source) => source.id === privateSourceId), false);

    const ownerEvidence = ownerView.evidence.map((item) => item.id).sort();
    const otherEvidence = otherView.evidence.map((item) => item.id).sort();
    assert.deepEqual(ownerEvidence, [legacyEvidenceId, privateEvidenceId, publicEvidenceId].sort());
    assert.deepEqual(otherEvidence, [legacyEvidenceId, publicEvidenceId].sort());
    assert.equal(ownerEvidence.includes(linkOnlyEvidenceId), false, "link_only withholds content from the owner too");
    assert.equal(otherEvidence.includes(privateEvidenceId), false, "run_private evidence is hidden from another user");
    assert.equal(otherEvidence.includes(linkOnlyEvidenceId), false, "link_only evidence is never served");

    const serialized = JSON.stringify(otherView);
    assert.equal(serialized.includes("Private value that must never leak."), false);
    assert.equal(serialized.includes(privateUrl), false);
    assert.equal(serialized.includes("private research query"), false);
    assert.equal(serialized.includes("private snippet"), false);
    assert.equal("visibility" in otherView.sources[0], false);
    assert.equal("reusePolicy" in otherView.sources[0], false);
    assert.equal("documentId" in otherView.sources[0], false);
    assert.equal("factClaimId" in otherView.evidence[0], false);

    assert.equal(await isOpportunityVisible(otherId, opportunityId), true);
    assert.equal(await isOpportunityVisible(ownerId, opportunityId), true);
  } finally {
    await cleanup(m, { opportunityIds: [opportunityId], runIds: [runId], userIds: [ownerId, otherId] });
  }
});

test("F. a copy cluster is resolved by its declared origin and never flaps", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, opportunitySourcesTable, sourceEventsTable, persistSourcePage,
    ensureCandidate, normalizeCandidate, distinctIndependenceGroups,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_f_user_${suffix}`;
  const runId = randomUUID();
  const retrievedAt = new Date("2026-10-31T10:00:00Z");
  const title = `Syndicated Climate Fellowship ${suffix}`;
  const text = `${title}. Applications close on 31 October 2026. The fellowship is free of charge.`;
  const originUrl = `https://origin.example.org/${suffix}/program`;
  const mirrorUrl = `https://mirror.example.net/${suffix}/program`;
  const aggregatorUrl = `https://aggregator.example.com/${suffix}/program`;
  const opportunityIds = new Set();

  const sourceByUrl = async (url) => (await db
    .select()
    .from(opportunitySourcesTable)
    .where(inArray(opportunitySourcesTable.url, [url]))
    .limit(1))[0];

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "Cluster", status: "running", providerStatus: "available" });

    const fetchPage = async (url, extra = {}, at = retrievedAt) => {
      const candidate = normalizeCandidate({
        title, url, snippet: "Cluster fixture.", domain: new URL(url).hostname,
        sourceKey: "tavily", rawMetadata: { retrievalMethod: "web_search" },
      });
      const { row, discovery } = await ensureCandidate(runId, candidate, undefined, {
        provenanceReady: true, observedAt: retrievedAt,
      });
      const bundle = await persistSourcePage({
        runId,
        candidate,
        page: pageView(url, title, text, at, extra),
        classification: "opportunity",
        candidateId: row.id,
        discoveryId: discovery.id,
        sourceKey: "tavily",
        provenance: { visibility: "public" },
      });
      opportunityIds.add(bundle.opportunity.id);
      return bundle;
    };

    await fetchPage(originUrl, {}, new Date("2026-10-31T10:00:00Z"));
    const eventsFor = async (url) => {
      const source = await sourceByUrl(url);
      assert.ok(source, `the fetch of ${url} registered a source`);
      return db
        .select()
        .from(sourceEventsTable)
        .where(and(
          eq(sourceEventsTable.sourceId, source.id),
          eq(sourceEventsTable.eventType, "independence_updated"),
        ))
        .orderBy(asc(sourceEventsTable.occurredAt), asc(sourceEventsTable.id));
    };

    const afterOrigin = await eventsFor(originUrl);
    assert.equal(afterOrigin.length, 1);
    assert.equal(afterOrigin[0].details.statusAfter, "independent");

    await fetchPage(mirrorUrl, {}, new Date("2026-10-31T11:00:00Z"));
    const originTwoMembers = await sourceByUrl(originUrl);
    const mirrorTwoMembers = await sourceByUrl(mirrorUrl);
    assert.equal(originTwoMembers.independenceStatus, "unknown", "two publishers and no declared origin is not resolvable");
    assert.equal(mirrorTwoMembers.independenceStatus, "unknown");
    assert.equal(originTwoMembers.independenceGroup, null);
    assert.equal(distinctIndependenceGroups([originTwoMembers, mirrorTwoMembers]).length, 0);
    assert.deepEqual(
      (await eventsFor(originUrl)).map((event) => `${event.details.statusBefore}->${event.details.statusAfter}`),
      ["unknown->independent", "independent->unknown"],
    );

    await fetchPage(aggregatorUrl, { declaredOriginUrl: originUrl }, new Date("2026-10-31T12:00:00Z"));
    const originFinal = await sourceByUrl(originUrl);
    const mirrorFinal = await sourceByUrl(mirrorUrl);
    const aggregatorFinal = await sourceByUrl(aggregatorUrl);
    assert.equal(originFinal.independenceStatus, "independent");
    assert.equal(originFinal.independenceGroup, "domain:example.org");
    assert.equal(originFinal.independenceBasis, "registrable_domain");
    assert.equal(mirrorFinal.independenceStatus, "syndicated_copy", "the cluster origin reclassifies every member");
    assert.equal(mirrorFinal.independenceGroup, "domain:example.org");
    assert.equal(mirrorFinal.independenceBasis, "canonical_origin");
    assert.equal(aggregatorFinal.independenceStatus, "syndicated_copy");
    assert.equal(aggregatorFinal.independenceGroup, "domain:example.org");
    assert.deepEqual(distinctIndependenceGroups([originFinal, mirrorFinal, aggregatorFinal]), ["domain:example.org"]);
    assert.equal(
      (await eventsFor(originUrl)).length,
      3,
      "the whole cluster is re-derived when an origin appears",
    );

    const refetched = await fetchPage(mirrorUrl, {}, new Date("2026-10-31T13:00:00Z"));
    assert.equal(refetched.provenance.independenceStatus, "syndicated_copy");
    assert.equal((await sourceByUrl(mirrorUrl)).independenceStatus, "syndicated_copy");
    const mirrorEvents = await eventsFor(mirrorUrl);
    assert.deepEqual(
      mirrorEvents.map((event) => `${event.details.statusBefore}->${event.details.statusAfter}`),
      ["unknown->unknown", "unknown->syndicated_copy"],
      "a re-fetch of the same page writes no new independence transition",
    );
  } finally {
    await cleanup(m, {
      opportunityIds: [...opportunityIds],
      runIds: [runId],
      userIds: [userId],
      documentUrls: [originUrl, mirrorUrl, aggregatorUrl],
    });
  }
});

test("G. official authority needs a stored publication date and keeps it", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, sourceDocumentsTable, opportunitySourcesTable, sourceEventsTable,
    persistSourcePage, ensureCandidate, normalizeCandidate,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_g_user_${suffix}`;
  const runId = randomUUID();
  const url = `https://example.org/${suffix}/undated-program`;
  const title = `Undated Climate Fellowship ${suffix}`;
  const text = `${title}. Applications close on 31 October 2026. The fellowship is free of charge.`;
  const opportunityIds = [];

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "Publication", status: "running", providerStatus: "available" });
    const candidate = normalizeCandidate({
      title, url, snippet: "Publication fixture.", domain: "example.org",
      sourceKey: "tavily", rawMetadata: { retrievalMethod: "web_search" },
    });
    const { row, discovery } = await ensureCandidate(runId, candidate, undefined, {
      provenanceReady: true, observedAt: new Date("2026-10-31T10:00:00Z"),
    });
    const provenance = {
      publisherName: "Example Foundation",
      currentCycle: true,
      isPrimaryProgramPage: true,
      termsStatus: "allowed",
    };
    const fetch = async (retrievedAt, overrides) => {
      const publishedAt = overrides.publishedAt ?? null;
      const bundle = await persistSourcePage({
        runId,
        candidate,
        page: pageView(url, title, text, retrievedAt, {
          publisherName: "Example Foundation",
          publication: pagePublicationSignals({ url, publisher: "Example Foundation", publishedAt, title }),
        }),
        classification: "opportunity",
        candidateId: row.id,
        discoveryId: discovery.id,
        sourceKey: "tavily",
        provenance: { ...provenance, ...overrides },
      });
      opportunityIds.push(bundle.opportunity.id);
      return bundle;
    };

    const undated = await fetch(new Date("2026-10-31T10:00:00Z"), {});
    assert.equal(undated.provenance.authority, "unknown");
    assert.equal(undated.provenance.authorityRule, "publication_not_recorded");
    assert.equal(undated.source.visibility, "run_private", "an undated page cannot be published");

    const dated = await fetch(new Date("2026-11-06T10:00:00Z"), { publishedAt: new Date("2026-09-01T00:00:00Z") });
    assert.equal(dated.provenance.authority, "official_primary");
    assert.equal(dated.provenance.authorityRule, "organizer_primary_page");
    assert.equal(dated.source.visibility, "public");
    const [document] = await db.select().from(sourceDocumentsTable)
      .where(inArray(sourceDocumentsTable.id, [dated.document.id]));
    assert.equal(document.publishedAt.toISOString(), "2026-09-01T00:00:00.000Z", "the fact is stored, not just passed");
    const visibilityEvents = await db.select().from(sourceEventsTable)
      .where(and(
        inArray(sourceEventsTable.sourceId, [dated.source.id]),
        eq(sourceEventsTable.eventType, "visibility_changed"),
      ));
    assert.equal(visibilityEvents.length, 1);
    assert.equal(visibilityEvents[0].details.visibilityBefore, "run_private");

    const dropped = await fetch(new Date("2026-11-13T10:00:00Z"), {});
    assert.equal(dropped.source.id, undated.source.id);
    assert.equal(dropped.provenance.authority, "official_primary", "a fetch that forgets the date cannot erase a stored one");
    assert.equal(dropped.source.visibility, "public");
    const [stillStored] = await db.select().from(sourceDocumentsTable)
      .where(inArray(sourceDocumentsTable.id, [dropped.document.id]));
    assert.equal(stillStored.publishedAt.toISOString(), "2026-09-01T00:00:00.000Z");
    const [sourceRow] = await db.select().from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.id, [dropped.source.id]));
    assert.equal(sourceRow.documentId, dropped.document.id);
  } finally {
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("H. an older edition re-fetched later never becomes current", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, opportunitiesTable, opportunitySourcesTable, sourceEventsTable,
    factClaimsTable, persistSourcePage, ensureCandidate, normalizeCandidate,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_h_user_${suffix}`;
  const runId = randomUUID();
  const url = `https://example.org/${suffix}/stale-program`;
  const title = `Stale Edition Fellowship ${suffix}`;
  const v1Text = `${title}. Applications close on 31 October 2026. The fellowship is free of charge.`;
  const v2Text = `${title}. Applications close on 30 November 2026. The fellowship is free of charge.`;
  const t1 = new Date("2026-10-31T10:00:00Z");
  const t2 = new Date("2026-11-15T10:00:00Z");
  const t3 = new Date("2026-12-05T10:00:00Z");
  const opportunityIds = [];

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(agentRunsTable).values({ id: runId, userId, goal: "Stale", status: "running", providerStatus: "available" });
    const candidate = normalizeCandidate({
      title, url, snippet: "Stale fixture.", domain: "example.org",
      sourceKey: "tavily", rawMetadata: { retrievalMethod: "web_search" },
    });
    const { row, discovery } = await ensureCandidate(runId, candidate, undefined, { provenanceReady: true, observedAt: t1 });
    const fetch = async (text, retrievedAt, publishedAt) => {
      const bundle = await persistSourcePage({
        runId,
        candidate,
        page: pageView(url, title, text, retrievedAt, {
          publisherName: "Example Foundation",
          publication: pagePublicationSignals({ url, publisher: "Example Foundation", publishedAt, title }),
        }),
        classification: "opportunity",
        candidateId: row.id,
        discoveryId: discovery.id,
        sourceKey: "tavily",
        provenance: {
          publisherName: "Example Foundation",
          publishedAt,
          currentCycle: true,
          isPrimaryProgramPage: true,
          termsStatus: "allowed",
        },
      });
      opportunityIds.push(bundle.opportunity.id);
      return bundle;
    };

    const v1 = await fetch(v1Text, t1, new Date("2026-09-01T00:00:00Z"));
    const v2 = await fetch(v2Text, t2, new Date("2026-10-20T00:00:00Z"));
    assert.equal(v2.source.documentId, v2.document.id);
    const claimsAfterV2 = await db.select().from(factClaimsTable)
      .where(inArray(factClaimsTable.opportunityId, [v2.opportunity.id]));
    const confirmedAtV2 = v2.source.lastConfirmedAt;

    const replay = await fetch(v1Text, t3, new Date("2026-09-01T00:00:00Z"));
    assert.equal(replay.document.id, v1.document.id, "the replayed edition reuses its own immutable row");
    assert.equal(replay.provenance.documentId, v2.document.id, "the source keeps pointing at the current edition");
    const [source] = await db.select().from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.id, [replay.source.id]));
    assert.equal(source.documentId, v2.document.id);
    assert.equal(source.lastConfirmedAt.getTime(), confirmedAtV2.getTime(), "a stale replay confirms nothing");

    const claimsAfterReplay = await db.select().from(factClaimsTable)
      .where(inArray(factClaimsTable.opportunityId, [replay.opportunity.id]));
    assert.equal(claimsAfterReplay.length, claimsAfterV2.length, "a stale replay extracts no claims");
    const current = claimsAfterReplay.filter((claim) => claim.factKey === "deadline");
    assert.equal(current.length, 2);
    assert.equal(current.find((claim) => claim.documentId === v2.document.id).supersededAt, null);
    assert.ok(current.find((claim) => claim.documentId === v1.document.id).supersededAt);

    const staleEvents = await db.select().from(sourceEventsTable)
      .where(and(
        inArray(sourceEventsTable.sourceId, [source.id]),
        eq(sourceEventsTable.eventType, "content_changed"),
      ))
      .orderBy(asc(sourceEventsTable.occurredAt), asc(sourceEventsTable.id));
    assert.equal(staleEvents.length, 2, "the replay is recorded as a change against the current pointer");
    assert.equal(staleEvents[1].details.staleVersion, true);
    assert.equal(staleEvents[1].details.currentDocumentId, v2.document.id);

    const [opportunity] = await db.select().from(opportunitiesTable)
      .where(inArray(opportunitiesTable.id, [replay.opportunity.id]));
    assert.equal(
      opportunity.deadline?.toISOString(),
      "2026-11-30T18:59:59.999Z",
      "a replayed older edition never moves the projected scalar back to its own date",
    );
  } finally {
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("I. confirmation and supersession respect observation order", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, opportunitiesTable, opportunitySourcesTable, factClaimsTable, recordDocument,
    persistClaimsForDocument, confirmClaimsForDocument, extractDeterministicClaims,
    validateClaimCandidate, CLAIM_EXTRACTOR_VERSION,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_i_user_${suffix}`;
  const opportunityId = randomUUID();
  const sourceId = randomUUID();
  const otherSourceId = randomUUID();
  const urlA = `https://example.org/${suffix}/lifecycle-program`;
  const urlC = `https://other.example.net/${suffix}/lifecycle-program`;
  const title = `Lifecycle Fellowship ${suffix}`;
  const textA = `${title}. Applications close on 30 November 2026. The fellowship is free of charge.`;
  const textB = `${title}. Applications close on 30 November 2026. Sessions run in person across two cities.`;
  const t1 = new Date("2026-10-31T10:00:00Z");
  const t2 = new Date("2026-11-15T10:00:00Z");
  const t3 = new Date("2026-12-01T10:00:00Z");
  const t4 = new Date("2026-12-05T10:00:00Z");

  const claimResults = (text, observedAt) => extractDeterministicClaims({
    text, retrievedAt: observedAt, extractorVersion: CLAIM_EXTRACTOR_VERSION, links: [],
  }).map((claim) => validateClaimCandidate(claim, { documentText: text, currentCycle: true }));

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(opportunitiesTable).values(opportunityValues(opportunityId, title, suffix));
    await db.insert(opportunitySourcesTable).values([
      {
        id: sourceId, opportunityId, url: urlA, title, domain: "example.org",
        sourceType: "opportunity", sourceRole: "official", retrievedAt: t1,
        visibility: "public", reusePolicy: "quote_only",
      },
      {
        id: otherSourceId, opportunityId, url: urlC, title, domain: "other.example.net",
        sourceType: "opportunity", sourceRole: "supporting", retrievedAt: t1,
        visibility: "public", reusePolicy: "quote_only",
      },
    ]);

    const docA = await recordDocument(db, {
      canonicalUrl: urlA, title, domain: "example.org", retrievedAt: t1, textContent: textA,
    });
    const first = await persistClaimsForDocument(db, {
      opportunityId, sourceId, documentId: docA.document.id, results: claimResults(textA, t1),
    });
    const c1 = first.accepted.find((claim) => claim.factKey === "deadline");
    assert.ok(c1, "the first page states a deadline");
    assert.equal(c1.lastConfirmedAt.getTime(), t1.getTime(), "a fresh claim is confirmed by its own observation");

    await db.update(factClaimsTable).set({ lastConfirmedAt: t3 }).where(eq(factClaimsTable.id, c1.id));

    const docB = await recordDocument(db, {
      canonicalUrl: urlA, title, domain: "example.org", retrievedAt: t2, textContent: textB,
    });
    assert.notEqual(docB.document.id, docA.document.id);
    const second = await persistClaimsForDocument(db, {
      opportunityId, sourceId, documentId: docB.document.id, results: claimResults(textB, t2),
    });
    const c2 = second.accepted.find((claim) => claim.factKey === "deadline");
    assert.ok(c2);
    assert.equal(c2.lastConfirmedAt.getTime(), t3.getTime(), "a re-stated value inherits the earlier confirmation");
    assert.ok(second.supersededClaimIds.includes(c1.id), "the same-source claim it replaces is retired");

    const [c1Row] = await db.select().from(factClaimsTable).where(eq(factClaimsTable.id, c1.id));
    assert.equal(c1Row.supersededAt.getTime(), t2.getTime(), "retirement is dated by the replacing observation");
    assert.equal(c1Row.supersededByClaimId, c2.id);
    assert.equal(c1Row.lastConfirmedAt.getTime(), t3.getTime(), "history keeps its own confirmation time");
    const current = await db.select().from(factClaimsTable).where(and(
      eq(factClaimsTable.opportunityId, opportunityId),
      eq(factClaimsTable.sourceId, sourceId),
      eq(factClaimsTable.factKey, "deadline"),
      isNull(factClaimsTable.supersededAt),
    ));
    assert.equal(current.length, 1, "exactly one claim per source and fact stays current");

    const confirmed = await confirmClaimsForDocument(db, {
      opportunityId, sourceId, documentId: docB.document.id, confirmedAt: t4,
    });
    assert.ok(confirmed >= 1);
    const [c2Confirmed] = await db.select().from(factClaimsTable).where(eq(factClaimsTable.id, c2.id));
    assert.equal(c2Confirmed.lastConfirmedAt.getTime(), t4.getTime());
    await confirmClaimsForDocument(db, {
      opportunityId, sourceId, documentId: docB.document.id, confirmedAt: new Date("2026-11-01T10:00:00Z"),
    });
    const [c2After] = await db.select().from(factClaimsTable).where(eq(factClaimsTable.id, c2.id));
    assert.equal(c2After.lastConfirmedAt.getTime(), t4.getTime(), "a confirmation never moves backwards");
    const [c1After] = await db.select().from(factClaimsTable).where(eq(factClaimsTable.id, c1.id));
    assert.equal(c1After.lastConfirmedAt.getTime(), t3.getTime(), "a superseded claim is never re-confirmed");

    const docC = await recordDocument(db, {
      canonicalUrl: urlC, title, domain: "other.example.net", retrievedAt: t4, textContent: textA,
    });
    const third = await persistClaimsForDocument(db, {
      opportunityId, sourceId: otherSourceId, documentId: docC.document.id, results: claimResults(textA, t4),
    });
    const c3 = third.accepted.find((claim) => claim.factKey === "deadline");
    assert.ok(c3, "another publisher states the same fact");
    assert.equal(c3.supersededAt ?? null, null);
    assert.deepEqual(third.supersededClaimIds, [], "a different source never supersedes this source's claim");
    const [c2Final] = await db.select().from(factClaimsTable).where(eq(factClaimsTable.id, c2.id));
    assert.equal(c2Final.supersededAt, null, "another source's claim never retires this source's current claim");
    assert.equal(c2Final.lastConfirmedAt.getTime(), t4.getTime(), "the current claim keeps its confirmation");
    const [c1Final] = await db.select().from(factClaimsTable).where(eq(factClaimsTable.id, c1.id));
    assert.equal(c1Final.supersededAt.getTime(), t2.getTime(), "the retired claim keeps its retirement record");
    assert.equal(c1Final.supersededByClaimId, c2.id);
  } finally {
    await cleanup(m, {
      opportunityIds: [opportunityId],
      userIds: [userId],
      documentUrls: [urlA, urlC],
    });
  }
});

test("J. claims project into public evidence without leaking hidden content", { skip }, async () => {
  const m = await loadModules();
  const {
    db, usersTable, agentRunsTable, opportunitiesTable, opportunitySourcesTable, evidenceRecordsTable,
    factClaimsTable, researchRunOpportunitiesTable, opportunityRequirementsTable, recordDocument,
    provenanceSchemaReady, provenanceHardeningReady, projectOpportunityEvidence, toEvidenceDto,
    getOpportunityDetail,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const ownerId = `prov_j_owner_${suffix}`;
  const strangerId = `prov_j_other_${suffix}`;
  const runId = randomUUID();
  const opportunityId = randomUUID();
  const observedAt = new Date("2026-10-31T10:00:00Z");
  const marker = `CONFIDENTIAL_INTERNAL_MARKER_${suffix}`;
  const secretValue = `Private eligibility text ${suffix} that must never leak.`;

  const sources = {
    main: randomUUID(),
    corroborating: randomUUID(),
    copy: randomUUID(),
    private: randomUUID(),
    linkOnly: randomUUID(),
    undated: randomUUID(),
  };
  const urls = Object.fromEntries(
    Object.entries(sources).map(([name, id]) => [name, `https://${name === "main" ? "database" : name}.example-${name.slice(0, 3)}.org/${suffix}/${name}`]),
  );
  const evidenceIds = {
    linked: randomUUID(),
    legacy: randomUUID(),
    private: randomUUID(),
    superseded: randomUUID(),
    linkOnly: randomUUID(),
  };
  const claimIds = {
    undatedDeadline: randomUUID(),
    undatedDescription: randomUUID(),
    superseded: randomUUID(),
    rejected: randomUUID(),
    corroborating: randomUUID(),
    copy: randomUUID(),
    private: randomUUID(),
    linkOnly: randomUUID(),
  };
  const documentUrls = Object.values(urls);

  const insertSource = (id, url, domain, extra) => db.insert(opportunitySourcesTable).values({
    id,
    opportunityId,
    url,
    title: `Source ${id.slice(0, 4)}`,
    domain,
    sourceType: "opportunity",
    sourceRole: "supporting",
    authority: "third_party_structured",
    visibility: "public",
    reusePolicy: "quote_only",
    independenceStatus: "independent",
    independenceGroup: `domain:${domain.replace(/^www\./, "")}`,
    retrievedAt: observedAt,
    firstSeenAt: observedAt,
    lastSeenAt: observedAt,
    ...extra,
  });

  const insertClaim = (id, sourceId, documentId, input) => db.insert(factClaimsTable).values({
    id,
    opportunityId,
    sourceId,
    documentId,
    factKey: input.factKey,
    originalValue: input.value,
    valueText: input.value,
    normalizedValue: input.normalized ?? input.value,
    quote: input.quote ?? `the page states ${input.factKey}`,
    confidence: "0.800",
    claimStatus: input.status ?? "stated",
    extractionMethod: "deterministic_rule",
    extractorVersion: "test-1",
    observedAt,
    extractedAt: observedAt,
    lastConfirmedAt: input.lastConfirmedAt ?? observedAt,
    supersededAt: input.supersededAt ?? null,
    supersededByClaimId: input.supersededByClaimId ?? null,
    rejectionReason: input.rejectionReason ?? null,
    rejectedAt: input.rejectedAt ?? null,
  });

  try {
    await db.insert(usersTable).values([{ id: ownerId }, { id: strangerId }]);
    await db.insert(agentRunsTable).values({ id: runId, userId: ownerId, goal: "Projection", status: "completed", providerStatus: "available" });
    await db.insert(opportunitiesTable).values(opportunityValues(opportunityId, `Projection Fellowship ${suffix}`, suffix));
    await insertSource(sources.main, urls.main, "database.example-mai.org", { independenceGroup: "domain:example.org" });
    await insertSource(sources.corroborating, urls.corroborating, "corroborating.example-cor.net", { independenceGroup: "domain:other.net" });
    await insertSource(sources.copy, urls.copy, "copy.example-cop.com", {
      independenceStatus: "syndicated_copy", independenceGroup: "domain:example.org",
    });
    await insertSource(sources.private, urls.private, "private.example-pri.org", {
      visibility: "run_private", reusePolicy: "excerpt", independenceStatus: "unknown", independenceGroup: null,
    });
    await insertSource(sources.linkOnly, urls.linkOnly, "linkonly.example-lin.org", { reusePolicy: "link_only" });
    await insertSource(sources.undated, urls.undated, "undated.example-und.org");
    await db.insert(researchRunOpportunitiesTable).values({
      id: randomUUID(), runId, opportunityId, sourceId: sources.private, discoveryUrl: urls.private,
    });

    const documents = {};
    for (const [name, url] of Object.entries(urls)) {
      const recorded = await recordDocument(db, {
        canonicalUrl: url,
        title: `Source ${name}`,
        domain: new URL(url).hostname,
        retrievedAt: observedAt,
        textContent: `${marker} ${suffix}. Applications close on 30 November 2026 and the page describes ${name}.`,
        cycleState: name === "undated" ? "unknown" : "current",
      });
      documents[name] = recorded.document;
    }

    await insertClaim(randomUUID(), sources.main, documents.main.id, {
      factKey: "deadline", value: "Applications close on 30 November 2026.", normalized: "2026-11-30",
      quote: "Applications close on 30 November 2026.",
    });
    const [mainDeadline] = await db.select().from(factClaimsTable)
      .where(and(
        eq(factClaimsTable.opportunityId, opportunityId),
        eq(factClaimsTable.sourceId, sources.main),
        eq(factClaimsTable.factKey, "deadline"),
      ));
    await insertClaim(claimIds.corroborating, sources.corroborating, documents.corroborating.id, {
      factKey: "deadline", value: "Deadline: 30 November 2026", normalized: "2026-11-30",
    });
    await insertClaim(claimIds.copy, sources.copy, documents.copy.id, {
      factKey: "deadline", value: "Deadline 30 November 2026", normalized: "2026-11-30",
    });
    await insertClaim(claimIds.private, sources.private, documents.private.id, {
      factKey: "eligibility.countries", value: secretValue,
    });
    await insertClaim(claimIds.linkOnly, sources.linkOnly, documents.linkOnly.id, {
      factKey: "cost.amount", value: "EUR 500",
    });
    await insertClaim(claimIds.undatedDeadline, sources.undated, documents.undated.id, {
      factKey: "deadline", value: "Applications closed on 30 November 2025.", normalized: "2025-11-30",
    });
    await insertClaim(claimIds.undatedDescription, sources.undated, documents.undated.id, {
      factKey: "description", value: "A fellowship page without a current cycle.",
    });
    const costReplacementId = randomUUID();
    await insertClaim(costReplacementId, sources.main, documents.main.id, {
      factKey: "cost.amount", value: "EUR 450 for the current cohort",
    });
    await insertClaim(claimIds.superseded, sources.main, documents.main.id, {
      factKey: "cost.amount", value: "EUR 400", status: "stated",
      supersededAt: observedAt, supersededByClaimId: costReplacementId,
    });
    await insertClaim(claimIds.rejected, sources.main, documents.main.id, {
      factKey: "organizer.name",
      value: "Invented Organizer",
      normalized: null,
      status: "rejected",
      rejectionReason: "locator_invalid",
      rejectedAt: observedAt,
    });

    await db.insert(evidenceRecordsTable).values([
      {
        id: evidenceIds.linked, opportunityId, sourceId: sources.main, documentId: documents.main.id,
        factClaimId: mainDeadline.id, field: "deadline", value: "Applications close on 30 November 2026.",
        sourceUrl: urls.main, sourceTitle: "Source main", sourceType: "opportunity", retrievedAt: observedAt,
        confidence: "0.800", quote: "Applications close on 30 November 2026.", evidenceStatus: "source_supported",
      },
      {
        id: evidenceIds.legacy, opportunityId, sourceId: sources.main, field: "organizer.name",
        value: "Example Foundation", sourceUrl: urls.main, sourceTitle: "Source main", sourceType: "opportunity",
        retrievedAt: observedAt, confidence: "0.600", quote: "run by Example Foundation",
        evidenceStatus: "source_supported",
      },
      {
        id: evidenceIds.private, opportunityId, sourceId: sources.private, documentId: documents.private.id,
        factClaimId: claimIds.private, field: "eligibility.countries", value: secretValue,
        sourceUrl: urls.private, sourceTitle: "Source private", sourceType: "opportunity", retrievedAt: observedAt,
        confidence: "0.800", quote: secretValue, evidenceStatus: "source_supported",
      },
      {
        id: evidenceIds.superseded, opportunityId, sourceId: sources.main, documentId: documents.main.id,
        factClaimId: claimIds.superseded, field: "cost.amount", value: "EUR 400",
        sourceUrl: urls.main, sourceTitle: "Source main", sourceType: "opportunity", retrievedAt: observedAt,
        confidence: "0.800", quote: "EUR 400", evidenceStatus: "superseded",
      },
      {
        id: evidenceIds.linkOnly, opportunityId, sourceId: sources.linkOnly, documentId: documents.linkOnly.id,
        factClaimId: claimIds.linkOnly, field: "cost.amount", value: "EUR 500",
        sourceUrl: urls.linkOnly, sourceTitle: "Source linkOnly", sourceType: "opportunity", retrievedAt: observedAt,
        confidence: "0.800", quote: "EUR 500", evidenceStatus: "source_supported",
      },
    ]);
    await db.insert(opportunityRequirementsTable).values({
      id: randomUUID(),
      opportunityId,
      label: "Deadline",
      description: "The published application deadline.",
      isMandatory: true,
      evidenceIds: [evidenceIds.linked, evidenceIds.private, evidenceIds.superseded, `missing_${suffix}`],
    });

    const provenanceReady = await provenanceSchemaReady(db);
    const hardeningReady = await provenanceHardeningReady(db);
    assert.equal(provenanceReady, true, "the disposable test database carries 0003");
    assert.equal(hardeningReady, true, "the disposable test database carries 0004");

    const project = (userId, referenced) => projectOpportunityEvidence({
      opportunityId,
      userId,
      provenanceReady,
      hardeningReady,
      referencedEvidenceIds: new Set(referenced),
    });

    const owner = await project(ownerId, [evidenceIds.linked, evidenceIds.private]);
    const ownerIds = owner.evidence.map((item) => item.id);
    const byId = new Map(owner.evidence.map((item) => [item.id, item]));
    assert.equal(byId.get(evidenceIds.linked).field, "deadline", "the historical evidence id is preserved");
    assert.equal(byId.get(evidenceIds.linked).value, "Applications close on 30 November 2026.");
    assert.equal(byId.get(evidenceIds.legacy).value, "run by Example Foundation",
      "a claim-less quote_only row exposes its verbatim quote");
    assert.equal(byId.get(`claim:${claimIds.undatedDescription}`) !== undefined, true);
    assert.equal(ownerIds.includes(evidenceIds.linkOnly), false, "link_only content is withheld in SQL");
    assert.equal(ownerIds.includes(`claim:${claimIds.linkOnly}`), false);
    assert.equal(ownerIds.includes(evidenceIds.superseded), false, "an unreferenced superseded claim is not shown");
    assert.deepEqual(owner.droppedEvidenceIds, [evidenceIds.superseded]);
    assert.equal(byId.get(evidenceIds.private).value, secretValue,
      "the owner still reads their own run's private excerpt");
    assert.equal(ownerIds.includes(`claim:${claimIds.rejected}`), false, "a rejected claim is never projected");

    assert.equal(byId.get(evidenceIds.linked).authority, "third_party_structured");
    assert.equal(byId.get(evidenceIds.linked).corroborationCount, 1, "one other independent publisher group agrees");
    assert.ok(byId.get(`claim:${claimIds.copy}`), "a syndicated copy is still attributable");
    assert.equal(byId.get(`claim:${claimIds.copy}`).corroborationCount, 0, "a copy reports no support of its own");
    assert.equal(byId.get(`claim:${claimIds.corroborating}`).corroborationCount, 1);
    assert.equal(byId.get(`claim:${claimIds.undatedDeadline}`).authority, "unknown", "an out-of-cycle page loses fact authority");
    assert.equal(byId.get(`claim:${claimIds.undatedDescription}`).authority, "third_party_structured", "a timeless fact keeps it");
    assert.equal(byId.get(evidenceIds.legacy).authority, "unknown", "a row with no claim has no fact authority");
    assert.equal(byId.get(evidenceIds.linked).evidenceStatus, "source_supported");
    assert.equal(byId.get(evidenceIds.linked).lastConfirmedAt.getTime(), observedAt.getTime());

    const stranger = await project(strangerId, [evidenceIds.linked, evidenceIds.private, evidenceIds.superseded]);
    const strangerIds = stranger.evidence.map((item) => item.id);
    assert.equal(strangerIds.includes(evidenceIds.private), false, "run_private content never reaches another user");
    assert.equal(strangerIds.includes(`claim:${claimIds.private}`), false);
    assert.equal(strangerIds.includes(evidenceIds.linked), true);
    assert.equal(strangerIds.includes(evidenceIds.superseded), true, "a referenced superseded claim is still attributable");
    assert.equal(byId.get(evidenceIds.superseded) === undefined, true);
    assert.equal(stranger.evidence.find((item) => item.id === evidenceIds.superseded).evidenceStatus, "superseded");
    assert.equal(stranger.droppedEvidenceIds.length, 0);
    const leaked = JSON.stringify(stranger.evidence);
    assert.equal(leaked.includes(secretValue), false);
    assert.equal(leaked.includes(urls.private), false);
    assert.equal(leaked.includes(marker), false, "document text is never read into the projection");

    const dto = toEvidenceDto(stranger.evidence[0]);
    assert.deepEqual(
      Object.keys(dto).sort(),
      ["confidence", "evidenceStatus", "field", "id", "quote", "retrievedAt", "sourceTitle", "sourceType", "sourceUrl", "value"],
    );
    assert.equal(typeof dto.retrievedAt, "string");
    assert.equal("authority" in dto, false, "unapproved fields stay out of the public contract");
    assert.equal("corroborationCount" in dto, false);

    const [opportunityRow] = await db.select().from(opportunitiesTable)
      .where(eq(opportunitiesTable.id, opportunityId));
    const detail = await getOpportunityDetail(strangerId, opportunityRow);
    assert.deepEqual(detail.requirements[0].evidenceIds, [evidenceIds.linked, evidenceIds.superseded]);
    assert.equal(JSON.stringify(detail).includes(secretValue), false);
    assert.equal(JSON.stringify(detail).includes(marker), false);
    assert.equal(detail.evidence.every((item) => typeof item.retrievedAt === "string"), true);
    assert.equal(detail.sources.some((source) => source.id === sources.private), false);
  } finally {
    await cleanup(m, {
      opportunityIds: [opportunityId],
      runIds: [runId],
      userIds: [ownerId, strangerId],
      documentUrls,
    });
  }
});

test("K. corrective backfill 0006 links safely and repairs legacy semantics", { skip }, async () => {
  const m = await loadModules();
  const {
    db, pool, usersTable, opportunitiesTable, opportunitySourcesTable, sourceDocumentsTable,
    evidenceRecordsTable, factClaimsTable, sourceEventsTable,
  } = m;
  const suffix = randomUUID().slice(0, 8);
  const userId = `prov_k_user_${suffix}`;
  const md5 = (value) => createHash("md5").update(value).digest("hex");
  const legacySourceId = (evidenceId) => md5(`legacy-src:${evidenceId}`);
  const legacyClaimId = (sourceId, field, value) => md5(`legacy-claim:${sourceId}:${field}:${md5(value)}`);
  const ambiguousUrl = `https://example.org/${suffix}/ambiguous`;
  const ambiguousEvidenceIds = [
    `${suffix}-amb-a`,
    `${suffix}-amb-b`,
  ];
  const uniqueUrl = `https://example.org/${suffix}/unique?utm_source=news`;
  const uniqueEvidenceUrl = `https://example.org/${suffix}/unique`;
  const stipendUrl = `https://example.org/${suffix}/stipend`;
  const uniqueEvidenceId = `${suffix}-uniq`;
  const unsupportedEvidenceId = `${suffix}-stipend`;
  const ambiguousText = "A fee of one thousand euros per month.";
  const uniqueText = "  A   canonical   equivalence   description.  ";
  const unsupportedText = "A stipend value the fact keys do not cover.";
  const deadlineEvidenceId = `${suffix}-deadline`;
  const deadlineUrl = `https://example.org/${suffix}/deadline`;
  const deadlineText = "Applications close on 31 October 2026.";
  const promotedSourceId = `${suffix}-promoted`;
  const promotedUrl = `https://example.org/${suffix}/promoted`;
  const retrievedAt = new Date("2026-10-01T09:00:00Z");
  const opportunityIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  const insertEvidence = (id, opportunityId, field, value, sourceUrl) => db
    .insert(evidenceRecordsTable).values({
      id,
      opportunityId,
      field,
      value,
      sourceUrl,
      sourceTitle: `Legacy ${field}`,
      sourceType: "discovery",
      retrievedAt,
      confidence: "0.700",
      quote: value,
      evidenceStatus: "source_supported",
    });

  const snapshot = async () => {
    const [sources] = await db.select({ count: sql`count(*)::int` }).from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, opportunityIds));
    const [documents] = await db.select({ count: sql`count(*)::int` }).from(sourceDocumentsTable)
      .where(inArray(sourceDocumentsTable.canonicalUrl, [
        ambiguousUrl, `${ambiguousUrl}#fragment`, `${ambiguousUrl}?utm_source=x`, uniqueUrl,
        uniqueEvidenceUrl, deadlineUrl, promotedUrl, stipendUrl,
      ]));
    const [claims] = await db.select({ count: sql`count(*)::int` }).from(factClaimsTable)
      .where(inArray(factClaimsTable.opportunityId, opportunityIds));
    const [events] = await db.select({ count: sql`count(*)::int` }).from(sourceEventsTable)
      .where(inArray(sourceEventsTable.sourceId, [promotedSourceId]));
    return { sources: sources.count, documents: documents.count, claims: claims.count, events: events.count };
  };

  try {
    await db.insert(usersTable).values({ id: userId });
    await db.insert(opportunitiesTable).values([
      opportunityValues(opportunityIds[0], `Ambiguous ${suffix}`, suffix),
      opportunityValues(opportunityIds[1], `Unique ${suffix}`, suffix),
      opportunityValues(opportunityIds[2], `Stipend ${suffix}`, suffix),
      opportunityValues(opportunityIds[3], `Deadline ${suffix}`, suffix),
      opportunityValues(opportunityIds[4], `Promoted ${suffix}`, suffix),
    ]);

    await db.insert(opportunitySourcesTable).values([
      {
        id: `${suffix}-amb-a`, opportunityId: opportunityIds[0], url: `${ambiguousUrl}?utm_source=x`,
        title: "Ambiguous A", domain: "example.org", sourceType: "discovery", sourceRole: "discovery",
        retrievedAt,
      },
      {
        id: `${suffix}-amb-b`, opportunityId: opportunityIds[0], url: `${ambiguousUrl}#fragment`,
        title: "Ambiguous B", domain: "example.org", sourceType: "discovery", sourceRole: "discovery",
        retrievedAt,
      },
      {
        id: `${suffix}-uniq`, opportunityId: opportunityIds[1], url: uniqueUrl,
        title: "Unique", domain: "example.org", sourceType: "discovery", sourceRole: "discovery",
        retrievedAt,
      },
      {
        id: promotedSourceId, opportunityId: opportunityIds[4], url: promotedUrl,
        title: "Promoted legacy official", domain: "example.org", sourceType: "official", sourceRole: "official",
        retrievedAt, visibility: "public", authority: "unknown", independenceStatus: "unknown",
      },
    ]);
    await insertEvidence(ambiguousEvidenceIds[0], opportunityIds[0], "description", ambiguousText, ambiguousUrl);
    await insertEvidence(ambiguousEvidenceIds[1], opportunityIds[0], "description", `${ambiguousText} Second orphan.`, `${ambiguousUrl}?`);
    await insertEvidence(uniqueEvidenceId, opportunityIds[1], "description", uniqueText, uniqueEvidenceUrl);
    await insertEvidence(unsupportedEvidenceId, opportunityIds[2], "cost.stipend", unsupportedText, stipendUrl);
    await insertEvidence(deadlineEvidenceId, opportunityIds[3], "deadline", deadlineText, deadlineUrl);

    await pool.query(correctiveSql);

    const ambRows = await db.select().from(evidenceRecordsTable)
      .where(inArray(evidenceRecordsTable.id, ambiguousEvidenceIds));
    for (const row of ambRows) {
      assert.equal(row.sourceId, null, "an ambiguous canonical match is never guessed");
      assert.equal(row.factClaimId, null);
      assert.equal(
        (await db.select().from(opportunitySourcesTable)
          .where(eq(opportunitySourcesTable.id, legacySourceId(row.id)))).length,
        0,
        "no synthetic source is invented when a canonical match exists, even if ambiguous",
      );
    }

    const [uniqueRow] = await db.select().from(evidenceRecordsTable)
      .where(eq(evidenceRecordsTable.id, uniqueEvidenceId));
    assert.equal(uniqueRow.sourceId, `${suffix}-uniq`, "an unambiguous canonical match reuses the existing source");
    const [uniqueSource] = await db.select().from(opportunitySourcesTable)
      .where(eq(opportunitySourcesTable.id, `${suffix}-uniq`));
    assert.ok(uniqueSource.documentId, "the legacy source gains one immutable document");
    const [uniqueClaim] = await db.select().from(factClaimsTable)
      .where(eq(factClaimsTable.id, uniqueRow.factClaimId));
    assert.equal(uniqueClaim.factKey, "description");
    assert.equal(uniqueClaim.claimStatus, "stated");
    assert.equal(uniqueClaim.normalizedValue, "A canonical equivalence description.", "only whitespace is collapsed");
    assert.equal(uniqueClaim.originalValue, uniqueRow.value);

    const [unsupportedRow] = await db.select().from(evidenceRecordsTable)
      .where(eq(evidenceRecordsTable.id, unsupportedEvidenceId));
    assert.equal(unsupportedRow.sourceId, legacySourceId(unsupportedEvidenceId), "no match leaves the synthetic source");
    assert.equal(unsupportedRow.factClaimId, null);
    assert.equal(
      (await db.select().from(factClaimsTable)
        .where(eq(factClaimsTable.opportunityId, opportunityIds[2]))).length,
      0,
      "an unsupported fact key creates no claim",
    );

    const [deadlineRow] = await db.select().from(evidenceRecordsTable)
      .where(eq(evidenceRecordsTable.id, deadlineEvidenceId));
    const [deadlineClaim] = await db.select().from(factClaimsTable)
      .where(eq(factClaimsTable.id, deadlineRow.factClaimId));
    assert.equal(deadlineClaim.factKey, "deadline");
    assert.equal(deadlineClaim.claimStatus, "ambiguous", "specialized normalization was never performed");
    assert.equal(deadlineClaim.normalizedValue, null, "so no normalized value is invented");

    const promotedEvents = await db.select().from(sourceEventsTable)
      .where(and(eq(sourceEventsTable.sourceId, promotedSourceId), eq(sourceEventsTable.eventType, "visibility_changed")));
    assert.equal(promotedEvents.length, 1, "the legacy promotion is recorded");
    assert.equal(promotedEvents[0].details.backfill, true);
    assert.equal(promotedEvents[0].details.reason, "legacy_official_promotion");

    const before = await snapshot();
    await pool.query(correctiveSql);
    const afterFirstRerun = await snapshot();
    assert.deepEqual(afterFirstRerun, before, "a second run changes nothing");

    const [unsupportedSource] = await db.select().from(opportunitySourcesTable)
      .where(eq(opportunitySourcesTable.id, unsupportedRow.sourceId));
    assert.ok(unsupportedSource.documentId, "the synthetic source gains one immutable document");
    await db.insert(factClaimsTable).values({
      id: legacyClaimId(unsupportedRow.sourceId, "cost.stipend", unsupportedText),
      opportunityId: opportunityIds[2],
      sourceId: unsupportedRow.sourceId,
      documentId: unsupportedSource.documentId,
      factKey: "cost.stipend",
      originalValue: unsupportedText,
      valueText: unsupportedText,
      normalizedValue: "1000",
      quote: unsupportedText,
      confidence: "0.700",
      claimStatus: "stated",
      extractionMethod: "legacy_backfill",
      extractorVersion: "legacy_backfill",
      observedAt: retrievedAt,
      extractedAt: retrievedAt,
      lastConfirmedAt: retrievedAt,
    });
    await pool.query(correctiveSql);
    const [repaired] = await db.select().from(factClaimsTable)
      .where(eq(factClaimsTable.id, legacyClaimId(unsupportedRow.sourceId, "cost.stipend", unsupportedText)));
    assert.ok(repaired, "the history row is kept, not deleted");
    assert.equal(repaired.claimStatus, "rejected");
    assert.equal(repaired.rejectionReason, "unsupported_fact_key");
    assert.equal(repaired.rejectedBy, "migration_0006");
    assert.equal(repaired.normalizedValue, null);
    assert.equal(repaired.originalValue, unsupportedText);

    const afterSecondRerun = await snapshot();
    assert.equal(afterSecondRerun.sources, afterFirstRerun.sources);
    assert.equal(afterSecondRerun.documents, afterFirstRerun.documents);
    assert.equal(afterSecondRerun.claims, afterFirstRerun.claims + 1, "only the deliberately seeded legacy claim was added");
    assert.equal(afterSecondRerun.events, afterFirstRerun.events);
    const survivingOpportunities = await db.select({ id: opportunitiesTable.id }).from(opportunitiesTable)
      .where(inArray(opportunitiesTable.id, opportunityIds));
    assert.equal(survivingOpportunities.length, opportunityIds.length, "no opportunity is merged or removed");
    const survivingEvidence = await db.select().from(evidenceRecordsTable)
      .where(inArray(evidenceRecordsTable.opportunityId, opportunityIds));
    assert.equal(survivingEvidence.length, 5);
    assert.equal(
      survivingEvidence.find((row) => row.id === ambiguousEvidenceIds[1]).value,
      `${ambiguousText} Second orphan.`,
      "evidence content is never rewritten",
    );
  } finally {
    await cleanup(m, {
      opportunityIds,
      userIds: [userId],
      documentUrls: [
        ambiguousUrl, `${ambiguousUrl}?`, `${ambiguousUrl}?utm_source=x`, `${ambiguousUrl}#fragment`,
        uniqueUrl, uniqueEvidenceUrl, deadlineUrl, promotedUrl, stipendUrl,
      ],
    });
  }
});

test("L. the corrected role constraint keeps every role and rejects an unknown one", { skip }, async () => {
  const m = await loadModules();
  const { db, pool, opportunitiesTable, opportunitySourcesTable } = m;
  const suffix = randomUUID().slice(0, 8);
  const opportunityId = randomUUID();
  const retrievedAt = new Date("2026-10-31T10:00:00Z");
  const roles = ["discovery", "official", "supporting", "secondary", "corroborating"];

  const catalog = async () => (await pool.query(
    `select conname, convalidated, pg_get_constraintdef(oid) as definition
       from pg_constraint
      where conrelid = 'opportunity_sources'::regclass
        and conname = 'opportunity_sources_role_check'`,
  )).rows;
  const insertSource = (sourceRole) => db.insert(opportunitySourcesTable).values({
    id: randomUUID(),
    opportunityId,
    url: `https://example.org/${suffix}/role-${sourceRole.replace(/[^a-z]/g, "")}`,
    title: `Role ${sourceRole}`,
    domain: "example.org",
    sourceType: "opportunity",
    sourceRole,
    retrievedAt,
  });

  try {
    await db.insert(opportunitiesTable).values(opportunityValues(opportunityId, `Role Matrix Fellowship ${suffix}`, suffix));

    const before = await catalog();
    assert.equal(before.length, 1, "the role check exists exactly once");
    assert.equal(before[0].convalidated, true, "an unvalidated constraint would not protect writes");
    for (const role of roles) {
      assert.equal(before[0].definition.includes(`'${role}'`), true, `${role} stays allowed by the replacement`);
    }

    for (const role of roles) await insertSource(role);
    const stored = await db.select().from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, [opportunityId]));
    assert.deepEqual(stored.map((row) => row.sourceRole).sort(), [...roles].sort());

    let violation;
    try {
      await insertSource("official_verification");
    } catch (error) {
      violation = error;
    }
    assert.ok(violation, "a role outside the allowed set is refused by the database");
    const causes = [];
    for (let error = violation, depth = 0; error && depth < 4; error = error.cause, depth += 1) {
      causes.push(String(error.message));
    }
    assert.equal(
      causes.some((message) => message.includes("opportunity_sources_role_check")),
      true,
      "the refusal comes from the role constraint, not from application validation",
    );

    await pool.query(roleConstraintSql);
    const after = await catalog();
    assert.equal(after.length, 1, "re-applying 0005 does not duplicate the constraint");
    assert.equal(after[0].convalidated, true, "re-applying 0005 never leaves it invalid");
    assert.equal(after[0].definition, before[0].definition, "re-applying 0005 does not rewrite the allowed set");
    const stillStored = await db.select({ id: opportunitySourcesTable.id }).from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, [opportunityId]));
    assert.equal(stillStored.length, roles.length, "no existing row is rewritten or dropped");
  } finally {
    await cleanup(m, { opportunityIds: [opportunityId] });
  }
});
