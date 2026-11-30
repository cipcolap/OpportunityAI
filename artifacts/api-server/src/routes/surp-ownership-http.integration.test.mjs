import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { eq, inArray } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../lib/test-db-guard.mjs";
import { assertNoSecrets, startApi, startProductionApp } from "../lib/test/http-api.mjs";
import {
  CWRU_ALIAS_LIST,
  CWRU_APPROVAL,
  CWRU_HOST,
  CWRU_ORGANIZER,
  CWRU_OWNERSHIP_LIST,
  CWRU_SURP_OWNERSHIP,
  LIVE_CANSUR_SITE_NAME,
  LIVE_CANSUR_URL,
  LIVE_SURP_PUBLISHED_AT_DECLARED,
  LIVE_SURP_SITE_NAME,
  LIVE_SURP_TITLE,
  LIVE_SURP_URL,
  caseServedPageHtml,
} from "../lib/test/case-western-fixtures.mjs";
import {
  NOW,
  cleanupRun,
  makeRun,
  seedUser,
  setApprovedPageOwnership,
  setApprovedPublisherAliases,
  setApprovedPublisherDomains,
} from "../lib/test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

/**
 * P0.5.3 §4 and §6 — the first public SURP opportunity, read back through the
 * shipped HTTP endpoints by a normal authorized reader who never fetched it.
 *
 * The rows are produced by a real source job (`executeSourceJob` with only the
 * network edge replaced), so the catalog, the zod response contracts and the SQL
 * visibility predicates decide everything asserted here. No response is stubbed
 * and no repository function stands in for a request; how the router is reached,
 * and the one substituted part (authentication), is in `lib/test/http-api.mjs`.
 *
 * The captured bytes are the live Case Western pages. CanSUR is ingested in the
 * same run so every read surface is swept against a private neighbour, not
 * against an empty database.
 */
