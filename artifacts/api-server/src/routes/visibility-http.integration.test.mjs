import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { and, eq } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../lib/test-db-guard.mjs";
import {
  SECRETS,
  assertNoSecrets,
  startApi,
  startProductionApp,
} from "../lib/test/http-api.mjs";
import {
  DECLARED_PUBLISHED_AT,
  FIXTURE_PUBLISHER_APPROVAL,
  cleanup,
  ingest,
  makeRun,
  opportunityRow,
  programText,
  seedUser,
} from "../lib/test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

/** How these tests reach the shipped router, and what they substitute, is in `lib/test/http-api.mjs`. */
async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("../lib/research-engine/persist.ts"),
    import("../lib/research-engine/job-runner.ts"),
    import("../lib/sources/candidate.ts"),
    import("../lib/sources/page-metadata.ts"),
    import("../lib/research-source.ts"),
    import("../lib/provenance/revocation.ts"),
    import("../lib/provenance/revocation-audit.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

/** The attribution an operator revocation in these fixtures is recorded under. */
const OPERATOR = "operator:p0_3_http";

test("H1. GET /api/opportunities serves a published card to a stranger over HTTP", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httpowner", suffix);
  const strangerId = await seedUser(m, "httpstranger", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/http-published`;
  const title = `Http Published Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public", "the central policy granted the publication");

    const list = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(title)}`, { userId: strangerId });
    assert.equal(list.status, 200);
    const card = list.json.items.find((item) => item.id === bundle.opportunity.id);
    assert.ok(card, "the catalog reader receives the published card");
    assert.equal(card.description, bundle.evidence.quote, "under quote_only the card serves the stored quote");
    assert.equal(card.eligibilityStatus, "unknown", "visible is not verified");
    assert.equal(JSON.stringify(card).includes(`PROSE_MARKER_${suffix}`), false);
    assertNoSecrets(list.text, suffix, "the list response body");

    const unauthenticated = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(title)}`);
    assert.equal(unauthenticated.status, 401, "the privacy guard stays on without a session");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url] });
  }
});

