#!/usr/bin/env node
/**
 * MVP P0.4 §3 — the one bounded live check of an operator-approved publisher.
 *
 * It runs the production worker job path (`executeSourceJob` → the real
 * SSRF-safe Official Page adapter → `persistSourcePage` → the central
 * publication policy) against a small set of URLs given on the command line,
 * and prints what the pipeline decided for each of them.
 *
 * Scope limits, in code:
 *   - only URLs whose exact host appears in `APPROVED_PUBLISHER_DOMAINS` may be
 *     fetched, and only `--max-pages` of them (default 2). Every other URL —
 *     including links a catalog page queues — is refused before any request.
 *   - the database must pass the hardened disposable-test guard, so this can
 *     never write to a real database.
 *   - rows created by the check are deleted again at the end.
 *
 * Usage:
 *   TEST_DATABASE_URL=… TEST_EXPECTED_DB_NAME=… ALLOW_TEST_DB_RESET=1 \
 *   APPROVED_PUBLISHER_DOMAINS='host=Organizer' \
 *   node scripts/live-source-check.mjs https://host/path [https://host/path2]
 */
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { eq, inArray, sql } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../src/lib/test-db-guard.mjs";
import { cleanup } from "../src/lib/test/discovery-fixtures.mjs";

// The HTTP phase imports the shipped router, whose own modules use extensionless
// relative specifiers that a bundler resolves and Node's ESM loader does not.
register("../src/lib/test/ts-extension-hooks.mjs", import.meta.url);

const MAX_PAGES = Number(process.env.LIVE_CHECK_MAX_PAGES ?? 2);
const urls = process.argv.slice(2).filter((value) => value.startsWith("https://") || value.startsWith("http://"));

/** A complete profile, so the match endpoint answers instead of reporting missing input. */
const LIVE_READER_PROFILE = {
  displayName: "Live check reader",
  age: 21,
  country: "United States",
  educationLevel: "Undergraduate",
  fields: ["Biomedical Sciences"],
  skills: ["Python"],
  languages: ["English"],
  goals: ["Summer research"],
  preferredTypes: ["fellowship"],
  preferredCountries: ["United States"],
  budgetPreference: "free",
  deadlinePreference: "flexible",
};

function fail(message) {
  console.error(`live-source-check: ${message}`);
  process.exit(2);
}

if (!urls.length) fail("no source URL was given.");
if (urls.length > MAX_PAGES) fail(`${urls.length} URLs given but the budget is ${MAX_PAGES} pages.`);

const guard = evaluateTestDatabase(process.env);
enforceRequiredTestDatabase(guard, process.env);
if (!guard.ok) fail(`refusing to run: ${guard.reason}`);

const approvedEntries = (process.env.APPROVED_PUBLISHER_DOMAINS ?? "")
  .split(",")
  .map((item) => item.trim().split("=")[0]?.replace(/^www\./, "").toLowerCase())
  .filter(Boolean);
