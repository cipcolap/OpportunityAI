import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { and, eq, inArray, or, sql } from "drizzle-orm";

register("./test/ts-extension-hooks.mjs", import.meta.url);

import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import { pagePublicationSignals } from "./test/publication-fixture.mjs";
import { setApprovedPublisherDomains } from "./test/discovery-fixtures.mjs";

/**
 * The same generated response contracts the routes parse their bodies with.
 * The package entry point is a bundler-style extension-less specifier, so the
 * generated module is addressed by path instead.
 */
const { GetOpportunityResponse, ListOpportunitiesResponse } = await import(
  new URL("../../../../lib/api-zod/src/generated/api.ts", import.meta.url).href
);

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

// Publication is a precondition of this suite, not its subject: facts only reach
// the shared row from a public source, so the fixture plays the operator who
// approved the one host its program pages are served from.
setApprovedPublisherDomains("program.example.org");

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
  const authority = await import("./provenance/authority.ts");
  const projection = await import("./provenance/fact-projection.ts");
  const notifications = await import("./notifications.ts");
  return {
    ...dbModule,
    ...domain,
    ...persist,
    ...jobRunner,
    ...candidateModule,
    ...repository,
    ...claims,
    ...authority,
    ...projection,
    ...notifications,
  };
}

const PUBLISHER = "Example Foundation";
const DAY = 86_400_000;

/** Deadlines are computed from the wall clock so the suite never rots. */
function isoDateIn(days) {
  return new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
}