async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("../lib/domain.ts"),
    import("../lib/research-engine/persist.ts"),
    import("../lib/research-engine/job-runner.ts"),
    import("../lib/research-engine/queue.ts"),
    import("../lib/sources/candidate.ts"),
    import("../lib/sources/page-metadata.ts"),
    import("../lib/sources/official-page.ts"),
    import("../lib/sources/registry.ts"),
    import("../lib/sources/types.ts"),
    import("../lib/research-source.ts"),
    import("../lib/provenance/read-model.ts"),
    import("../lib/provenance/terms-reevaluation.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

const AAMC_APPROVAL = "students-residents.aamc.org=Association of American Medical Colleges";
/** The shipped allowlist: both records, neither widened by this phase. */
const SHIPPED_APPROVAL = `${AAMC_APPROVAL},${CWRU_APPROVAL}`;
const DEADLINE_ISO = "2027-01-15T18:59:59.999Z";

/** A reader's profile: complete enough to score, with no fact the page does not state. */
const PROFILE = {
  displayName: "Reader",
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

function withOperatorRecords(input = {}) {
  const restoreApproval = setApprovedPublisherDomains(input.approval ?? SHIPPED_APPROVAL);
  const restoreAliases = setApprovedPublisherAliases(input.aliases ?? CWRU_ALIAS_LIST);
  const restoreOwnership = setApprovedPageOwnership(
    input.ownership === undefined ? CWRU_OWNERSHIP_LIST : input.ownership,
  );
  return () => {
    restoreOwnership();
    restoreAliases();
    restoreApproval();
  };
}

function ownershipForSuffix(suffix) {
  const canonicalUrl = `https://${CWRU_HOST}/${suffix}${new URL(LIVE_SURP_URL).pathname}`;
  return JSON.stringify([{ ...CWRU_SURP_OWNERSHIP, canonicalUrl }]);
}

function searchCandidate(title, url, suffix) {
  return {
    title,
    url,
    snippet: `PROVIDER_SNIPPET_${suffix}`,
    domain: new URL(url).hostname,
    sourceKey: "official_web",
    query: `PRIVATE_QUERY_${suffix}`,
    rank: 1,
    rawMetadata: { retrievalMethod: "web_search" },
  };
}

function stubSearchAdapter(m, candidates) {
  const definition = m.getSourceDefinition("official_web");
  return {
    key: definition.key,
    definition,
    validateConfig: () => ({ ok: true }),
    getCapabilities: () => definition.capabilities,
    getHealth: () => ({ status: "healthy" }),
    search: async () => candidates,
    discover: async () => candidates,
    normalize: (raw) => (Array.isArray(raw) ? raw : []),
  };
}

/** The shipped page reader with only the network edge replaced. */
function stubPageAdapter(m, pages, fetched) {
  return new m.OfficialPageAdapter({
    fetchPage: async (url) => {
      const page = pages.get(url);
      assert.ok(page, `the stubbed reader was asked for an unknown URL: ${url}`);
      fetched.push(url);
      const finalUrl = page.finalUrl ?? url;
      const retrievedAt = page.retrievedAt ?? NOW;
      return {
        finalUrl,
        title: page.title,
        domain: new URL(finalUrl).hostname,
        retrievedAt,
        textContent: page.text,
        links: page.links ?? [],
        publication: m.extractPagePublicationSignals({
          html: page.html,
          host: new URL(finalUrl).hostname,
          canonicalUrl: m.canonicalizeSourceUrl(finalUrl),
          now: retrievedAt,
        }),
        httpStatus: 200,
        contentType: "text/html",
      };
    },
  });
}

async function insertDueJob(m, runId) {
  const jobId = randomUUID();
  await m.db.insert(m.researchJobsTable).values({
    id: jobId,
    runId,
    kind: "source",
    sourceKey: "official_web",
    maxAttempts: 3,
    availableAt: new Date("2020-01-01T00:00:00Z"),
  });
  return jobId;
}

async function claimSpecificJob(m, workerId, jobId) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const job = await m.claimNextJob(workerId);
    assert.ok(job, "the claimed source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the SURP HTTP fixture for another run.");
  }
  throw new Error("Could not claim the fixture's own source job.");
}

async function runSourceJob(m, runId, candidates, pages, fetched) {
  const jobId = await insertDueJob(m, runId);
  const job = await claimSpecificJob(m, `surphttp_worker_${runId.slice(0, 8)}`, jobId);
  await m.executeSourceJob(job, undefined, {
    adapter: stubSearchAdapter(m, candidates),
    pageAdapter: stubPageAdapter(m, pages, fetched),
  });
}

/** The captured page with only its URLs moved into this fixture's isolated path. */
function capturedPage(m, key, suffix) {
  const file = key === "SURP" ? "case-edu-surp.html" : "case-edu-cansur.html";
  const liveUrl = key === "SURP" ? LIVE_SURP_URL : LIVE_CANSUR_URL;
  const url = `https://${CWRU_HOST}/${suffix}${new URL(liveUrl).pathname}`;
  const sourceHtml = readFileSync(new URL(`../lib/test/fixtures/${file}`, import.meta.url), "utf8");
  const html = sourceHtml.replaceAll(liveUrl, url);
  const read = m.extractReadablePage(html, key, url);
  return { url, title: read.title, text: read.textContent, links: read.links, html };
}

async function sourceFor(m, url) {
  const [row] = await m.db.select().from(m.opportunitySourcesTable)
    .where(inArray(m.opportunitySourcesTable.url, [url]));
  return row;
}

async function opportunityFor(m, id) {
  const [row] = await m.db.select().from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, id));
  return row;
}

/**
 * Both live pages in one real run: SURP publishes on the operator's confirmation,
 * CanSUR stays private. Every test below reads that same pair.
 */