for (const url of urls) {
  const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  if (!approvedEntries.includes(host)) {
    fail(`${host} has no operator-approved record in APPROVED_PUBLISHER_DOMAINS.`);
  }
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const dbModule = await import("@workspace/db");
await assertConnectedDatabaseMatches(dbModule.pool, guard);
const modules = await Promise.all([
  import("../src/lib/domain.ts"),
  import("../src/lib/research-engine/persist.ts"),
  import("../src/lib/research-engine/job-runner.ts"),
  import("../src/lib/research-engine/queue.ts"),
  import("../src/lib/sources/candidate.ts"),
  import("../src/lib/sources/registry.ts"),
  import("../src/lib/sources/official-page.ts"),
  import("../src/lib/sources/types.ts"),
  import("../src/lib/provenance/authority.ts"),
  import("../src/lib/provenance/publication.ts"),
  import("../src/lib/provenance/publisher-trust.ts"),
  import("../src/lib/provenance/operator-ownership.ts"),
  import("../src/lib/provenance/repository.ts"),
  import("../src/lib/provenance/read-model.ts"),
  import("../src/lib/research-source.ts"),
]);
const m = Object.assign({}, dbModule, ...modules);
const requestedCanonicalUrls = urls.map((url) => m.canonicalizeSourceUrl(url));
const retainedSources = await m.db.select({ url: m.opportunitySourcesTable.url })
  .from(m.opportunitySourcesTable)
  .where(inArray(m.opportunitySourcesTable.url, requestedCanonicalUrls));
if (retainedSources.length) {
  fail(`refusing to run: ${retainedSources.length} requested URL(s) already have retained source rows.`);
}

/**
 * The same production functions the ingestion path uses, run over the signals a
 * real page served. A catalog page never reaches the evaluator during the run,
 * so this is the only honest way to say what the policy decides for it — and it
 * writes nothing.
 */
function shadowPolicyRun(url, observedPage, classification) {
  const signals = observedPage?.publicationSignalsFromPage;
  if (!signals) return null;
  const trust = m.resolvePublisherTrust({
    host: new URL(observedPage.finalUrl).hostname,
    declaredPublisher: signals.declaredPublisher,
  });
  const operatorOwnership = m.resolveOperatorOwnership({
    host: new URL(observedPage.finalUrl).hostname,
    canonicalUrl: m.canonicalizeSourceUrl(observedPage.finalUrl),
    declaredPublisher: signals.declaredPublisher,
    trust,
  });
  const ownership = m.deriveOwnershipSignals(signals, trust, operatorOwnership);
  const pageKind = m.detectPageKind({
    classification,
    url: observedPage.finalUrl,
    title: observedPage.title,
    // The worker classifies the whole readable text; a 300-character head is
    // navigation boilerplate and would refuse a page the pipeline accepts.
    text: observedPage.classificationText,
  });
  const role = m.deriveOfficialRoleClaims(signals, pageKind, trust, operatorOwnership);
  const cycle = m.detectCurrentCycle(observedPage.cycleInput, new Date());
  const authority = m.evaluateAuthority({
    pageKind,
    ownership,
    // The run's own relevance test compares the candidate title with the page
    // title; a shadow run has no candidate, so this is stated as an assumption.
    relevance: { established: true, reason: "shadow run: relevance assumed" },
    currentCycle: cycle.state,
    publishedAt: signals.publishedAt,
    retrievedAt: new Date(),
    isPrimaryProgramPage: role.isPrimaryProgramPage,
    isOrganizerControlledSecondary: role.isOrganizerControlledSecondary,
  });
  const publication = m.evaluateSourcePublication({
    termsStatus: m.getSourceDefinition("official_web").termsStatus,
    reusePolicy: "quote_only",
    authority: authority.authority,
    currentCycle: cycle.state,
    publishedAt: signals.publishedAt,
    currentVisibility: "run_private",
    publisherTrust: trust,
    operatorOwnership,
    authorityRuleId: authority.ruleId,
    revoked: false,
  });
  return {
    url,
    pageKind,
    publisherTrust: {
      trusted: trust.trusted, state: trust.state, ruleId: trust.ruleId, reason: trust.reason,
    },
    operatorOwnership: m.operatorOwnershipAudit(operatorOwnership, new Date()),
    ownership,
    roleClaims: role,
    cycle,
    authority: { tier: authority.authority, ruleId: authority.ruleId, reason: authority.reason },
    publication: {
      visibility: publication.visibility, ruleId: publication.ruleId,
      reason: publication.reason, granted: publication.granted,
    },
    assumptions: {
      relevanceEstablished: true,
      reusePolicy: "quote_only",
      termsStatus: m.getSourceDefinition("official_web").termsStatus,
    },
  };
}

const fetched = [];
const refused = [];
/** What the real reader saw, recorded on the way through so the check is auditable. */
const observed = new Map();

/** The real adapter, with a page budget in front of the real network edge. */
const pageAdapter = new m.OfficialPageAdapter({
  fetchPage: async (url) => {
    if (!urls.includes(url)) {
      refused.push(url);
      throw new m.SourceAdapterError("unsupported",
        "The live check budget allows only the URLs it was started with.");
    }
    fetched.push(url);
    const page = await m.fetchReadablePage(url);
    const finalCanonicalUrl = m.canonicalizeSourceUrl(page.finalUrl);
    const [retainedFinalSource] = await m.db.select({ id: m.opportunitySourcesTable.id })
      .from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.url, finalCanonicalUrl));
    if (retainedFinalSource) {
      throw new m.SourceAdapterError("unsupported",
        "The live check refuses to alter a source that already exists at the final URL.");
    }
    observed.set(url, {
      finalUrl: page.finalUrl,
      title: page.title,
      httpStatus: page.httpStatus ?? null,
      contentType: page.contentType ?? null,
      textLength: page.textContent.length,
      textHead: page.textContent.slice(0, 300),
      classificationText: page.textContent,
      cycleInput: `${page.title} ${page.textContent.slice(0, 8_000)}`,
      relevantLinkCount: page.links.length,
      relevantLinks: page.links.map((link) => ({ title: link.title, domain: link.domain })),
      publicationSignalsFromPage: page.publication ?? null,
    });
    return page;
  },
});