function opportunityValues(id, title, suffix, overrides = {}) {
  return {
    id,
    title,
    slug: `projection-${suffix}-${id.slice(0, 8)}`,
    type: "fellowship",
    description: "A source-backed opportunity used by projection tests.",
    organizerName: PUBLISHER,
    officialUrl: `https://example.org/${suffix}/program`,
    deadlineType: "unknown",
    eligibilityStatus: "unknown",
    availabilityStatus: "unverified",
    ...overrides,
  };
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

async function cleanup(m, fixture) {
  const {
    db, opportunitySourcesTable, sourceEventsTable, factClaimsTable, evidenceRecordsTable,
    researchRunOpportunitiesTable, opportunityIdentityDecisionsTable, sourceDocumentsTable,
    researchCandidatesTable, candidateDiscoveriesTable, researchJobsTable, agentRunsTable,
    savedOpportunitiesTable, applicationPlansTable, applicationTasksTable, matchResultsTable,
    opportunityRequirementsTable, opportunityEligibilityTable, userProfilesTable,
    opportunitiesTable, usersTable,
  } = m;
  const { opportunityIds = [], runIds = [], userIds = [], documentUrls = [] } = fixture;
  if (opportunityIds.length) {
    const sourceIds = db.select({ id: opportunitySourcesTable.id }).from(opportunitySourcesTable)
      .where(inArray(opportunitySourcesTable.opportunityId, opportunityIds));
    await db.delete(sourceEventsTable).where(inArray(sourceEventsTable.sourceId, sourceIds));
    await db.delete(factClaimsTable).where(inArray(factClaimsTable.opportunityId, opportunityIds));
    await db.delete(evidenceRecordsTable).where(inArray(evidenceRecordsTable.opportunityId, opportunityIds));
    await db.delete(researchRunOpportunitiesTable).where(inArray(researchRunOpportunitiesTable.opportunityId, opportunityIds));
    await db.delete(opportunityIdentityDecisionsTable).where(or(
      inArray(opportunityIdentityDecisionsTable.createdOpportunityId, opportunityIds),
      inArray(opportunityIdentityDecisionsTable.matchedOpportunityId, opportunityIds),
    ));
    await db.delete(opportunitySourcesTable).where(inArray(opportunitySourcesTable.opportunityId, opportunityIds));
    await db.delete(opportunityRequirementsTable).where(inArray(opportunityRequirementsTable.opportunityId, opportunityIds));
    await db.delete(opportunityEligibilityTable).where(inArray(opportunityEligibilityTable.opportunityId, opportunityIds));
    await db.delete(savedOpportunitiesTable).where(inArray(savedOpportunitiesTable.opportunityId, opportunityIds));
    await db.delete(matchResultsTable).where(inArray(matchResultsTable.opportunityId, opportunityIds));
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
    await db.delete(userProfilesTable).where(inArray(userProfilesTable.userId, userIds));
    await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  }
}

/**
 * One fixture per test: a run, a normalized candidate, and the page text that
 * states every fact the projection is expected to read. Everything below goes
 * through the real pipeline and the real claim writers.
 */
async function fixture(m, { titleWords = "Projection Fellowship", suffix = randomUUID().slice(0, 8) } = {}) {
  const { db, usersTable, agentRunsTable, normalizeCandidate, ensureCandidate } = m;
  const userId = `proj_${suffix}_user`;
  const runId = randomUUID();
  const url = `https://program.example.org/${suffix}/apply`;
  const title = `${titleWords} ${suffix}`;
  const applyUrl = `https://apply.example.org/programs/${suffix}`;
  const observedAt = new Date(Date.now() - 3 * DAY);
  const publishedAt = new Date(Date.now() - 7 * DAY);
  const opportunityIds = [];

  await db.insert(usersTable).values({ id: userId });
  await db.insert(agentRunsTable).values({
    id: runId, userId, goal: "Projection", status: "running", providerStatus: "available",
  });
  const candidate = normalizeCandidate({
    title, url, snippet: "Projection fixture.", domain: new URL(url).hostname,
    sourceKey: "tavily", rawMetadata: { retrievalMethod: "web_search" },
  });
  const { row, discovery } = await ensureCandidate(runId, candidate, undefined, {
    provenanceReady: true, observedAt,
  });

  return {
    db, userId, runId, url, title, suffix, applyUrl, observedAt, publishedAt,
    candidate, candidateId: row.id, discoveryId: discovery.id, opportunityIds,
    documentUrls: [url],
    // `cleanup` works on the plural lists, so a fixture that only named its own
    // run and user with the singular keys left both behind.
    runIds: [runId], userIds: [userId],
  };
}

function programText(ctx, deadline, extraSentences = []) {
  return [
    `${ctx.title}.`,
    `Applications close on ${deadline}.`,
    ...extraSentences,
    `Apply at ${ctx.applyUrl}`,
  ].join(" ");
}

const ELIGIBILITY_SENTENCES = [
  "Open to applicants from Indonesia, Vietnam.",
  "The programme covers computer science, climate.",
  "Sessions run in English, Indonesian.",
  "Applicants must be 21 to 30 years old.",
  "A bachelor's degree is required.",
  "Submit a CV.",
];

const ELIGIBILITY_STRUCTURED_DATA = {
  eligibility: {
    countries: "Indonesia, Vietnam",
    fields: "computer science, climate",
    languages: "English, Indonesian",
    age_min: "21",
    age_max: "30",
    education: "A bachelor's degree is required.",
  },
  requirements: { cv: "Submit a CV." },
};

async function fetchPage(m, ctx, { deadline, extraSentences = [], retrievedAt, provenance = {}, links, publisher = PUBLISHER, declares = true } = {}) {
  const text = programText(ctx, deadline, extraSentences);
  const bundle = await m.persistSourcePage({
    runId: ctx.runId,
    candidate: ctx.candidate,
    page: pageView(ctx.url, ctx.title, text, retrievedAt ?? ctx.observedAt, {
      publisherName: publisher,
      links: links ?? [{ title: "Apply now", url: ctx.applyUrl }],
      // A page that declares nothing about itself yields no signals at all, so
      // the fixture cannot reach an official tier by naming a publisher.
      ...(declares
        ? { publication: pagePublicationSignals({ url: ctx.url, publisher, publishedAt: ctx.publishedAt, title: ctx.title, text }) }
        : {}),
    }),
    classification: "opportunity",
    candidateId: ctx.candidateId,
    discoveryId: ctx.discoveryId,
    sourceKey: "tavily",
    provenance: {
      publisherName: publisher,
      publishedAt: ctx.publishedAt,
      currentCycle: true,
      isPrimaryProgramPage: true,
      termsStatus: "allowed",
      ...provenance,
    },
  });
  if (!ctx.opportunityIds.includes(bundle.opportunity.id)) ctx.opportunityIds.push(bundle.opportunity.id);
  return { ...bundle, bundle, text };
}

function claimCandidate(m, input) {
  const base = {
    valueText: input.originalValue,
    quote: input.quote,
    locator: input.selector
      ? { paragraph: null, charStart: null, charEnd: null, selector: input.selector }
      : {
        paragraph: 0,
        charStart: input.quote ? input.documentText.indexOf(input.quote) : null,
        charEnd: input.quote ? input.documentText.indexOf(input.quote) + input.quote.length : null,
        selector: "text_span",
      },
    claimStatus: "stated",
    extractionMethod: input.extractionMethod ?? "structured_data",
    extractorVersion: m.CLAIM_EXTRACTOR_VERSION,
    observedAt: input.observedAt,
    extractedAt: input.observedAt,
    lastConfirmedAt: input.observedAt,
  };
  return { ...base, ...input, quote: input.quote ?? null };
}

/** The eligibility statements no text rule can read, through the real validator. */
async function persistEligibilityClaims(m, ctx, { opportunityId, sourceId, documentId, text, observedAt }) {
  const rows = [
    ["eligibility.countries", "Indonesia, Vietnam", "indonesia,vietnam", "lowercase-list-v1", "Open to applicants from Indonesia, Vietnam."],
    ["eligibility.fields", "computer science, climate", "climate,computer science", "lowercase-list-v1", "The programme covers computer science, climate."],
    ["eligibility.languages", "English, Indonesian", "english,indonesian", "lowercase-list-v1", "Sessions run in English, Indonesian."],
    ["eligibility.age_min", "21", "21", "integer-v1", "Applicants must be 21 to 30 years old."],
    ["eligibility.age_max", "30", "30", "integer-v1", "Applicants must be 21 to 30 years old."],
    ["eligibility.education", "A bachelor's degree is required.", "A bachelor's degree is required.", "collapse-whitespace-v1", "A bachelor's degree is required."],
    ["requirements.cv", "Submit a CV.", "Submit a CV.", "collapse-whitespace-v1", "Submit a CV."],
  ].map(([factKey, originalValue, normalizedValue, normalizationRule, quote]) => claimCandidate(m, {
    factKey,
    originalValue,
    normalizedValue,
    normalizationRule,
    quote,
    documentText: text,
    selector: `jsonld:${factKey}`,
    observedAt,
    confidence: 0.9,
  }));

  const results = rows.map((row) => m.validateClaimCandidate(row, {
    documentText: text,
    structuredData: ELIGIBILITY_STRUCTURED_DATA,
    currentCycle: true,
  }));
  assert.deepEqual(
    results.filter((result) => result.status !== "accepted").map((result) => [result.claim.factKey, result.reason]),
    [],
    "every fixture claim is accepted by the real validator",
  );
  return m.persistClaimsForDocument(m.db, {
    opportunityId, sourceId, documentId, results,
  });
}

/**
 * A second source on the same opportunity. The pipeline resolves one source per
 * URL, so the source row is inserted directly; its authority tier is the output
 * of the real `evaluateAuthority` for these signals, never a literal, and its
 * claims go through the real validator and writer.
 */
async function addCorroboratingSource(m, ctx, { opportunityId, domain, path, signals, claims, observedAt }) {
  const { db, opportunitySourcesTable } = m;
  const sourceUrl = `https://${domain}/${path}`;
  const evaluation = m.evaluateAuthority({
    pageKind: "program_page",
    ownership: signals.ownership ?? {},
    relevance: { established: true, reason: "Fixture relevance is asserted by the test." },
    currentCycle: true,
    publishedAt: ctx.publishedAt,
    retrievedAt: observedAt,
    ...signals.flags,
  });
  const sourceId = randomUUID();
  await db.insert(opportunitySourcesTable).values({
    id: sourceId,
    opportunityId,
    url: sourceUrl,
    title: ctx.title,
    domain,
    sourceType: "opportunity",
    sourceRole: signals.sourceRole ?? "corroborating",
    authority: evaluation.authority,
    authorityReason: evaluation.ruleId,
    visibility: signals.visibility ?? "public",
    reusePolicy: signals.reusePolicy ?? "quote_only",
    independenceStatus: "independent",
    independenceGroup: `domain:${domain}`,
    retrievedAt: observedAt,
    firstSeenAt: observedAt,
    lastSeenAt: observedAt,
    isActive: true,
  });
  const recorded = await m.recordDocument(db, {
    canonicalUrl: sourceUrl,
    title: ctx.title,
    domain,
    retrievedAt: observedAt,
    textContent: claims.documentText,
    cycleState: "current",
    publisherName: signals.publisherName ?? null,
    publishedAt: ctx.publishedAt,
  });
  ctx.documentUrls.push(sourceUrl);

  const results = claims.rows.map((row) => m.validateClaimCandidate(row, {
    documentText: claims.documentText,
    structuredData: claims.structuredData,
    currentCycle: true,
  }));
  assert.deepEqual(
    results.filter((result) => result.status !== "accepted").map((result) => [result.claim.factKey, result.reason]),
    [],
    "the corroborating source's claims pass the real validator",
  );
  const persisted = await m.persistClaimsForDocument(db, {
    opportunityId, sourceId, documentId: recorded.document.id, results,
  });
  return { sourceId, documentId: recorded.document.id, authority: evaluation.authority, persisted };
}

const rowOf = async (m, opportunityId) => {
  const [row] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId));
  return row;
};