async function seedBothPages(m, suffix) {
  const ownerId = await seedUser(m, "surphttp_owner", suffix);
  const readerId = await seedUser(m, "surphttp_reader", suffix);
  const runId = await makeRun(m, ownerId, "summer undergraduate research program");
  const surp = capturedPage(m, "SURP", suffix);
  const cansur = capturedPage(m, "CanSUR", suffix);
  const fetched = [];
  await runSourceJob(m, runId,
    [surp, cansur].map((page) => searchCandidate(page.title, page.url, suffix)),
    new Map([surp, cansur].map((page) => [page.url, page])), fetched);
  const surpSource = await sourceFor(m, surp.url);
  const cansurSource = await sourceFor(m, cansur.url);
  assert.ok(surpSource && cansurSource, "both live pages were persisted by the real source job");
  assert.equal(surpSource.visibility, "public", "the confirmed SURP page is the public one");
  assert.equal(cansurSource.visibility, "run_private", "CanSUR is not");
  return {
    ownerId,
    readerId,
    runId,
    surpId: surpSource.opportunityId,
    cansurId: cansurSource.opportunityId,
    surpUrl: surp.url,
    cansurUrl: cansur.url,
    surpSource,
    cansurSource,
  };
}

test("S1. an unrelated reader finds one Case Western card in the catalog, named after the university", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  try {
    ctx = await seedBothPages(m, suffix);
    const list = await api.request("GET", "/opportunities?limit=50", { userId: ctx.readerId });
    assert.equal(list.status, 200);
    const ids = list.json.items.map((row) => row.id);
    assert.ok(ids.includes(ctx.surpId), "§7 — the published SURP card is in the shared catalog");
    assert.equal(ids.includes(ctx.cansurId), false, "and the private CanSUR card is not");

    const card = list.json.items.find((row) => row.id === ctx.surpId);
    const row = await opportunityFor(m, ctx.surpId);
    assert.equal(card.organizerName, CWRU_ORGANIZER,
      "§4 — the card names the university, not the host it was found on");
    assert.equal(row.organizerName, CWRU_HOST,
      "and the stored identity key is untouched: the display name is a response-level override");
    assert.equal(card.title, row.title);
    assert.equal(card.officialUrl, ctx.surpUrl);
    assert.equal(card.deadline, DEADLINE_ISO, "§4 — January 15, 2027");
    assert.equal(card.deadlineType, "exact");
    assert.equal(card.availabilityStatus, "open");
    assert.deepEqual(card.fields, ["biomedical sciences"]);
    assert.deepEqual(card.countries, [], "the page states no country rule, so none is invented");
    assert.equal(card.costAmount, null, "nor a cost");
    assert.equal(card.isFree, null, "nor a stipend");
    assert.equal(card.type, row.type);
    assert.equal(card.isSaved, false);
    assert.ok(card.description.length <= 480);
    assertNoSecrets(list.text, suffix, "the reader's catalog body");

    const byTitle = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent("Summer Undergraduate Research Program")}`,
      { userId: ctx.readerId });
    assert.equal(byTitle.status, 200);
    assert.ok(byTitle.json.items.some((item) => item.id === ctx.surpId), "search finds it by name");
    const byOrganizer = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(CWRU_ORGANIZER)}`, { userId: ctx.readerId });
    assert.ok(byOrganizer.json.items.some((item) => item.id === ctx.surpId),
      "the university is named in the page's own title, so searching it finds the card");

    const byNeighbour = await api.request("GET", "/opportunities?limit=50&q=cansur", { userId: ctx.readerId });
    assert.equal(byNeighbour.status, 200);
    assert.deepEqual(byNeighbour.json.items, [], "§6.11 — searching the private page's name surfaces nothing");

    const anonymous = await api.request("GET", "/opportunities?limit=50");
    assert.equal(anonymous.status, 401, "the catalog is not readable without an identity");
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S2. the detail response carries the page's own quotes, its deadline and its unknowns", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  try {
    ctx = await seedBothPages(m, suffix);
    const detail = await api.request("GET", `/opportunities/${ctx.surpId}`, { userId: ctx.readerId });
    assert.equal(detail.status, 200);
    const body = detail.json;
    assert.equal(body.organizerName, CWRU_ORGANIZER);
    assert.equal(body.deadline, DEADLINE_ISO);
    assert.equal(body.deadlineType, "exact");
    assert.deepEqual(body.sources.map((row) => row.url), [ctx.surpUrl],
      "the card attributes itself to the one page the operator confirmed");
    assert.equal(body.sources[0].domain, CWRU_HOST);

    assert.ok(body.evidence.length >= 6, "every projected fact keeps its evidence row");
    for (const item of body.evidence) {
      assert.equal(item.sourceUrl, ctx.surpUrl);
      assert.ok(item.quote && item.quote.length > 0, `§4 — ${item.field} is shown with the page's own words`);
      assert.ok(item.sourceTitle.length > 0);
      assert.equal(item.evidenceStatus, "source_supported",
        `§2 — ${item.field} stays a claim the source states; the confirmation verified nothing`);
    }
    const deadlineEvidence = body.evidence.find((row) => row.field === "deadline");
    assert.match(deadlineEvidence.quote, /Jan\. 15th, 2027/);
    const descriptionEvidence = body.evidence.find((row) => row.field === "description");
    assert.equal(body.description, descriptionEvidence.quote,
      "`quote_only` gives the reader the source's quote, never the rest of the page");

    /**
     * The page names ASPET as sponsor in its second sentence. No contract field
     * lists a sponsor, and `quote_only` bounds the description to the first
     * sentence, so the sponsor is honestly absent from the public card rather
     * than promoted into the organizer or invented as a new field.
     */
    assert.equal(JSON.stringify(body).includes("ASPET"), false,
      "§3/§4 contract limitation — the sponsor is named on the page but no admissible field carries it");
    assert.notEqual(body.organizerName, "ASPET", "§3 — the sponsor is never the organizer");
    for (const key of ["sponsor", "startDate", "endDate", "programDates", "stipendAmount"]) {
      assert.equal(key in body, false, `no ${key} field exists, so none is invented`);
    }
    assert.equal(body.description.includes("May 24"), false,
      "§4 — the programme dates are not the deadline, and they are not in the card prose either");
    assert.equal(JSON.stringify(body).includes("2027-05-24"), false);

    const labels = body.requirements.map((row) => row.label).sort();
    assert.deepEqual(labels, ["reference letters", "transcripts"]);
    for (const requirement of body.requirements) {
      assert.ok(requirement.description.length > 0);
      assert.equal(requirement.isMandatory, false, "the page does not say these are mandatory");
      const quoted = body.evidence.find((row) => row.field === `requirements.${requirement.label.replace(/ /g, "-")}`);
      assert.ok(quoted, `§4 — ${requirement.label} still reaches the reader as its own field-keyed quote`);
      assert.ok(quoted.quote.length > 0);
      assert.deepEqual(requirement.evidenceIds, [quoted.id],
        "the child row links only to its own currently accessible requirement evidence");
    }
    const education = body.eligibility.find((row) => row.criterion === "education");
    assert.equal(education.status, "unknown", "§3 — a stated student level is not a verified rule");
    assert.match(education.explanation, /rising juniors and seniors/i);
    assert.equal(body.eligibility.some((row) => /citizen/i.test(row.criterion)), false,
      "§3 — the SURP page states no citizenship rule, so none is offered");
    assert.equal(body.eligibilityStatus, "verified",
      "the status the facts earned: each eligibility fact is explicitly stated on an official page");

    assertNoSecrets(detail.text, suffix, "the published detail body");
    assert.equal(detail.text.includes(ctx.cansurUrl), false);
    assert.equal(detail.text.includes(LIVE_CANSUR_SITE_NAME), false);
    assert.equal(detail.text.includes("Launch Your Future in Cancer Research"), false);

    const held = await api.request("GET", `/opportunities/${ctx.cansurId}`, { userId: ctx.readerId });
    assert.equal(held.status, 404, "§6.11 — the private neighbour cannot be read directly either");
    const owner = await api.request("GET", `/opportunities/${ctx.cansurId}`, { userId: ctx.ownerId });
    assert.equal(owner.status, 200, "the run owner still reads their own private discovery");
    assert.ok(owner.json.evidence.some((row) => row.sourceUrl === ctx.cansurUrl));
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S3. the catalog's status, type and saved filters answer for the deadline and the eligibility the page supports", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  try {
    ctx = await seedBothPages(m, suffix);
    const row = await opportunityFor(m, ctx.surpId);
    const has = async (query) => {
      const response = await api.request("GET", `/opportunities?limit=50&${query}`, { userId: ctx.readerId });
      assert.equal(response.status, 200, `the contract accepts ${query}`);
      return response.json.items.some((item) => item.id === ctx.surpId);
    };

    assert.equal(await has("status=open"), true, "the deadline is in the future, so the card is open");
    assert.equal(await has("status=verified"), true,
      "the eligibility filter follows the per-fact support the page earned, not the operator approval");
    assert.equal(await has("status=unverified"), false);
    assert.equal(await has(`type=${encodeURIComponent(row.type)}`), true);
    assert.equal(await has("type=not-a-real-type"), false);
    assert.equal(await has("savedOnly=true"), false, "nothing is saved yet");

    /** The list contract has no deadline-range parameter, so the dashboard is the deadline surface. */
    const dashboard = await api.request("GET", "/dashboard", { userId: ctx.readerId });
    assert.equal(dashboard.status, 200);
    const upcoming = dashboard.json.upcomingDeadlines;
    const card = upcoming.find((item) => item.id === ctx.surpId);
    assert.ok(card, "the published card is an upcoming deadline");
    assert.equal(card.deadline, DEADLINE_ISO);
    assert.equal(card.organizerName, CWRU_ORGANIZER);
    assert.ok(dashboard.json.upcomingCount >= 1);
    assert.equal(upcoming.some((item) => item.id === ctx.cansurId), false);
    assert.equal(dashboard.json.recommended.some((item) => item.id === ctx.cansurId), false);
    assert.deepEqual(dashboard.json.recentActivity, [], "a reader who ran nothing sees no run activity");
    assertNoSecrets(dashboard.text, suffix, "the reader's dashboard body");
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S4. matching the public card against a full profile keeps every unanswerable criterion unknown", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  try {
    ctx = await seedBothPages(m, suffix);
    const { deadlinePreference: _omit, ...incomplete } = PROFILE;
    const omitted = await api.request("PUT", "/profile", { userId: ctx.readerId, body: incomplete });
    assert.equal(omitted.status, 200, "a body that leaves out an optional field is a legal write");
    assert.equal(omitted.json.deadlinePreference, null, "the response answers from the stored column");
    const partial = await api.request("GET", `/opportunities/${ctx.surpId}/match`, { userId: ctx.readerId });
    assert.equal(partial.status, 200);
    assert.ok(partial.json.unknownFactors.length > 0, "an incomplete profile leaves criteria unknown");

    const profile = await api.request("PUT", "/profile", { userId: ctx.readerId, body: PROFILE });
    assert.equal(profile.status, 200);
    const match = await api.request("GET", `/opportunities/${ctx.surpId}/match`, { userId: ctx.readerId });
    assert.equal(match.status, 200);
    assert.ok(match.json.matchedFactors.includes("Field"),
      "§3 — the field the page states is the one criterion the reader can be scored against");
    for (const criterion of ["Age", "Country", "Language"]) {
      assert.ok(match.json.unknownFactors.includes(criterion),
        `§3/§4 — the page never states ${criterion.toLowerCase()}, so it stays unknown rather than assumed`);
    }
    assert.equal(match.json.scoreStatus, "insufficient_information",
      "one stated criterion is not enough to score the card, and no number is invented to fill the gap");
    assert.equal(match.json.score, null);
    assert.ok(Array.isArray(match.json.blockers));
    assert.deepEqual(match.json.blockers, [],
      "§3 — an absent criterion is never reported as a blocker, and no citizenship rule is invented");
    assertNoSecrets(match.text, suffix, "the match body");
    assert.equal(match.text.includes(ctx.cansurUrl), false);

    const held = await api.request("GET", `/opportunities/${ctx.cansurId}/match`, { userId: ctx.readerId });
    assert.equal(held.status, 404, "a private card cannot be matched by a reader who may not see it");

    const detail = await api.request("GET", `/opportunities/${ctx.surpId}`, { userId: ctx.readerId });
    assert.equal(detail.json.match.score, match.json.score, "the card and the match endpoint agree");
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S5. a reader may save and unsave the public card, and may not save the private one", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  try {
    ctx = await seedBothPages(m, suffix);
    const save = await api.request("POST", `/opportunities/${ctx.surpId}/save`, { userId: ctx.readerId });
    assert.equal(save.status, 200);
    assert.deepEqual(save.json, { saved: true });

    const savedList = await api.request("GET", "/saved", { userId: ctx.readerId });
    assert.equal(savedList.status, 200);
    assert.deepEqual(savedList.json.items.map((row) => row.id), [ctx.surpId]);
    assert.equal(savedList.json.items[0].organizerName, CWRU_ORGANIZER);
    assert.equal(savedList.json.items[0].isSaved, true);
    const savedOnly = await api.request("GET", "/opportunities?limit=50&savedOnly=true", { userId: ctx.readerId });
    assert.deepEqual(savedOnly.json.items.map((row) => row.id), [ctx.surpId]);

    const dashboard = await api.request("GET", "/dashboard", { userId: ctx.readerId });
    assert.equal(dashboard.json.savedCount, 1);

    const unsave = await api.request("DELETE", `/opportunities/${ctx.surpId}/save`, { userId: ctx.readerId });
    assert.equal(unsave.status, 200);
    assert.deepEqual(unsave.json, { saved: false });
    const after = await api.request("GET", "/saved", { userId: ctx.readerId });
    assert.deepEqual(after.json.items, []);
    const afterFilter = await api.request("GET", "/opportunities?limit=50&savedOnly=true", { userId: ctx.readerId });
    assert.deepEqual(afterFilter.json.items, []);

    const heldSave = await api.request("POST", `/opportunities/${ctx.cansurId}/save`, { userId: ctx.readerId });
    assert.equal(heldSave.status, 404, "§6.11 — saving is a read too, and the private card is not readable");
    const heldAgain = await api.request("GET", "/saved", { userId: ctx.readerId });
    assert.deepEqual(heldAgain.json.items, []);
    const anonymous = await api.request("POST", `/opportunities/${ctx.surpId}/save`);
    assert.equal(anonymous.status, 401);
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S6. withdrawing the confirmation removes the card from every reader surface at once", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  let restore;
  let ctx;
  try {
    const ownerId = await seedUser(m, "surphttp_owner", suffix);
    const readerId = await seedUser(m, "surphttp_reader", suffix);
    const runId = await makeRun(m, ownerId, "summer undergraduate research program");
    const capturedSurp = capturedPage(m, "SURP", suffix);
    const cansur = capturedPage(m, "CanSUR", suffix);
    restore = withOperatorRecords({
      ownership: JSON.stringify([{ ...CWRU_SURP_OWNERSHIP, canonicalUrl: capturedSurp.url }]),
    });
    // Keep the captured SURP prose and claims, but remove its host-bound identity
    // so withdrawing exact-page confirmation genuinely revokes this publication.
    const surp = {
      ...capturedSurp,
      html: caseServedPageHtml({
        url: capturedSurp.url,
        title: capturedSurp.title,
        siteName: LIVE_SURP_SITE_NAME,
        publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
        hostBound: false,
        text: capturedSurp.text,
      }),
    };
    const fetched = [];
    await runSourceJob(m, runId,
      [surp, cansur].map((page) => searchCandidate(page.title, page.url, suffix)),
      new Map([surp, cansur].map((page) => [page.url, page])), fetched);
    const surpSource = await sourceFor(m, surp.url);
    const cansurSource = await sourceFor(m, cansur.url);
    assert.ok(surpSource && cansurSource, "both pages were persisted by the real source job");
    ctx = {
      ownerId,
      readerId,
      runId,
      surpId: surpSource.opportunityId,
      cansurId: cansurSource.opportunityId,
      surpUrl: surp.url,
      cansurUrl: cansur.url,
      surpSource,
      cansurSource,
    };
    assert.equal(surpSource.visibility, "public");
    assert.equal(surpSource.authority, "official_primary");
    assert.equal(surpSource.authorityReason, "operator_confirmed_primary_page",
      "the takedown fixture depends on exact-page confirmation");
    assert.equal(cansurSource.visibility, "run_private", "CanSUR remains private");

    const before = await api.request("GET", `/opportunities/${ctx.surpId}`, { userId: ctx.readerId });
    assert.equal(before.status, 200);
    const evidenceBefore = before.json.evidence.map((row) => row.id).sort();

    const applied = await m.reevaluatePublishedSourcePolicies(m.db, {
      apply: true,
      sourceIds: [ctx.surpSource.id],
      env: { APPROVED_PUBLISHER_DOMAINS: SHIPPED_APPROVAL, APPROVED_PUBLISHER_ALIASES: CWRU_ALIAS_LIST },
    });
    const appliedItem = applied.items.find((row) => row.sourceId === ctx.surpSource.id);
    assert.ok(appliedItem, "the target source is included in the global reevaluation");
    assert.equal(appliedItem.demotes, true,
      "§6.9 — the sweep takes down the row that rested on the confirmation");
    assert.equal(applied.demoted.some((row) => row.sourceId === ctx.surpSource.id), true,
      "and records its takedown even when other public sources are also reevaluated");

    const list = await api.request("GET", "/opportunities?limit=50", { userId: ctx.readerId });
    assert.equal(list.json.items.some((row) => row.id === ctx.surpId), false, "the catalog loses it");
    const search = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(LIVE_SURP_TITLE)}`, { userId: ctx.readerId });
    assert.equal(search.json.items.some((row) => row.id === ctx.surpId), false, "and search");
    const dashboard = await api.request("GET", "/dashboard", { userId: ctx.readerId });
    assert.equal(dashboard.json.upcomingDeadlines.some((row) => row.id === ctx.surpId), false,
      "and the deadline surface");
    for (const [method, path] of [
      ["GET", `/opportunities/${ctx.surpId}`],
      ["GET", `/opportunities/${ctx.surpId}/match`],
      ["POST", `/opportunities/${ctx.surpId}/save`],
    ]) {
      const response = await api.request(method, path, { userId: ctx.readerId });
      assert.equal(response.status, 404, `${method} ${path} no longer answers for a taken-down card`);
    }

    const owner = await api.request("GET", `/opportunities/${ctx.surpId}`, { userId: ctx.ownerId });
    assert.equal(owner.status, 200, "the owner's own discovery survives the takedown");
    assert.equal(owner.json.organizerName, CWRU_HOST,
      "§4 — the university display name is only offered while the card is public on the confirmation");
    assert.deepEqual(owner.json.evidence.map((row) => row.id).sort(), evidenceBefore,
      "§6.12 — and every quote and evidence row is still there");
    assert.equal((await opportunityFor(m, ctx.surpId)).deadline, null,
      "the public projection is withdrawn with the publication");
  } finally {
    restore?.();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S7. every reader surface answers for the admissible card and for nothing the private page stored", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  try {
    ctx = await seedBothPages(m, suffix);
    await api.request("PUT", "/profile", { userId: ctx.readerId, body: PROFILE });
    await api.request("POST", `/opportunities/${ctx.surpId}/save`, { userId: ctx.readerId });

    const reads = [
      ["GET", "/opportunities?limit=50"],
      ["GET", `/opportunities?limit=50&q=${encodeURIComponent(LIVE_SURP_TITLE)}`],
      ["GET", `/opportunities/${ctx.surpId}`],
      ["GET", `/opportunities/${ctx.surpId}/match`],
      ["GET", "/dashboard"],
      ["GET", "/saved"],
      ["GET", "/opportunities?limit=50&savedOnly=true"],
      ["GET", "/research-runs"],
    ];
    for (const [method, path] of reads) {
      const response = await api.request(method, path, { userId: ctx.readerId });
      assert.equal(response.status, 200, `${method} ${path} answers for an authorized reader`);
      assertNoSecrets(response.text, suffix, `${method} ${path}`);
      assert.equal(response.text.includes(ctx.cansurUrl), false, `${method} ${path} hides the private URL`);
      assert.equal(response.text.includes(LIVE_CANSUR_SITE_NAME), false, `${method} ${path} hides the private publisher`);
      assert.equal(response.text.includes("Launch Your Future in Cancer Research"), false,
        `${method} ${path} hides the private description`);
      assert.equal(response.text.includes("U.S. citizens, or Permanent residents"), false,
        `${method} ${path} hides the citizenship rule only the private page states`);
      assert.equal(response.text.includes(ctx.cansurId), false, `${method} ${path} never names the private card`);
    }

    /** The owner's own run activity is theirs to read, and still carries no provider prose. */
    const ownerDashboard = await api.request("GET", "/dashboard", { userId: ctx.ownerId });
    assert.equal(ownerDashboard.status, 200);
    assert.ok(ownerDashboard.json.recentActivity.length > 0, "the owner sees their own run activity");
    assertNoSecrets(ownerDashboard.text, suffix, "the owner's dashboard body");
    const ownerRuns = await api.request("GET", `/research-runs/${ctx.runId}/events`, { userId: ctx.ownerId });
    assert.equal(ownerRuns.status, 200);
    assertNoSecrets(ownerRuns.text, suffix, "the owner's run events");
    const strangerRuns = await api.request("GET", `/research-runs/${ctx.runId}/events`, { userId: ctx.readerId });
    assert.equal(strangerRuns.status, 404, "another user's run events are not readable");
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});

test("S8. the shipped app serves health and refuses every unauthenticated read of the Case card", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const restore = withOperatorRecords({ ownership: ownershipForSuffix(suffix) });
  let ctx;
  const api = await startProductionApp();
  try {
    ctx = await seedBothPages(m, suffix);
    const health = await api.request("GET", "/healthz");
    assert.ok([200, 503].includes(health.status),
      "health answers without a session; it reports degraded when the Clerk keys are absent");
    assert.ok(["ok", "degraded"].includes(health.json?.status), `got ${JSON.stringify(health.json)}`);

    for (const path of ["/opportunities?limit=50", `/opportunities/${ctx.surpId}`, "/dashboard", "/saved"]) {
      const anonymous = await api.request("GET", path);
      assert.equal(anonymous.status, 401, `the shipped app refuses an anonymous ${path}`);
      const header = await api.request("GET", path, { userId: ctx.ownerId });
      assert.equal(header.status, 401,
        `the shipped app does not trust the test header on ${path}: only this suite's shim reads it`);
    }
  } finally {
    restore();
    await api.close();
    if (ctx) await cleanupRun(m, { runId: ctx.runId, userIds: [ctx.ownerId, ctx.readerId] });
  }
});