function stubSearchAdapter(candidates) {
  const definition = m.getSourceDefinition("official_web");
  return {
    key: definition.key,
    definition,
    validateConfig: () => ({ ok: true }),
    getCapabilities: () => definition.capabilities,
    getHealth: () => ({ status: "healthy" }),
    search: async () => candidates,
    normalize: (raw) => (Array.isArray(raw) ? raw : []),
  };
}

const suffix = randomUUID().slice(0, 8);
const userId = `live_${suffix}_user`;
const readerId = `live_${suffix}_reader`;
const runId = randomUUID();
const registryRowBefore = await m.db.select().from(m.sourceRegistryTable)
  .where(eq(m.sourceRegistryTable.sourceKey, "official_web"));
/** Collected as the run creates rows, so a later failure still cleans up after itself. */
const created = { opportunityIds: [], documentUrls: [], sourceIds: [] };

try {
  await m.db.insert(m.usersTable).values([{ id: userId }, { id: readerId }]);
  await m.db.insert(m.agentRunsTable).values({
    id: runId, userId, goal: "live source check", status: "running", providerStatus: "available",
  });

  const jobId = randomUUID();
  const workerId = `live_worker_${runId.slice(0, 8)}`;
  await m.db.insert(m.researchJobsTable).values({
    id: jobId, runId, kind: "source", sourceKey: "official_web", maxAttempts: 1,
    availableAt: new Date("2020-01-01T00:00:00Z"),
  });
  let job = null;
  for (let attempt = 0; attempt < 10 && !job; attempt += 1) {
    const claimed = await m.claimNextJob(workerId);
    if (!claimed) break;
    if (claimed.id === jobId) job = claimed;
    else await m.releaseJobLease(claimed.id, claimed.workerId, "Claimed by the live check.");
  }
  if (!job) fail("could not claim the live check's own source job.");

  const candidates = urls.map((url, index) => ({
    title: decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? url).replace(/[-_]+/g, " "),
    url,
    snippet: "",
    domain: new URL(url).hostname,
    sourceKey: "official_web",
    query: null,
    rank: index + 1,
    rawMetadata: { retrievalMethod: "live_check" },
  }));

  let jobError = null;
  try {
    await m.executeSourceJob(job, undefined, { adapter: stubSearchAdapter(candidates), pageAdapter });
  } catch (error) {
    jobError = `${error.name ?? "Error"}: ${error.message ?? String(error)}`;
  }

  const [runRow] = await m.db.select().from(m.agentRunsTable).where(eq(m.agentRunsTable.id, runId));
  const candidateRows = await m.db.select().from(m.researchCandidatesTable)
    .where(eq(m.researchCandidatesTable.runId, runId));
  const discoveryRows = await m.db.select().from(m.candidateDiscoveriesTable)
    .where(eq(m.candidateDiscoveriesTable.runId, runId));

  const pages = [];
  for (const candidate of candidateRows.filter((row) => urls.includes(row.discoveryUrl))) {
    const source = (await m.db.select().from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.url, [candidate.canonicalUrl])))[0] ?? null;
    const eventRows = source
      ? await m.db.select().from(m.sourceEventsTable).where(eq(m.sourceEventsTable.sourceId, source.id))
      : [];
    const document = (await m.db.select().from(m.sourceDocumentsTable)
      .where(inArray(m.sourceDocumentsTable.canonicalUrl, [candidate.canonicalUrl])))[0] ?? null;
    const claimRows = document
      ? await m.db.select().from(m.factClaimsTable).where(eq(m.factClaimsTable.documentId, document.id))
      : [];
    const publicationEvent = eventRows
      .filter((row) => row.sourceId === source?.id && row.eventType === "visibility_changed")
      .at(-1) ?? null;
    pages.push({
      url: candidate.discoveryUrl,
      canonicalUrl: candidate.canonicalUrl,
      candidateStatus: candidate.status,
      opportunityId: candidate.opportunityId ?? null,
      document: document ? {
        id: document.id,
        pageKind: document.pageKind,
        publishedAt: document.publishedAt,
        cycleState: document.cycleState,
        contentLength: document.contentLength,
        excerptLength: document.textExcerpt?.length ?? 0,
        publisherName: document.publisherName,
        publisherKey: document.publisherKey,
        httpStatus: document.httpStatus,
        contentType: document.contentType,
        title: document.title,
      } : null,
      claims: {
        total: claimRows.length,
        byStatus: Object.groupBy(claimRows, (row) => row.claimStatus),
      },
      claimDetails: claimRows.map((row) => ({
        factKey: row.factKey,
        claimStatus: row.claimStatus,
        originalValue: row.originalValue,
        normalizedValue: row.normalizedValue,
        quote: row.quote,
        locator: row.locator,
        confidence: Number(row.confidence),
        extractionMethod: row.extractionMethod,
        extractorVersion: row.extractorVersion,
      })),
      source: source ? {
        id: source.id,
        visibility: source.visibility,
        authority: source.authority,
        authorityReason: source.authorityReason,
        reusePolicy: source.reusePolicy,
        sourceRole: source.sourceRole,
        opportunityId: source.opportunityId,
      } : null,
      sourceEvents: eventRows
        .filter((row) => row.sourceId === source?.id)
        .map((row) => ({ eventType: row.eventType, details: row.details })),
      publicationEvent: publicationEvent?.details ?? null,
    });
  }

  const opportunityIds = [...new Set(pages.map((page) => page.opportunityId).filter(Boolean))];
  created.opportunityIds = opportunityIds;
  created.documentUrls = pages.map((page) => page.canonicalUrl).filter(Boolean);
  created.sourceIds = pages.map((page) => page.source?.id).filter(Boolean);
  const readerViews = [];
  for (const opportunityId of opportunityIds) {
    readerViews.push({
      opportunityId,
      visibleToUnrelatedReader: await m.isOpportunityVisible(readerId, opportunityId),
      organizer: (await m.db.select({ organizerName: m.opportunitiesTable.organizerName, title: m.opportunitiesTable.title })
        .from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, opportunityId)))[0] ?? null,
    });
  }

  const [counts] = await m.db.select({ value: sql`count(*)::int` }).from(m.agentEventsTable)
    .where(eq(m.agentEventsTable.runId, runId));

  /**
   * The reader-facing read model and the real HTTP surface, over the rows this
   * live run created — so the report describes what a reader actually gets from
   * the live page, not only what a captured fixture produces.
   */
  const publicPage = pages.find((page) => page.source?.visibility === "public" && page.opportunityId) ?? null;
  const privatePage = pages.find((page) => page.source?.visibility !== "public" && page.opportunityId) ?? null;

  const readModel = [];
  for (const page of pages) {
    if (!page.opportunityId) continue;
    const visible = await m.isOpportunityVisible(readerId, page.opportunityId);
    const [row] = await m.db.select().from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, page.opportunityId));
    if (!row || !visible) {
      readModel.push({ url: page.url, opportunityId: page.opportunityId, visibleToReader: false, view: null, detail: null });
      continue;
    }
    const view = await m.getOpportunityView(readerId, row);
    const detail = await m.getOpportunityDetail(readerId, row);
    readModel.push({
      url: page.url,
      opportunityId: page.opportunityId,
      visibleToReader: true,
      storedOrganizerName: row.organizerName,
      view: {
        organizerName: view.organizerName, title: view.title, type: view.type,
        deadline: view.deadline, deadlineType: view.deadlineType,
        availabilityStatus: view.availabilityStatus, eligibilityStatus: view.eligibilityStatus,
        fields: view.fields, countries: view.countries, languages: view.languages,
        ageMin: view.ageMin, ageMax: view.ageMax,
        costAmount: view.costAmount, costCurrency: view.costCurrency, isFree: view.isFree,
        description: view.description,
      },
      detail: detail ? {
        sources: detail.sources.map((source) => ({ url: source.url, domain: source.domain, sourceRole: source.sourceRole })),
        evidence: detail.evidence.map((item) => ({
          field: item.field, value: item.value, quote: item.quote,
          sourceUrl: item.sourceUrl, evidenceStatus: item.evidenceStatus, confidence: item.confidence,
        })),
        requirements: detail.requirements.map((item) => ({ label: item.label, description: item.description, isMandatory: item.isMandatory })),
        eligibility: detail.eligibility.map((item) => ({ criterion: item.criterion, status: item.status, explanation: item.explanation })),
      } : null,
    });
  }

  const { startApi } = await import("../src/lib/test/http-api.mjs");
  const api = await startApi();
  const http = [];
  const hit = async (method, path, options, summarize) => {
    const response = await api.request(method, path, options);
    http.push({
      method, path, as: options?.userId === readerId ? "reader" : options?.userId ? "owner" : "anonymous",
      status: response.status,
      ...(summarize ? { body: summarize(response.json) } : {}),
    });
    return response;
  };
  const holds = (json, id) => Boolean(json?.items?.some((item) => item.id === id));
  try {
    await hit("PUT", "/profile", { userId: readerId, body: LIVE_READER_PROFILE }, (json) => ({ displayName: json?.displayName }));
    if (publicPage) {
      const id = publicPage.opportunityId;
      await hit("GET", "/opportunities?limit=50", { userId: readerId }, (json) => ({
        count: json?.items?.length ?? 0, holdsPublicCard: holds(json, id),
        organizerName: json?.items?.find((item) => item.id === id)?.organizerName ?? null,
        holdsPrivateCard: privatePage ? holds(json, privatePage.opportunityId) : null,
      }));
      await hit("GET", "/opportunities?limit=50&q=summer%20undergraduate%20research", { userId: readerId },
        (json) => ({ count: json?.items?.length ?? 0, holdsPublicCard: holds(json, id) }));
      await hit("GET", `/opportunities/${id}`, { userId: readerId }, (json) => ({
        organizerName: json?.organizerName, deadline: json?.deadline,
        evidenceCount: json?.evidence?.length ?? 0,
        evidenceFields: json?.evidence?.map((item) => item.field) ?? [],
        requirementLabels: json?.requirements?.map((item) => item.label) ?? [],
        eligibility: json?.eligibility?.map((item) => ({ criterion: item.criterion, status: item.status })) ?? [],
      }));
      await hit("GET", `/opportunities/${id}/match`, { userId: readerId }, (json) => ({
        score: json?.score, scoreStatus: json?.scoreStatus,
        matchedFactors: json?.matchedFactors, unknownFactors: json?.unknownFactors, blockers: json?.blockers,
      }));
      await hit("GET", "/opportunities?limit=50&status=open", { userId: readerId }, (json) => ({ holdsPublicCard: holds(json, id) }));
      await hit("GET", "/opportunities?limit=50&status=verified", { userId: readerId }, (json) => ({ holdsPublicCard: holds(json, id) }));
      await hit("GET", "/dashboard", { userId: readerId }, (json) => ({
        upcomingCount: json?.upcomingCount,
        deadlineCard: json?.upcomingDeadlines?.find((item) => item.id === id)
          ? { deadline: json.upcomingDeadlines.find((item) => item.id === id).deadline,
              organizerName: json.upcomingDeadlines.find((item) => item.id === id).organizerName }
          : null,
      }));
      await hit("POST", `/opportunities/${id}/save`, { userId: readerId }, (json) => json);
      await hit("GET", "/saved", { userId: readerId }, (json) => ({ holdsPublicCard: holds(json, id) }));
      await hit("DELETE", `/opportunities/${id}/save`, { userId: readerId }, (json) => json);
      await hit("GET", "/saved", { userId: readerId }, (json) => ({ holdsPublicCard: holds(json, id) }));
    }
    if (privatePage) {
      const id = privatePage.opportunityId;
      await hit("GET", `/opportunities/${id}`, { userId: readerId }, (json) => json);
      await hit("GET", `/opportunities/${id}/match`, { userId: readerId }, (json) => json);
      await hit("POST", `/opportunities/${id}/save`, { userId: readerId }, (json) => json);
      await hit("GET", `/opportunities/${id}`, { userId }, (json) => ({ organizerName: json?.organizerName, evidenceCount: json?.evidence?.length ?? 0 }));
    }
    await hit("GET", "/opportunities?limit=50", {}, (json) => json);
  } finally {
    await api.close();
  }

  console.log(JSON.stringify({
    database: guard.databaseName,
    runStatus: runRow.status,
    jobError,
    fetched,
    refusedButQueued: refused,
    approvedHosts: approvedEntries,
    observedPages: urls.map((url) => {
      const entry = observed.get(url);
      if (!entry) return { url, fetched: false };
      const { cycleInput, classificationText, ...rest } = entry;
      return { ...rest, cycleInputLength: cycleInput.length, classificationTextLength: classificationText.length };
    }),
    shadowPolicyRuns: pages.map((page) => shadowPolicyRun(
      page.url,
      observed.get(page.url),
      page.candidateStatus === "directory" ? "directory" : "opportunity",
    )).filter(Boolean),
    queuedLinkCount: candidateRows.filter((row) => !urls.includes(row.discoveryUrl)).length,
    queuedLinks: candidateRows.filter((row) => !urls.includes(row.discoveryUrl))
      .map((row) => ({ title: row.title, url: row.discoveryUrl, domain: row.domain, status: row.status })),
    discoveryRows: discoveryRows.map((row) => ({
      canonicalUrl: row.canonicalUrl, sourceKey: row.sourceKey,
      retrievalMethod: row.rawMetadata?.retrievalMethod ?? null,
    })),
    pages,
    readerViews,
    readModel,
    http,
    runEventCount: counts.value,
  }, null, 2));
} finally {
  await cleanup(m, {
    opportunityIds: created.opportunityIds,
    runIds: [runId],
    userIds: [userId, readerId],
    documentUrls: created.documentUrls,
    sourceIds: created.sourceIds,
  });
  if (!registryRowBefore.length) {
    await m.db.delete(m.sourceRegistryTable).where(eq(m.sourceRegistryTable.sourceKey, "official_web"));
  }
  const [leftoverRuns] = await m.db.select({ value: sql`count(*)::int` }).from(m.agentRunsTable)
    .where(eq(m.agentRunsTable.id, runId));
  if (leftoverRuns.value > 0) {
    await m.db.delete(m.agentEventsTable).where(eq(m.agentEventsTable.runId, runId));
    await m.db.delete(m.candidateDiscoveriesTable).where(eq(m.candidateDiscoveriesTable.runId, runId));
    await m.db.delete(m.researchCandidatesTable).where(eq(m.researchCandidatesTable.runId, runId));
    await m.db.delete(m.researchJobsTable).where(eq(m.researchJobsTable.runId, runId));
    await m.db.delete(m.agentRunsTable).where(eq(m.agentRunsTable.id, runId));
  }
  await m.db.delete(m.usersTable).where(inArray(m.usersTable.id, [userId, readerId]));
  await dbModule.pool.end();
}