test("1. valid claims from an official page are stored on the opportunity", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const deadline = isoDateIn(30);

  try {
    const { bundle, text } = await fetchPage(m, ctx, { deadline, extraSentences: ELIGIBILITY_SENTENCES });
    const claimRows = await persistEligibilityClaims(m, ctx, {
      opportunityId: bundle.opportunity.id,
      sourceId: bundle.source.id,
      documentId: bundle.document.id,
      text,
      observedAt: ctx.observedAt,
    });
    assert.equal(claimRows.accepted.length, 7);
    const projection = await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);

    const row = await rowOf(m, bundle.opportunity.id);
    assert.equal(row.deadline?.toISOString(), `${deadline}T18:59:59.999Z`, "a date-only deadline closes at Almaty end-of-day");
    assert.equal(row.registrationOpenAt, null, "an unstated registration date is not inferred from the deadline");
    assert.equal(row.programStartAt, null, "program dates are never substituted for the application deadline");
    assert.equal(row.programEndAt, null);
    assert.equal(row.applicationUrl, ctx.applyUrl);
    assert.deepEqual(row.countries, ["indonesia", "vietnam"]);
    assert.deepEqual(row.fields, ["climate", "computer science"]);
    assert.deepEqual(row.languages, ["english", "indonesian"]);
    assert.equal(row.ageMin, 21);
    assert.equal(row.ageMax, 30);
    assert.equal(row.eligibilityStatus, "verified");
    assert.equal(row.availabilityStatus, "open");
    assert.equal(row.deadlineType, "exact");
    assert.equal(row.provenanceStatus, "official_supported");
    assert.ok(row.lastVerifiedAt, "an organizer page confirms the row and says when");
    assert.equal(projection.suppressed.privacy, 0);
    assert.equal(projection.conflicts.length, 0);
    assert.equal(projection.requirementsWritten, 1);
    assert.equal(projection.eligibilityWritten, 1);

    const [requirement] = await m.db.select().from(m.opportunityRequirementsTable)
      .where(eq(m.opportunityRequirementsTable.opportunityId, bundle.opportunity.id));
    assert.equal(requirement.label, "cv");
    assert.equal(requirement.description, "Submit a CV.");
    const [eligibility] = await m.db.select().from(m.opportunityEligibilityTable)
      .where(and(
        eq(m.opportunityEligibilityTable.opportunityId, bundle.opportunity.id),
        eq(m.opportunityEligibilityTable.criterion, "education"),
      ));
    assert.equal(eligibility.criterion, "education");
    assert.equal(eligibility.status, "unknown", "the page states the criterion, it does not grade the applicant");
  } finally {
    await cleanup(m, ctx);
  }
});