test("H2. GET /api/opportunities/:id publishes provenance, never an approval", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httpdetail", suffix);
  const strangerId = await seedUser(m, "httpdetailother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/http-detail`;
  const title = `Http Detail Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(bundle.opportunity.id);

    const detail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: strangerId });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.sources.map((source) => source.id), [bundle.source.id]);
    assert.ok(detail.json.evidence.length > 0, "a published source is attributable to any reader");
    assert.equal(detail.json.eligibilityStatus, "unknown");
    assert.equal(detail.json.eligibility.every((item) => item.status === "unknown"), true,
      "publication publishes the card, it never verifies a criterion");
    assert.equal(/"(?:verified|approved|certified|officiallyVerified|isVerified)"\s*:/.test(detail.text), false,
      "the contract exposes no approval boolean");
    assertNoSecrets(detail.text, suffix, "the detail response body");

    const firstMatch = await api.request("GET", `/opportunities/${bundle.opportunity.id}/match`, { userId: strangerId });
    assert.equal(firstMatch.status, 200);
    const [firstMatchRow] = await m.db.select().from(m.matchResultsTable)
      .where(and(eq(m.matchResultsTable.userId, strangerId), eq(m.matchResultsTable.opportunityId, bundle.opportunity.id)));
    assert.ok(firstMatchRow, "the match endpoint persists the result it returned");
    assert.equal(firstMatchRow.scoreStatus, firstMatch.json.scoreStatus);
    assert.deepEqual(firstMatchRow.matchedFactors, firstMatch.json.matchedFactors);
    const repeatedMatch = await api.request("GET", `/opportunities/${bundle.opportunity.id}/match`, { userId: strangerId });
    assert.equal(repeatedMatch.status, 200);
    assert.deepEqual(repeatedMatch.json, firstMatch.json, "persistence does not change the response contract");
    const matchRows = await m.db.select().from(m.matchResultsTable)
      .where(and(eq(m.matchResultsTable.userId, strangerId), eq(m.matchResultsTable.opportunityId, bundle.opportunity.id)));
    assert.equal(matchRows.length, 1, "repeated calculation updates the unique row instead of duplicating it");
    assert.equal(matchRows[0].id, firstMatchRow.id);
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url] });
  }
});

test("H3. a run-private opportunity is 404 for a stranger and 200 for its owner", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httpprivate", suffix);
  const strangerId = await seedUser(m, "httpprivateother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/http-private`;
  const title = `Http Private Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      // No registry terms: the safe default holds the source in the run.
      termsStatus: null,
      reusePolicy: "excerpt",
    });
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "run_private");
    assert.equal(bundle.provenance.publication.ruleId, "terms_not_allowed");

    const stranger = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: strangerId });
    assert.equal(stranger.status, 404, "a hidden card is indistinguishable from a missing one");
    assert.deepEqual(stranger.json, { error: "Opportunity not found" });

    const strangerSave = await api.request("POST", `/opportunities/${bundle.opportunity.id}/save`, { userId: strangerId });
    assert.equal(strangerSave.status, 404, "a write endpoint gates on the same predicate");
    const [savedRow] = await m.db.select({ id: m.savedOpportunitiesTable.id }).from(m.savedOpportunitiesTable)
      .where(eq(m.savedOpportunitiesTable.opportunityId, bundle.opportunity.id));
    assert.equal(savedRow, undefined, "and created nothing");

    const owner = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: ownerId });
    assert.equal(owner.status, 200, "the run owner still reads their own discovery");
    assert.deepEqual(owner.json.sources.map((source) => source.id), [bundle.source.id]);
    assert.equal(owner.json.description.includes(`PROSE_MARKER_${suffix}`), true,
      "the owner reads the page they fetched, not a hidden third party's text");

    const privateProse = `PROSE_MARKER_${suffix} appears only well`;
    const ownerSearch = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(privateProse)}`, { userId: ownerId });
    assert.equal(ownerSearch.status, 200);
    assert.ok(ownerSearch.json.items.some((item) => item.id === bundle.opportunity.id),
      "private excerpt prose remains searchable by the run owner");
    const strangerSearch = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(privateProse)}`, { userId: strangerId });
    assert.equal(strangerSearch.status, 200);
    assert.equal(strangerSearch.json.items.some((item) => item.id === bundle.opportunity.id), false,
      "but the same prose never surfaces for another user");
    assertNoSecrets(strangerSearch.text, suffix, "the stranger's private-prose search body");

    const strangerList = await api.request("GET", "/opportunities?limit=50", { userId: strangerId });
    assert.equal(strangerList.status, 200);
    assert.equal(strangerList.json.items.some((item) => item.id === bundle.opportunity.id), false);
    assertNoSecrets(strangerList.text, suffix, "the stranger's list body");
    assertNoSecrets(stranger.text, suffix, "the stranger's 404 body");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url] });
  }
});

test("H4. link_only over HTTP serves attribution only, in list and detail", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httplink", suffix);
  const strangerId = await seedUser(m, "httplinkother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/http-link-only`;
  const title = `Http Link Only Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "link_only",
    });
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public", "cataloguing a source is not permission to quote it");
    assert.equal(bundle.source.reusePolicy, "link_only");

    const list = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(title)}`, { userId: strangerId });
    const card = list.json.items.find((item) => item.id === bundle.opportunity.id);
    assert.ok(card);
    assert.equal(card.description, bundle.source.title, "the card falls back to the source title");
    assert.equal(card.description.includes(`PROSE_MARKER_${suffix}`), false);

    const detail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: strangerId });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.evidence.length, 0, "no text is readable out of a link_only source");
    assert.deepEqual(detail.json.sources.map((source) => source.id), [bundle.source.id], "attribution survives");
    assertNoSecrets(`${list.text}${detail.text}`, suffix, "the link_only bodies");

    const hiddenProse = await api.request(
      "GET",
      `/opportunities?limit=50&q=${encodeURIComponent(`PROSE_MARKER_${suffix} appears only well`)}`,
      { userId: strangerId },
    );
    assert.equal(hiddenProse.json.items.some((item) => item.id === bundle.opportunity.id), false,
      "hidden prose is not even matchable by a search");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url] });
  }
});