test("2. insufficient evidence leaves every projected value unknown", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);

  try {
    const { bundle } = await fetchPage(m, ctx, {
      deadline: isoDateIn(30),
      extraSentences: ELIGIBILITY_SENTENCES,
      publisher: null,
      declares: false,
      provenance: { publisherName: null, publishedAt: null, isPrimaryProgramPage: false },
    });
    const row = await rowOf(m, bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "run_private", "an unowned page is not published");
    assert.equal(row.deadline, null, "a date no one is accountable for is not a fact");
    assert.equal(row.applicationUrl, null);
    assert.deepEqual(row.countries, []);
    assert.deepEqual(row.fields, []);
    assert.deepEqual(row.languages, []);
    assert.equal(row.ageMin, null);
    assert.equal(row.ageMax, null);
    assert.equal(row.costAmount, null);
    assert.equal(row.isFree, null);
    assert.equal(row.eligibilityStatus, "unknown");
    assert.equal(row.availabilityStatus, "unverified");
    assert.equal(row.deadlineType, "unknown");
    assert.equal(row.provenanceStatus, "discovery_only");
    assert.equal(row.lastVerifiedAt, null);
    assert.ok(bundle.provenance.projection.suppressed.privacy > 0, "the suppression is reported, not silent");
  } finally {
    await cleanup(m, ctx);
  }
});

test("3. rejected and superseded claims are never written to the row", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const first = isoDateIn(30);
  const second = isoDateIn(45);

  try {
    const v1 = await fetchPage(m, ctx, { deadline: first });
    const v2 = await fetchPage(m, ctx, { deadline: second, retrievedAt: new Date(Date.now() - DAY) });
    assert.equal((await rowOf(m, ctx.opportunityIds[0])).deadline?.toISOString(), `${second}T18:59:59.999Z`);

    const claims = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.opportunityId, v2.opportunity.id));
    const deadlineClaims = claims.filter((claim) => claim.factKey === "deadline");
    assert.equal(deadlineClaims.length, 2, "the retired value stays in history");
    assert.equal(deadlineClaims.filter((claim) => claim.supersededAt).length, 1);
    assert.equal(deadlineClaims.find((claim) => claim.supersededAt).normalizedValue, first);

    const rejectedCandidate = claimCandidate(m, {
      factKey: "eligibility.age_min",
      originalValue: "17",
      normalizedValue: "17",
      normalizationRule: "integer-v1",
      quote: "Applicants must be 21 to 30 years old.",
      documentText: v2.text,
      observedAt: ctx.observedAt,
      extractionMethod: "deterministic_rule",
    });
    rejectedCandidate.locator = { paragraph: 0, charStart: 9_000, charEnd: 9_040, selector: "text_span" };
    const rejected = m.validateClaimCandidate(rejectedCandidate, { documentText: v2.text, currentCycle: true });
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.reason, "quote_not_verbatim", "the claim is refused by the real validator, not by this test");
    await m.persistClaimsForDocument(m.db, {
      opportunityId: v2.opportunity.id,
      sourceId: v2.source.id,
      documentId: v2.document.id,
      results: [rejected],
    });

    const projection = await m.projectOpportunityFactsLocked(m.db, v2.opportunity.id);
    const row = await rowOf(m, v2.opportunity.id);
    assert.equal(row.ageMin, null, "a claim that failed validation has no column to write");
    assert.equal(row.deadline?.toISOString(), `${second}T18:59:59.999Z`);
    assert.ok(projection.suppressed.lifecycle >= 1, "withdrawn claims are counted");
  } finally {
    await cleanup(m, ctx);
  }
});

test("3a. committed deadline and reopening projections notify tracked users once", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const first = isoDateIn(30);
  const second = isoDateIn(45);

  try {
    const v1 = await fetchPage(m, ctx, { deadline: first });
    await m.db.insert(m.savedOpportunitiesTable).values({
      id: randomUUID(),
      userId: ctx.userId,
      opportunityId: v1.opportunity.id,
    });
    await m.db.insert(m.notificationPreferencesTable).values({
      userId: ctx.userId,
      inAppEnabled: true,
      emailEnabled: false,
      frequency: "immediate",
      deadlineReminderDays: [1],
      categories: ["deadlines"],
      timezone: "UTC",
      locale: "en",
    });
    await m.db.update(m.opportunitiesTable)
      .set({ availabilityStatus: "CLOSED" })
      .where(eq(m.opportunitiesTable.id, v1.opportunity.id));

    const v2 = await fetchPage(m, ctx, {
      deadline: second,
      retrievedAt: new Date(Date.now() - DAY),
    });
    assert.equal(v2.opportunityNotifications.deadlineChanged, true);
    assert.equal(v2.opportunityNotifications.reopened, true);
    let notifications = await m.listNotifications(ctx.userId, 10, new Date());
    assert.deepEqual(
      new Set(notifications.map((item) => item.kind)),
      new Set(["deadline_changed", "reopened"]),
    );
    const notificationIds = new Set(notifications.map((item) => item.id));

    const v3 = await fetchPage(m, ctx, {
      deadline: second,
      retrievedAt: new Date(),
    });
    assert.equal(v3.opportunityNotifications, null);
    notifications = await m.listNotifications(ctx.userId, 10, new Date());
    assert.deepEqual(new Set(notifications.map((item) => item.id)), notificationIds);
  } finally {
    await cleanup(m, ctx);
  }
});

test("4. sources that disagree equally leave the fact unknown instead of picking one", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const first = isoDateIn(30);
  const second = isoDateIn(60);

  try {
    const { bundle } = await fetchPage(m, ctx, { deadline: first });
    assert.equal((await rowOf(m, bundle.opportunity.id)).deadline?.toISOString(), `${first}T18:59:59.999Z`);

    const text = `${ctx.title}. Applications close on ${second}.`;
    await addCorroboratingSource(m, ctx, {
      opportunityId: bundle.opportunity.id,
      domain: "other.example.net",
      path: `${ctx.suffix}/other`,
      observedAt: new Date(Date.now() - DAY),
      signals: {
        ownership: { publisherMetadata: true },
        flags: { isPrimaryProgramPage: true },
        sourceRole: "official",
        publisherName: "Other Foundation",
      },
      claims: {
        documentText: text,
        rows: [claimCandidate(m, {
          factKey: "deadline",
          originalValue: second,
          normalizedValue: second,
          normalizationRule: "iso-date-v1",
          quote: `Applications close on ${second}.`,
          documentText: text,
          observedAt: new Date(Date.now() - DAY),
          extractionMethod: "deterministic_rule",
        })],
      },
    });

    const projection = await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);
    const row = await rowOf(m, bundle.opportunity.id);
    assert.deepEqual(projection.conflicts, ["deadline"]);
    assert.equal(row.deadline, null, "a contested value is not shown as confirmed");
    assert.ok(projection.cleared.includes("deadline"));
    assert.equal(row.availabilityStatus, "unverified");
    assert.equal(row.deadlineType, "unknown");
  } finally {
    await cleanup(m, ctx);
  }
});