test("H5. the shipped app module answers health and refuses unauthenticated catalog reads", { skip }, async () => {
  const m = await loadModules();
  const api = await startProductionApp();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httpprod", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const publicUrl = `https://example.org/${suffix}/http-prod-public`;
  const privateUrl = `https://example.org/${suffix}/http-prod-private`;
  const publicTitle = `Http Prod Public Climate Fellowship ${suffix}`;
  const privateTitle = `Http Prod Private Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const published = await ingest(m, runId, {
      url: publicUrl, title: publicTitle, suffix,
      text: programText(publicTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    const held = await ingest(m, runId, {
      url: privateUrl, title: privateTitle, suffix,
      text: programText(privateTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: null,
    });
    opportunityIds.push(published.bundle.opportunity.id, held.bundle.opportunity.id);

    const health = await api.request("GET", "/healthz");
    assert.ok([200, 503].includes(health.status), "health is reachable without a session");
    assert.ok(["ok", "degraded"].includes(health.json?.status), `got ${JSON.stringify(health.json)}`);
    if (process.env.CLERK_SECRET_KEY && process.env.CLERK_PUBLISHABLE_KEY) {
      assert.equal(health.status, 200, "with auth configured, a reachable database is enough for 200");
    } else {
      assert.equal(health.status, 503, "without Clerk keys the app reports degraded, never 401");
    }

    // `x-test-user-id` means nothing here: the production chain has no shim, so
    // Clerk middleware (or its absence) decides, and both paths reach 401.
    const list = await api.request("GET", "/opportunities?limit=50", { userId: ownerId });
    assert.equal(list.status, 401);
    assert.deepEqual(list.json, { error: "Authentication required" });

    const publicDetail = await api.request("GET", `/opportunities/${published.bundle.opportunity.id}`, { userId: ownerId });
    assert.equal(publicDetail.status, 401, "a published card is still behind a session");
    const privateDetail = await api.request("GET", `/opportunities/${held.bundle.opportunity.id}`, { userId: ownerId });
    assert.equal(privateDetail.status, 401);
    assertNoSecrets(`${list.text}${publicDetail.text}${privateDetail.text}`, suffix, "the unauthenticated bodies");
  } finally {
    await api.close();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId], documentUrls: [publicUrl, privateUrl],
    });
  }
});

test("H6. a user's own query and provider snippet never become readable data over HTTP", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httpquery", suffix);
  const strangerId = await seedUser(m, "httpqueryother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const excerptUrl = `https://example.org/${suffix}/http-excerpt`;
  const quoteUrl = `https://example.org/${suffix}/http-quote`;
  const excerptTitle = `Http Excerpt Climate Fellowship ${suffix}`;
  const quoteTitle = `Http Quote Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const excerpt = await ingest(m, runId, {
      url: excerptUrl, title: excerptTitle, suffix,
      text: programText(excerptTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "excerpt",
    });
    const quote = await ingest(m, runId, {
      url: quoteUrl, title: quoteTitle, suffix,
      text: programText(quoteTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(excerpt.bundle.opportunity.id, quote.bundle.opportunity.id);

    const byExcerptProse = await api.request(
      "GET",
      `/opportunities?limit=50&q=${encodeURIComponent(`PROSE_MARKER_${suffix} appears only well`)}`,
      { userId: strangerId },
    );
    assert.equal(byExcerptProse.json.items.some((item) => item.id === excerpt.bundle.opportunity.id), true,
      "excerpt prose is readable, so it is searchable");
    assert.equal(byExcerptProse.json.items.some((item) => item.id === quote.bundle.opportunity.id), false,
      "quote_only prose beyond the stored quote is neither readable nor searchable");

    const ownerQuery = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(`PRIVATE_QUERY_${suffix}`)}`, { userId: ownerId });
    const strangerQuery = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(`PRIVATE_QUERY_${suffix}`)}`, { userId: strangerId });
    assert.equal(ownerQuery.json.items.length, 0, "the run's search query is stored nowhere readable");
    assert.equal(strangerQuery.json.items.length, 0);

    const ownerSnippet = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(`PROVIDER_SNIPPET_${suffix}`)}`, { userId: ownerId });
    assert.equal(ownerSnippet.json.items.length, 0, "nor is the provider's snippet");

    const detail = await api.request("GET", `/opportunities/${quote.bundle.opportunity.id}`, { userId: ownerId });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.description.includes(`PRIVATE_QUERY_${suffix}`), false);
    assert.equal(detail.json.description.includes(`PROVIDER_SNIPPET_${suffix}`), false);
    // The excerpt card legitimately carries the page prose its reuse policy
    // allows; what must never appear anywhere is the discovery metadata.
    for (const secret of [`PRIVATE_QUERY_${suffix}`, `PROVIDER_SNIPPET_${suffix}`]) {
      assert.equal(byExcerptProse.text.includes(secret), false, `the search body must not contain ${secret}`);
    }
  } finally {
    await api.close();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [excerptUrl, quoteUrl],
    });
  }
});