test("5. third-party support fills values without upgrading verification", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const deadline = isoDateIn(30);
  const suffixId = randomUUID();

  try {
    await m.db.insert(m.opportunitiesTable).values(opportunityValues(suffixId, `${ctx.title} Third Party`, ctx.suffix));
    const text = `${ctx.title}. Applications close on ${deadline}. Open to applicants from Indonesia, Vietnam.`;
    const structured = await addCorroboratingSource(m, ctx, {
      opportunityId: suffixId,
      domain: "database.example.net",
      path: `${ctx.suffix}/listing`,
      observedAt: ctx.observedAt,
      signals: {
        flags: { structuredDatabase: { hasStructuredData: true, hasEditorialProcess: true } },
        sourceRole: "supporting",
      },
      claims: {
        documentText: text,
        structuredData: {
          eligibility: { countries: "Indonesia, Vietnam" },
          attendance: { deadline },
        },
        rows: [
          claimCandidate(m, {
            factKey: "deadline",
            originalValue: deadline,
            normalizedValue: deadline,
            normalizationRule: "iso-date-v1",
            quote: `Applications close on ${deadline}.`,
            documentText: text,
            selector: "jsonld:attendance.deadline",
            observedAt: ctx.observedAt,
          }),
          claimCandidate(m, {
            factKey: "eligibility.countries",
            originalValue: "Indonesia, Vietnam",
            normalizedValue: "indonesia,vietnam",
            normalizationRule: "lowercase-list-v1",
            quote: "Open to applicants from Indonesia, Vietnam.",
            documentText: text,
            selector: "jsonld:eligibility.countries",
            observedAt: ctx.observedAt,
          }),
        ],
      },
    });
    assert.equal(structured.authority, "third_party_structured", "the tier comes from the real classifier");

    const projection = await m.projectOpportunityFactsLocked(m.db, suffixId);
    const row = await rowOf(m, suffixId);
    assert.equal(row.deadline?.toISOString(), `${deadline}T18:59:59.999Z`, "a stated value is still a value");
    assert.deepEqual(row.countries, ["indonesia", "vietnam"]);
    assert.equal(row.eligibilityStatus, "unverified", "a third party states a fact, it does not verify one");
    assert.notEqual(row.eligibilityStatus, "verified");
    assert.equal(row.availabilityStatus, "unverified", "only an organizer page can open a deadline");
    assert.equal(row.deadlineType, "unknown");
    assert.equal(row.provenanceStatus, "third_party_supported");
    assert.equal(row.lastVerifiedAt, null);
    assert.equal(projection.facts.every((fact) => !fact.officialSupport), true);
  } finally {
    ctx.opportunityIds.push(suffixId);
    await cleanup(m, ctx);
  }
});

test("6. a private source never puts a value on the shared row", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const shared = isoDateIn(30);
  const privateDate = isoDateIn(90);

  try {
    const { bundle } = await fetchPage(m, ctx, { deadline: shared });
    const text = `${ctx.title}. Applications close on ${privateDate}.`;
    await addCorroboratingSource(m, ctx, {
      opportunityId: bundle.opportunity.id,
      domain: "intranet.example.net",
      path: `${ctx.suffix}/private`,
      observedAt: new Date(Date.now() - DAY),
      signals: {
        ownership: { publisherMetadata: true },
        flags: { isPrimaryProgramPage: true },
        visibility: "run_private",
        sourceRole: "official",
      },
      claims: {
        documentText: text,
        rows: [claimCandidate(m, {
          factKey: "deadline",
          originalValue: privateDate,
          normalizedValue: privateDate,
          normalizationRule: "iso-date-v1",
          quote: `Applications close on ${privateDate}.`,
          documentText: text,
          observedAt: new Date(Date.now() - DAY),
          extractionMethod: "deterministic_rule",
        })],
      },
    });

    const projection = await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);
    const row = await rowOf(m, bundle.opportunity.id);
    assert.equal(row.deadline?.toISOString(), `${shared}T18:59:59.999Z`, "the public value stands");
    assert.ok(projection.suppressed.privacy > 0, "the private claim is counted as suppressed");
    assert.equal(JSON.stringify(projection.facts).includes(privateDate), false);
  } finally {
    await cleanup(m, ctx);
  }
});

test("7. a link-only source is attributable but contributes no content", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);

  try {
    const { bundle } = await fetchPage(m, ctx, {
      deadline: isoDateIn(30),
      extraSentences: ELIGIBILITY_SENTENCES,
      provenance: { reusePolicy: "link_only" },
    });
    const row = await rowOf(m, bundle.opportunity.id);
    assert.equal(row.deadline, null, "the reuse rule forbids reproducing the value");
    assert.deepEqual(row.countries, []);
    assert.equal(row.provenanceStatus, "discovery_only");
    assert.ok(bundle.provenance.projection.suppressed.reuse > 0);

    const claims = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.opportunityId, bundle.opportunity.id));
    assert.ok(claims.length > 0, "the claims are still stored for attribution and history");
  } finally {
    await cleanup(m, ctx);
  }
});

test("8. a re-fetched page updates the same row without a new identity", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const first = isoDateIn(30);
  const second = isoDateIn(45);

  try {
    const v1 = await fetchPage(m, ctx, { deadline: first });
    const v2 = await fetchPage(m, ctx, { deadline: second, retrievedAt: new Date(Date.now() - DAY) });
    assert.equal(v2.opportunity.id, v1.opportunity.id);
    assert.equal(v2.source.id, v1.source.id);
    assert.notEqual(v2.document.id, v1.document.id, "a changed page is stored as its own document version");

    const row = await rowOf(m, v1.opportunity.id);
    assert.equal(row.deadline?.toISOString(), `${second}T18:59:59.999Z`);
    assert.equal(row.officialUrl, ctx.url);
    assert.equal(row.title, ctx.title);

    const [sources] = await m.db.select({ value: sql`count(*)::int` }).from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.opportunityId, v1.opportunity.id));
    assert.equal(sources.value, 1, "one URL is one source");
    const [rows] = await m.db.select({ value: sql`count(*)::int` }).from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.slug, v1.opportunity.slug));
    assert.equal(rows.value, 1, "no second opportunity for the same program");
  } finally {
    await cleanup(m, ctx);
  }
});

test("9. reprocessing an unchanged page confirms without duplicating", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const deadline = isoDateIn(30);

  try {
    const first = await fetchPage(m, ctx, { deadline, extraSentences: ELIGIBILITY_SENTENCES });
    await persistEligibilityClaims(m, ctx, {
      opportunityId: first.opportunity.id,
      sourceId: first.source.id,
      documentId: first.document.id,
      text: first.text,
      observedAt: ctx.observedAt,
    });
    await m.projectOpportunityFactsLocked(m.db, first.opportunity.id);

    const before = await rowOf(m, first.opportunity.id);
    const claimsBefore = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.opportunityId, first.opportunity.id));

    const again = await fetchPage(m, ctx, { deadline, extraSentences: ELIGIBILITY_SENTENCES, retrievedAt: new Date() });
    const after = await rowOf(m, first.opportunity.id);
    const claimsAfter = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.opportunityId, first.opportunity.id));

    assert.equal(again.document.id, first.document.id, "the same bytes are the same document, not a new version");
    assert.equal(again.opportunity.id, first.opportunity.id, "reprocessing does not mint an identity");
    assert.equal(claimsAfter.length, claimsBefore.length, "a refetch confirms claims instead of duplicating them");
    assert.equal(after.deadline?.toISOString(), before.deadline?.toISOString());
    assert.deepEqual(after.countries, before.countries);
    assert.deepEqual(after.fields, before.fields);
    assert.deepEqual(after.languages, before.languages);
    assert.equal(after.ageMin, before.ageMin);
    assert.equal(after.costAmount, before.costAmount);
    assert.equal(after.applicationUrl, before.applicationUrl);
    assert.deepEqual(again.provenance.projection.cleared, [], "nothing this run re-read is withdrawn");

    const rerun = await m.projectOpportunityFactsLocked(m.db, first.opportunity.id);
    assert.equal(rerun.applied, false, "a projection over an unchanged claim set writes nothing again");
    assert.deepEqual(Object.keys(rerun.written).sort(), Object.keys(again.provenance.projection.written).sort());
    const finalRow = await rowOf(m, first.opportunity.id);
    assert.equal(finalRow.updatedAt.getTime(), after.updatedAt.getTime(), "the inert re-run leaves the row alone");
  } finally {
    await cleanup(m, ctx);
  }
});

test("10. bookmarks, plans, tasks and evidence survive reprocessing", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const deadline = isoDateIn(30);

  try {
    const { bundle, text } = await fetchPage(m, ctx, { deadline, extraSentences: ELIGIBILITY_SENTENCES });
    await persistEligibilityClaims(m, ctx, {
      opportunityId: bundle.opportunity.id,
      sourceId: bundle.source.id,
      documentId: bundle.document.id,
      text,
      observedAt: ctx.observedAt,
    });
    await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);

    const bookmarkId = randomUUID();
    await m.db.insert(m.savedOpportunitiesTable).values({ id: bookmarkId, userId: ctx.userId, opportunityId: bundle.opportunity.id });
    const plan = await m.createPlan(ctx.userId, await rowOf(m, bundle.opportunity.id));
    const planId = plan.id;
    const tasksBefore = await m.db.select().from(m.applicationTasksTable)
      .where(eq(m.applicationTasksTable.planId, planId));
    assert.ok(tasksBefore.length > 0, "the plan the product created has tasks");
    const evidenceBefore = await m.db.select().from(m.evidenceRecordsTable)
      .where(eq(m.evidenceRecordsTable.opportunityId, bundle.opportunity.id));
    const claimsBefore = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.opportunityId, bundle.opportunity.id));

    await fetchPage(m, ctx, { deadline, retrievedAt: new Date() });
    await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);

    const [bookmark] = await m.db.select().from(m.savedOpportunitiesTable)
      .where(eq(m.savedOpportunitiesTable.id, bookmarkId));
    assert.ok(bookmark, "the user's save is untouched");
    const [savedPlan] = await m.db.select().from(m.applicationPlansTable)
      .where(eq(m.applicationPlansTable.id, planId));
    assert.ok(savedPlan);
    const tasksAfter = await m.db.select().from(m.applicationTasksTable)
      .where(eq(m.applicationTasksTable.planId, planId));
    assert.deepEqual(
      tasksAfter.map((task) => task.id).sort(),
      tasksBefore.map((task) => task.id).sort(),
      "reprocessing leaves the plan's tasks alone",
    );
    const evidenceAfter = await m.db.select().from(m.evidenceRecordsTable)
      .where(eq(m.evidenceRecordsTable.opportunityId, bundle.opportunity.id));
    assert.deepEqual(
      evidenceAfter.map((row) => row.id).sort(),
      evidenceBefore.map((row) => row.id).sort(),
      "evidence rows are neither replaced nor duplicated",
    );
    const claimsAfter = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.opportunityId, bundle.opportunity.id));
    const afterIds = new Set(claimsAfter.map((claim) => claim.id));
    assert.equal(
      claimsBefore.every((claim) => afterIds.has(claim.id)),
      true,
      "reprocessing never deletes a stored claim, superseded or not",
    );
    const row = await rowOf(m, bundle.opportunity.id);
    assert.equal(row.id, bundle.opportunity.id);
  } finally {
    await cleanup(m, ctx);
  }
});