test("H7. an operator revocation empties every readable endpoint over HTTP and deletes nothing", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httprevokeowner", suffix);
  const readerId = await seedUser(m, "httprevokereader", suffix);
  const saverId = await seedUser(m, "httprevokesaver", suffix);
  const lateSaverId = await seedUser(m, "httprevokelate", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/http-revoked`;
  const title = `Http Revoked Climate Fellowship ${suffix}`;
  const proseFragment = `PROSE_MARKER_${suffix} appears only well`;
  const opportunityIds = [];
  const reason = "The publisher withdrew consent for this page to be catalogued.";
  let bundle = null;

  const savedRow = async (userId) => (await m.db.select({ id: m.savedOpportunitiesTable.id })
    .from(m.savedOpportunitiesTable)
    .where(and(eq(m.savedOpportunitiesTable.userId, userId),
      eq(m.savedOpportunitiesTable.opportunityId, bundle.opportunity.id))))[0] ?? null;

  try {
    ({ bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "excerpt",
    }));
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public", "the policy published it first");

    const historicalRequirementId = randomUUID();
    const historicalEligibilityId = randomUUID();
    const requirementSecret = `REVOKED_REQUIREMENT_${suffix}`;
    const eligibilitySecret = `REVOKED_ELIGIBILITY_${suffix}`;
    const orphanSecret = `UNSUPPORTED_CHILD_${suffix}`;
    await m.db.insert(m.opportunityRequirementsTable).values([
      {
        id: historicalRequirementId,
        opportunityId: bundle.opportunity.id,
        label: "historical requirement",
        description: requirementSecret,
        isMandatory: true,
        evidenceIds: [bundle.evidence.id],
      },
      {
        id: randomUUID(),
        opportunityId: bundle.opportunity.id,
        label: "unsupported requirement",
        description: orphanSecret,
        evidenceIds: [],
      },
    ]);
    await m.db.insert(m.opportunityEligibilityTable).values([
      {
        id: historicalEligibilityId,
        opportunityId: bundle.opportunity.id,
        criterion: "historical",
        status: "unknown",
        explanation: eligibilitySecret,
        evidenceIds: [bundle.evidence.id],
      },
      {
        id: randomUUID(),
        opportunityId: bundle.opportunity.id,
        criterion: "unsupported",
        status: "unknown",
        explanation: orphanSecret,
        evidenceIds: [],
      },
    ]);

    // While published: readable, searchable, saveable by anyone with a session.
    const beforeList = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(title)}`, { userId: readerId });
    assert.equal(beforeList.json.items.some((item) => item.id === bundle.opportunity.id), true);
    const beforeSearch = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(proseFragment)}`, { userId: readerId });
    assert.equal(beforeSearch.json.items.some((item) => item.id === bundle.opportunity.id), true,
      "excerpt prose is searchable while the card is published");
    const beforeDetail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: readerId });
    assert.equal(beforeDetail.status, 200);
    assert.ok(beforeDetail.json.evidence.length > 0, "and its evidence is readable");
    assert.ok(beforeDetail.json.requirements.some((item) => item.id === historicalRequirementId));
    assert.ok(beforeDetail.json.eligibility.some((item) => item.criterion === "historical"));
    assert.equal(beforeDetail.text.includes(orphanSecret), false, "a child row without accessible support is never returned");
    const beforeSave = await api.request("POST", `/opportunities/${bundle.opportunity.id}/save`, { userId: saverId });
    assert.equal(beforeSave.status, 200, "a published card is saveable");
    assert.deepEqual(beforeSave.json, { saved: true });
    const beforeSaved = await api.request("GET", "/saved", { userId: saverId });
    assert.equal(beforeSaved.json.items.some((item) => item.id === bundle.opportunity.id), true);

    const revocation = await m.revokeSourcePublication(m.db, {
      sourceId: bundle.source.id,
      initiatedBy: OPERATOR,
      reason,
      initiatedAt: new Date("2026-11-21T09:00:00Z"),
    });
    assert.equal(revocation.changed, true);
    assert.equal(revocation.visibilityAfter, "run_private");

    // A reader with no personal claim on the card: gone from every endpoint.
    const afterList = await api.request("GET", "/opportunities?limit=50", { userId: readerId });
    assert.equal(afterList.status, 200);
    assert.equal(afterList.json.items.some((item) => item.id === bundle.opportunity.id), false,
      "a revoked card leaves the catalog a reader browses");
    const afterSearch = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(proseFragment)}`, { userId: readerId });
    assert.equal(afterSearch.json.items.some((item) => item.id === bundle.opportunity.id), false,
      "its prose is not matchable any more, so search cannot leak it");
    const afterTitleSearch = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(title)}`, { userId: readerId });
    assert.equal(afterTitleSearch.json.items.some((item) => item.id === bundle.opportunity.id), false);
    const afterDetail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: readerId });
    assert.equal(afterDetail.status, 404, "detail is indistinguishable from a missing card");
    assert.deepEqual(afterDetail.json, { error: "Opportunity not found" });
    assert.equal(JSON.stringify(afterDetail.json).includes("evidence"), false, "no evidence payload survives");

    // A write and a derived read gate on the same predicate as the reads.
    const lateSave = await api.request("POST", `/opportunities/${bundle.opportunity.id}/save`, { userId: lateSaverId });
    assert.equal(lateSave.status, 404, "a revoked card can no longer be saved");
    assert.equal(await savedRow(lateSaverId), null, "and the refused write created nothing");
    const lateMatch = await api.request("GET", `/opportunities/${bundle.opportunity.id}/match`, { userId: lateSaverId });
    assert.equal(lateMatch.status, 404, "the same holds for the derived readers");

    // A bookmark taken while the card was public keeps the card addressable —
    // that is the reader's own data, and deleting it is not what a revocation is
    // for — but every entitlement that came from publication goes with it.
    const afterSaved = await api.request("GET", "/saved", { userId: saverId });
    const savedCard = afterSaved.json.items.find((item) => item.id === bundle.opportunity.id);
    assert.ok(savedCard, "the bookmark itself is not silently destroyed");
    assert.equal(savedCard.description, title, "and the card degrades to its own title, not the revoked page text");
    assert.equal(savedCard.description.includes(`PROSE_MARKER_${suffix}`), false);
    const saverDetail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: saverId });
    assert.equal(saverDetail.status, 200, "the saver still reaches the row they bookmarked");
    assert.deepEqual(saverDetail.json.sources, [], "but the revoked source is no longer attributable to them");
    assert.deepEqual(saverDetail.json.evidence, [], "and none of its evidence is readable");
    assert.deepEqual(saverDetail.json.requirements, [], "historical requirement text loses its support with the source");
    assert.deepEqual(saverDetail.json.eligibility, [], "and historical eligibility text is withheld too");
    assert.equal(saverDetail.text.includes(requirementSecret), false);
    assert.equal(saverDetail.text.includes(eligibilitySecret), false);
    assert.equal(saverDetail.text.includes(orphanSecret), false);
    assert.equal(saverDetail.json.deadline, null, "a date only that source supported is withdrawn from the card");
    const saverSearch = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(proseFragment)}`, { userId: saverId });
    assert.equal(saverSearch.json.items.some((item) => item.id === bundle.opportunity.id), false,
      "not even the saver can match the revoked prose any more");

    // What revocation must not do: remove the discovery, its history, or the owner's read.
    assert.notEqual(await opportunityRow(m, bundle.opportunity.id), undefined, "the opportunity row is still there");
    assert.notEqual(await savedRow(saverId), null, "the bookmark row is still there");
    const ownerDetail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: ownerId });
    assert.equal(ownerDetail.status, 200, "the run owner keeps reading their own fetch");
    assert.ok(ownerDetail.json.description.includes(`PROSE_MARKER_${suffix}`));
    assert.equal(ownerDetail.json.sources.map((source) => source.id).includes(bundle.source.id), true);
    assert.ok(ownerDetail.json.requirements.some((item) => item.id === historicalRequirementId));
    assert.ok(ownerDetail.json.eligibility.some((item) => item.criterion === "historical"));
    assert.equal(ownerDetail.text.includes(orphanSecret), false, "ownership does not make an unsupported row readable");
    const [storedRequirement] = await m.db.select({ id: m.opportunityRequirementsTable.id })
      .from(m.opportunityRequirementsTable).where(eq(m.opportunityRequirementsTable.id, historicalRequirementId));
    const [storedEligibility] = await m.db.select({ id: m.opportunityEligibilityTable.id })
      .from(m.opportunityEligibilityTable).where(eq(m.opportunityEligibilityTable.id, historicalEligibilityId));
    assert.ok(storedRequirement && storedEligibility, "read-time filtering preserves the historical rows in storage");
    assertNoSecrets(`${afterList.text}${afterSearch.text}${afterDetail.text}${lateSave.text}${afterSaved.text}`
      + `${saverDetail.text}${saverSearch.text}`, suffix, "the post-revocation reader bodies");
  } finally {
    await api.close();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, readerId, saverId, lateSaverId], documentUrls: [url],
    });
  }
});