test("11. the API responses carry the projected values", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const deadline = isoDateIn(30);

  try {
    const { bundle, text } = await fetchPage(m, ctx, { deadline, extraSentences: ELIGIBILITY_SENTENCES });
    await persistEligibilityClaims(m, ctx, {
      opportunityId: bundle.opportunity.id,
      sourceId: bundle.source.id,
      documentId: bundle.document.id,
      text,
      observedAt: ctx.observedAt,
    });
    await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);

    const items = await m.listOpportunityViews(ctx.userId, { limit: 50 });
    const total = await m.countOpportunityViews(ctx.userId, { limit: 50 });
    const list = ListOpportunitiesResponse.parse({
      items,
      total,
      providerStatus: "available",
      providerMessage: null,
    });
    const listed = list.items.find((item) => item.id === bundle.opportunity.id);
    assert.ok(listed, "the opportunity is visible to the user whose run discovered it");
    assert.equal(new Date(listed.deadline).toISOString(), `${deadline}T18:59:59.999Z`);
    assert.deepEqual(listed.countries, ["indonesia", "vietnam"]);
    assert.deepEqual(listed.fields, ["climate", "computer science"]);
    assert.equal(listed.eligibilityStatus, "verified");

    const detail = GetOpportunityResponse.parse(
      await m.getOpportunityDetail(ctx.userId, await rowOf(m, bundle.opportunity.id)),
    );
    assert.equal(detail.applicationUrl, ctx.applyUrl);
    assert.equal(detail.ageMin, 21);
    assert.equal(detail.ageMax, 30);
    assert.ok(detail.evidence.length > 0, "the row is still backed by quotable evidence");
    assert.deepEqual(
      detail.requirements.map((requirement) => requirement.label),
      ["cv"],
      "the stated requirement reaches the detail response",
    );
    assert.equal(detail.eligibility.some((item) => item.criterion === "education"), true);
  } finally {
    await cleanup(m, ctx);
  }
});

test("12. matching, deadline and eligibility filters work on pipeline data", { skip }, async () => {
  const m = await loadModules();
  const ctx = await fixture(m);
  const deadline = isoDateIn(21);

  try {
    const { bundle, text } = await fetchPage(m, ctx, { deadline, extraSentences: ELIGIBILITY_SENTENCES });
    await persistEligibilityClaims(m, ctx, {
      opportunityId: bundle.opportunity.id,
      sourceId: bundle.source.id,
      documentId: bundle.document.id,
      text,
      observedAt: ctx.observedAt,
    });
    await m.projectOpportunityFactsLocked(m.db, bundle.opportunity.id);

    await m.db.insert(m.userProfilesTable).values({
      id: randomUUID(),
      userId: ctx.userId,
      displayName: "Projection Tester",
      age: 25,
      country: "indonesia",
      educationLevel: "bachelor",
      fields: ["climate"],
      languages: ["english"],
      preferredTypes: ["fellowship"],
      budgetPreference: "free",
      goals: ["research"],
      skills: [],
      preferredCountries: [],
    });

    const row = await rowOf(m, bundle.opportunity.id);
    const profile = await m.getProfile(ctx.userId);
    const match = m.calculateMatch(profile, row);
    assert.equal(match.scoreStatus, "potentially_eligible", "matched age and country leave unevaluated hard criteria explicit");
    assert.equal(match.score, null, "matching never fabricates a percentage");
    assert.ok(match.matchedFactors.includes("Country"));
    assert.ok(match.matchedFactors.includes("Age"));

    const verified = await m.listOpportunityViews(ctx.userId, { status: "verified", limit: 50 });
    assert.ok(verified.some((item) => item.id === bundle.opportunity.id), "the eligibility filter finds it");
    const open = await m.listOpportunityViews(ctx.userId, { status: "open", limit: 50 });
    assert.ok(open.some((item) => item.id === bundle.opportunity.id), "the availability filter finds it");
    const upcoming = await m.listUpcomingOpportunities(ctx.userId, 50);
    assert.ok(upcoming.some((item) => item.id === bundle.opportunity.id), "the dashboard deadline list finds it");
    assert.ok((await m.countUpcomingOpportunities(ctx.userId)) >= 1);
    const unverified = await m.listOpportunityViews(ctx.userId, { status: "unverified", limit: 50 });
    assert.equal(unverified.some((item) => item.id === bundle.opportunity.id), false);

    const dashboard = await m.listOpportunityViews(ctx.userId, { q: ctx.suffix, limit: 50 });
    assert.ok(dashboard.some((item) => item.id === bundle.opportunity.id), "the text search still matches the title");
  } finally {
    await cleanup(m, ctx);
  }
});