test("H8. a page that vouches for itself is never an official card over HTTP", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httptrustowner", suffix);
  const strangerId = await seedUser(m, "httptrustother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  // Two hosts the fixture page declares itself the official programme on, with a
  // canonical URL, JSON-LD publisher and footer to prove it: an unrelated
  // aggregator, and a subdomain of a host the operator *has* approved.
  const aggregatorUrl = `https://climate-grant-roundup.example.net/${suffix}/http-trust`;
  const subdomainUrl = `https://blog.example.org/${suffix}/http-trust`;
  const aggregatorTitle = `Http Trust Aggregator Climate Fellowship ${suffix}`;
  const subdomainTitle = `Http Trust Subdomain Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    // The operator's approval covers exactly `example.org`, and the registry
    // allows the provider's terms, so publisher trust is the only fact failing.
    const aggregator = await ingest(m, runId, {
      url: aggregatorUrl, title: aggregatorTitle, suffix,
      text: programText(aggregatorTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    const subdomain = await ingest(m, runId, {
      url: subdomainUrl, title: subdomainTitle, suffix,
      text: programText(subdomainTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(aggregator.bundle.opportunity.id, subdomain.bundle.opportunity.id);

    for (const [label, result, expectedHost, titleUnderTest] of [
      ["an unaffiliated aggregator host", aggregator, "climate-grant-roundup.example.net", aggregatorTitle],
      ["a subdomain of an approved host", subdomain, "blog.example.org", subdomainTitle],
    ]) {
      assert.equal(result.bundle.source.visibility, "run_private", `${label} stays closed`);
      assert.equal(result.bundle.provenance.publication.ruleId, "publisher_not_trusted",
        `${label} fails on the operator's record, not on the page's own claims`);
      assert.equal(result.bundle.provenance.publication.publisherTrustRule, "no_approved_publisher_record");
      assert.equal(result.bundle.provenance.publication.publisherTrustState, "unknown");

      const list = await api.request(
        "GET",
        `/opportunities?limit=50&q=${encodeURIComponent(titleUnderTest)}`,
        { userId: strangerId },
      );
      assert.equal(list.status, 200);
      assert.equal(list.json.items.some((item) => item.id === result.bundle.opportunity.id), false,
        `${label} never reaches a catalog reader`);
      const ownerList = await api.request(
        "GET",
        `/opportunities?limit=50&q=${encodeURIComponent(titleUnderTest)}`,
        { userId: ownerId },
      );
      assert.equal(ownerList.json.items.some((item) => item.id === result.bundle.opportunity.id), true,
        `${label} really exists: only the stranger is blind to it`);
      const detail = await api.request("GET", `/opportunities/${result.bundle.opportunity.id}`, { userId: strangerId });
      assert.equal(detail.status, 404, `${label} is 404 for a stranger`);
      assertNoSecrets(`${list.text}${detail.text}`, suffix, `the ${label} bodies`);

      const owner = await api.request("GET", `/opportunities/${result.bundle.opportunity.id}`, { userId: ownerId });
      assert.equal(owner.status, 200, `${label} stays readable inside the run that fetched it`);
      assert.equal(owner.json.sources[0].domain, expectedHost, "the card names the host it came from");
      assert.equal(owner.json.eligibilityStatus, "unknown", "and nothing about it is marked verified");
      assert.equal(/"(?:verified|approved|certified|officiallyVerified|isVerified)"\s*:/.test(owner.text), false,
        "the contract exposes no approval boolean for a self-declared publisher");
    }

    // Reprocessing the same page with the same self-declarations cannot publish
    // it either: the second fetch is held by the identical operator fact.
    const replay = await ingest(m, runId, {
      url: aggregatorUrl, title: aggregatorTitle, suffix,
      text: programText(aggregatorTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      retrievedAt: new Date(Date.now() + 86_400_000),
    });
    assert.equal(replay.bundle.source.visibility, "run_private",
      "a re-fetch publishes nothing while the operator's own record is missing");
    assert.equal(replay.bundle.provenance.publication.ruleId, "publisher_not_trusted");
  } finally {
    await api.close();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId],
      documentUrls: [aggregatorUrl, subdomainUrl],
    });
  }
});

test("H9. concurrent plan requests return one complete plan and repair an empty legacy plan", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "httpplanowner", suffix);
  const readerId = await seedUser(m, "httpplanreader", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/http-plan`;
  const title = `Http Plan Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(bundle.opportunity.id);

    const responses = await Promise.all(Array.from({ length: 8 }, () => (
      api.request("POST", `/opportunities/${bundle.opportunity.id}/plans`, { userId: readerId })
    )));
    assert.ok(responses.every((response) => response.status === 201), responses.map((response) => response.text).join("\n"));
    assert.ok(responses.every((response) => response.json.tasks.length === 4), "every concurrent response contains the complete task set");
    assert.equal(new Set(responses.map((response) => response.json.id)).size, 1, "all requests return the same plan");

    const plans = await m.db.select().from(m.applicationPlansTable)
      .where(and(eq(m.applicationPlansTable.userId, readerId), eq(m.applicationPlansTable.opportunityId, bundle.opportunity.id)));
    assert.equal(plans.length, 1, "the unique user/opportunity constraint yields one plan");
    const planId = plans[0].id;
    let tasks = await m.db.select().from(m.applicationTasksTable).where(eq(m.applicationTasksTable.planId, planId));
    assert.equal(tasks.length, 4, "the plan and all four tasks commit together");
    assert.equal(new Set(tasks.map((task) => task.id)).size, 4);
    assert.deepEqual(tasks.map((task) => task.title).sort(), [
      "Create or confirm your application account",
      "Prepare your application materials",
      "Read official eligibility requirements",
      "Review before submitting manually",
    ].sort());
    assert.ok(tasks.every((task) => task.status === "todo" && task.suggested));

    const repeated = await api.request("POST", `/opportunities/${bundle.opportunity.id}/plans`, { userId: readerId });
    assert.equal(repeated.status, 201);
    assert.equal(repeated.json.id, planId, "an idempotent retry keeps the existing plan");
    tasks = await m.db.select().from(m.applicationTasksTable).where(eq(m.applicationTasksTable.planId, planId));
    assert.equal(tasks.length, 4, "the retry does not duplicate tasks");

    await m.db.delete(m.applicationTasksTable).where(eq(m.applicationTasksTable.planId, planId));
    const repaired = await api.request("POST", `/opportunities/${bundle.opportunity.id}/plans`, { userId: readerId });
    assert.equal(repaired.status, 201);
    assert.equal(repaired.json.id, planId);
    assert.equal(repaired.json.tasks.length, 4, "a prior empty plan is repaired without replacing its identity");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [url] });
  }
});
