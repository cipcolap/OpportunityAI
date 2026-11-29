import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import { declaringPageHtml, silentPageHtml } from "./test/publication-fixture.mjs";
import {
  DECLARED_PUBLISHED_AT,
  FIXTURE_PUBLISHER_APPROVAL,
  NOW,
  PUBLISHER,
  cleanup,
  ingest,
  makeRun,
  opportunityRow,
  programText,
  publicationEvents,
  seedUser,
  setApprovedPublisherDomains,
  visibilityEvents,
} from "./test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("./domain.ts"),
    import("./research-engine/persist.ts"),
    import("./research-engine/job-runner.ts"),
    import("./research-engine/queue.ts"),
    import("./sources/candidate.ts"),
    import("./provenance/read-model.ts"),
    import("./provenance/repository.ts"),
    import("./provenance/fact-projection.ts"),
    import("./provenance/authority.ts"),
    import("./sources/page-metadata.ts"),
    import("./sources/official-page.ts"),
    import("./sources/registry.ts"),
    import("./sources/types.ts"),
    import("./research-source.ts"),
    import("./provenance/publication.ts"),
    import("./provenance/publisher-trust.ts"),
    import("./provenance/revocation.ts"),
    import("./provenance/revocation-audit.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

function stubSearchAdapter(m, candidates) {
  const definition = m.getSourceDefinition("tavily");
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

function stubPageAdapter(m, pages) {
  return new m.OfficialPageAdapter({
    fetchPage: async (url) => {
      const page = pages.get(url);
      assert.ok(page, `the stubbed reader was asked for an unknown URL: ${url}`);
      const publication = m.extractPagePublicationSignals({
        html: page.html,
        host: new URL(url).hostname,
        canonicalUrl: m.canonicalizeSourceUrl(url),
        now: NOW,
      });
      return {
        finalUrl: url,
        title: page.title,
        domain: new URL(url).hostname,
        retrievedAt: NOW,
        textContent: page.text,
        links: [],
        publication,
        httpStatus: 200,
        contentType: "text/html",
      };
    },
  });
}

async function insertDueJob(m, runId, sourceKey) {
  const jobId = randomUUID();
  const workerId = `vis_worker_${runId.slice(0, 8)}`;
  await m.db.insert(m.researchJobsTable).values({
    id: jobId,
    runId,
    kind: "source",
    sourceKey,
    maxAttempts: 3,
    availableAt: new Date("2020-01-01T00:00:00Z"),
  });
  return jobId;
}

async function claimSpecificJob(m, workerId, jobId) {
  for (let guard2 = 0; guard2 < 10; guard2 += 1) {
    const job = await m.claimNextJob(workerId);
    assert.ok(job, "the claimed source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the visibility fixture for another run.");
  }
  throw new Error("Could not claim the fixture's own source job.");
}

test("V1. a policy-published opportunity is readable by a user who never ran a search", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "owner", suffix);
  const strangerId = await seedUser(m, "stranger", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/published-program`;
  const title = `Published Climate Fellowship ${suffix}`;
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
    assert.equal(bundle.source.visibility, "public", "terms, authority, cycle, and a declared date all agree");
    assert.equal(bundle.provenance.publication.ruleId, "official_source_published");
    assert.equal(bundle.provenance.publication.granted, true);
    assert.equal(bundle.provenance.publication.policyVersion, m.PUBLICATION_POLICY_VERSION);

    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), true);
    const list = await m.listOpportunityViews(strangerId, { limit: 100 });
    assert.ok(list.some((item) => item.id === bundle.opportunity.id), "the card is in the shared catalog");
    assert.ok((await m.countOpportunityViews(strangerId, { limit: 100 })) >= 1);

    const detail = await m.getOpportunityDetail(strangerId, await opportunityRow(m, bundle.opportunity.id));
    assert.deepEqual(detail.sources.map((source) => source.id), [bundle.source.id]);
    assert.ok(detail.evidence.length > 0, "published provenance is attributable to a reader");

    const strangerRuns = await m.db.select({ id: m.agentRunsTable.id }).from(m.agentRunsTable)
      .where(eq(m.agentRunsTable.userId, strangerId));
    assert.equal(strangerRuns.length, 0, "the reader has no run, so only the catalog branch can match");
    const [saved] = await m.db.select({ id: m.savedOpportunitiesTable.id }).from(m.savedOpportunitiesTable)
      .where(eq(m.savedOpportunitiesTable.userId, strangerId));
    assert.equal(saved, undefined, "and has saved nothing either");

    const events = await visibilityEvents(m, bundle.source.id);
    assert.equal(events.length, 1, "the grant is exactly one audited event");
    assert.equal(events[0].details.visibilityBefore, "run_private");
    assert.equal(events[0].details.visibilityAfter, "public");
    assert.equal(events[0].details.ruleId, "official_source_published");
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url],
    });
  }
});

test("V2. a private discovery never reaches another user, in any read path", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "hold", suffix);
  const strangerId = await seedUser(m, "holdother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/registry-restricted`;
  const title = `Restricted Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle, discovery } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "restricted",
    });
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "run_private");
    assert.equal(bundle.provenance.publication.ruleId, "terms_not_allowed");
    assert.equal(bundle.provenance.publication.granted, false);

    assert.ok(discovery, "the discovery record itself still exists for its owner");
    assert.equal(discovery.runId, runId, "and is keyed to the run that produced it");
    const [otherDiscovery] = await m.db.select({ id: m.candidateDiscoveriesTable.id })
      .from(m.candidateDiscoveriesTable)
      .innerJoin(m.agentRunsTable, eq(m.agentRunsTable.id, m.candidateDiscoveriesTable.runId))
      .where(and(
        eq(m.agentRunsTable.userId, strangerId),
        eq(m.candidateDiscoveriesTable.canonicalUrl, url),
      ));
    assert.equal(otherDiscovery, undefined, "no other user's run holds this discovery");
    assert.equal(m.DISCOVERY_RECORD_VISIBILITY, "owner_run_only");

    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false);
    assert.equal(await m.isOpportunityVisible(ownerId, bundle.opportunity.id), true);
    const strangerList = await m.listOpportunityViews(strangerId, { limit: 100 });
    assert.equal(strangerList.some((item) => item.id === bundle.opportunity.id), false);

    const detail = await m.getOpportunityDetail(strangerId, await opportunityRow(m, bundle.opportunity.id));
    assert.equal(detail, null, "the read model gates itself: a direct call without access returns nothing at all");
    // The route's own pre-check is still there, but it is no longer the only
    // thing standing between a stranger and this opportunity's sources,
    // evidence, requirements and prose — and the HTTP suite asserts the 404.
    const serialized = JSON.stringify({ list: strangerList, detail });
    for (const secret of [`PRIVATE_QUERY_${suffix}`, `PROVIDER_SNIPPET_${suffix}`, `PROSE_MARKER_${suffix}`]) {
      assert.equal(serialized.includes(secret), false, `${secret} never leaves the owner`);
    }

    const ownerDetail = await m.getOpportunityDetail(ownerId, await opportunityRow(m, bundle.opportunity.id));
    assert.deepEqual(ownerDetail.sources.map((source) => source.id), [bundle.source.id], "the owner still reads their own run");
    assert.equal((await visibilityEvents(m, bundle.source.id)).length, 0, "a held decision writes no visibility event");
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url],
    });
  }
});

test("V3. missing publisher metadata never publishes, and a name alone is not ownership", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "meta", suffix);
  const runId = await makeRun(m, userId, "climate fellowship");
  const strangerId = await seedUser(m, "metaother", suffix);
  const cases = [
    { name: "silent page", html: null, silent: true, termsStatus: "allowed", rule: "authority_not_official", authorityRule: "insufficient_signals" },
    { name: "dated publisher", published: true, termsStatus: "allowed", rule: "official_source_published", authorityRule: "organizer_primary_page" },
    { name: "undated publisher", published: false, termsStatus: "allowed", rule: "authority_not_official", authorityRule: "publication_not_recorded" },
    { name: "publisher name only", silent: true, termsStatus: "allowed", extra: { publisherName: PUBLISHER }, rule: "authority_not_official", authorityRule: "insufficient_signals" },
  ];
  const opportunityIds = [];
  const urls = [];
  const sourceIds = [];

  try {
    const results = [];
    for (const [index, testCase] of cases.entries()) {
      const url = `https://example.org/${suffix}/metadata-case-${index}`;
      const title = `Metadata Case ${index} Fellowship ${suffix}`;
      urls.push(url);
      const { bundle } = await ingest(m, runId, {
        url, title, suffix,
        text: programText(title, suffix),
        html: testCase.silent ? silentPageHtml({ title, text: programText(title, suffix) }) : undefined,
        publishedAt: testCase.published ? DECLARED_PUBLISHED_AT : null,
        termsStatus: testCase.termsStatus,
        approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
        provenanceExtra: testCase.extra,
      });
      opportunityIds.push(bundle.opportunity.id);
      sourceIds.push(bundle.source.id);
      results.push({ bundle, rule: testCase.rule, authorityRule: testCase.authorityRule, title });
    }

    for (const { bundle, rule, authorityRule, title } of results) {
      assert.equal(bundle.provenance.publication.ruleId, rule, `${title} resolves to its own rule`);
      assert.equal(bundle.provenance.authorityRule, authorityRule, `${title} records why its authority tier is what it is`);
      if (rule === "official_source_published") {
        assert.equal(bundle.source.visibility, "public");
        assert.equal(bundle.provenance.publication.granted, true);
      } else {
        assert.equal(bundle.source.visibility, "run_private", "an absent precondition keeps the column default");
        assert.equal(bundle.provenance.publication.granted, false);
        assert.equal((await visibilityEvents(m, bundle.source.id)).length, 0);
        assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false);
      }
    }

    // The undated page is held by the publication policy because a missing
    // publication date never produces an official tier; the reason chain is
    // auditable rather than collapsed into one generic refusal.
    const undated = results[2];
    assert.match(undated.bundle.provenance.publication.reason, /no official tier/i);
    assert.equal(undated.bundle.source.authority, "unknown", "an undated page holds no tier to publish with");

    const [silentSource] = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.url, urls[0]));
    assert.equal(silentSource.authority, "unknown", "a page that declares nothing about itself grants no tier");
    const [nameOnlySource] = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.url, urls[3]));
    assert.equal(nameOnlySource.authority, "unknown", "a publisher name passed by a caller is not page-proven ownership");
    assert.equal(nameOnlySource.visibility, "run_private");
    const [undatedSource] = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.url, urls[2]));
    assert.equal(undatedSource.visibility, "run_private", "an undated page is not a publication record");
    const [datedSource] = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.url, urls[1]));
    assert.equal(datedSource.visibility, "public");
  } finally {
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: urls, sourceIds });
  }
});

test("V4. a public card never reveals prose its reuse policy does not allow", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "excerpt", suffix);
  const strangerId = await seedUser(m, "excerptother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/quote-only-program`;
  const title = `Quote Only Climate Fellowship ${suffix}`;
  const text = programText(title, suffix);
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix, text,
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "quote_only",
    });
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public", "the card itself is published");
    assert.equal(bundle.source.reusePolicy, "quote_only");

    const row = await opportunityRow(m, bundle.opportunity.id);
    assert.ok(row.description.includes(`PROSE_MARKER_${suffix}`), "the stored page prose does contain the marker");
    assert.ok(bundle.evidence.quote.length <= 480);

    const [strangerCard] = await m.listOpportunityViews(strangerId, { limit: 100, q: title });
    assert.ok(strangerCard, "the stranger can reach the card");
    assert.equal(strangerCard.description, bundle.evidence.quote, "and reads only the stored quote");
    assert.equal(strangerCard.description.includes(`PROSE_MARKER_${suffix}`), false);
    assert.equal(strangerCard.description.length <= 480, true);

    const [ownerCard] = await m.listOpportunityViews(ownerId, { limit: 100, q: title });
    assert.equal(ownerCard.description, bundle.evidence.quote,
      "quote_only exposes only the stored quote even to the run owner");
    assert.equal(ownerCard.description.includes(`PROSE_MARKER_${suffix}`), false);
    assert.equal(ownerCard.description.length <= 480, true);

    const strangerDetail = await m.getOpportunityDetail(strangerId, row);
    const serialized = JSON.stringify({ card: strangerCard, detail: strangerDetail });
    assert.equal(serialized.includes(`PROSE_MARKER_${suffix}`), false, "nor does the detail endpoint leak it");
    assert.equal(serialized.includes(`PROVIDER_SNIPPET_${suffix}`), false);
    assert.equal(serialized.includes(`PRIVATE_QUERY_${suffix}`), false);
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url],
    });
  }
});

test("V5. link_only publishes attribution only; excerpt is what allows prose", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "reuse", suffix);
  const strangerId = await seedUser(m, "reuseother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const linkOnlyUrl = `https://example.org/${suffix}/link-only-program`;
  const excerptUrl = `https://example.org/${suffix}/excerpt-program`;
  const linkOnlyTitle = `Link Only Climate Fellowship ${suffix}`;
  const excerptTitle = `Excerpt Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const linkOnly = await ingest(m, runId, {
      url: linkOnlyUrl, title: linkOnlyTitle, suffix,
      text: programText(linkOnlyTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "link_only",
    });
    opportunityIds.push(linkOnly.bundle.opportunity.id);
    const excerpt = await ingest(m, runId, {
      url: excerptUrl, title: excerptTitle, suffix,
      text: programText(excerptTitle, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "excerpt",
    });
    opportunityIds.push(excerpt.bundle.opportunity.id);

    assert.equal(linkOnly.bundle.source.visibility, "public", "a link-only source may still be catalogued");
    assert.equal(excerpt.bundle.source.visibility, "public");

    const [strangerLinkCard] = await m.listOpportunityViews(strangerId, { limit: 100, q: linkOnlyTitle });
    assert.equal(strangerLinkCard.description, linkOnly.bundle.source.title, "its card shows attribution and nothing else");
    assert.equal(strangerLinkCard.description.includes(`PROSE_MARKER_${suffix}`), false);

    const [ownerLinkCard] = await m.listOpportunityViews(ownerId, { limit: 100, q: linkOnlyTitle });
    assert.equal(ownerLinkCard.description, linkOnly.bundle.source.title,
      "link_only is attribution-only for the run owner too");
    assert.equal(ownerLinkCard.description.includes(`PROSE_MARKER_${suffix}`), false);

    const linkRow = await opportunityRow(m, linkOnly.bundle.opportunity.id);
    const strangerLinkDetail = await m.getOpportunityDetail(strangerId, linkRow);
    assert.equal(strangerLinkDetail.evidence.length, 0, "no content is readable out of a link_only source");
    const ownerLinkDetail = await m.getOpportunityDetail(ownerId, linkRow);
    assert.equal(ownerLinkDetail.evidence.length, 0, "not even for the run that fetched it");
    assert.deepEqual(strangerLinkDetail.sources.map((source) => source.id), [linkOnly.bundle.source.id], "attribution survives");

    const [strangerExcerptCard] = await m.listOpportunityViews(strangerId, { limit: 100, q: excerptTitle });
    const excerptRow = await opportunityRow(m, excerpt.bundle.opportunity.id);
    assert.equal(strangerExcerptCard.description, excerptRow.description, "excerpt policy allows the page prose");
    assert.equal(strangerExcerptCard.description.includes(`PROSE_MARKER_${suffix}`), true);

    const byProse = `PROSE_MARKER_${suffix} appears only well`;
    const ownerMatches = await m.listOpportunityViews(ownerId, { limit: 100, q: byProse });
    assert.equal(ownerMatches.some((item) => item.id === linkOnly.bundle.opportunity.id), false,
      "link_only prose is not searchable even by the run owner");
    assert.ok(ownerMatches.some((item) => item.id === excerpt.bundle.opportunity.id),
      "excerpt prose remains searchable by the run owner");
    const strangerMatches = await m.listOpportunityViews(strangerId, { limit: 100, q: byProse });
    assert.equal(strangerMatches.some((item) => item.id === linkOnly.bundle.opportunity.id), false, "a stranger cannot match hidden prose");
    assert.ok(strangerMatches.some((item) => item.id === excerpt.bundle.opportunity.id), "readable prose is searchable");
    assert.equal(m.cardProseTierFor("link_only"), "attribution");
    assert.equal(m.cardProseTierFor("quote_only"), "quote");
    assert.equal(m.cardProseTierFor("excerpt"), "full");
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId],
      documentUrls: [linkOnlyUrl, excerptUrl],
    });
  }
});

test("V6. publication makes a card visible, never officially verified", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "verify", suffix);
  const strangerId = await seedUser(m, "verifyother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/verified-program`;
  const title = `Verification Climate Fellowship ${suffix}`;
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
    assert.equal(bundle.source.visibility, "public");
    assert.equal(bundle.source.authority, "official_primary", "the tier is about the source, not the card");

    const row = await opportunityRow(m, bundle.opportunity.id);
    assert.equal(row.eligibilityStatus, "unknown", "no eligibility fact was stated, so nothing is verified");
    assert.deepEqual(row.countries, []);
    assert.deepEqual(row.fields, []);
    assert.equal(row.ageMin, null);
    assert.equal(row.provenanceStatus, "official_supported", "which is a provenance label, not a verification flag");

    const card = await m.getOpportunityView(strangerId, row);
    assert.equal(card.eligibilityStatus, "unknown", "a published card is not a verified one");
    assert.equal(card.availabilityStatus, row.availabilityStatus);
    assert.deepEqual(
      Object.keys(card).filter((key) => /verif|official|trust|badge|approved|certified/i.test(key)).sort(),
      ["lastVerifiedAt", "officialUrl"],
      "the contract exposes a timestamp and the organizer URL, never an approval boolean",
    );

    const detail = await m.getOpportunityDetail(strangerId, row);
    assert.deepEqual(detail.eligibility, [], "an unbacked ingestion placeholder is not source evidence");
    assert.deepEqual(detail.requirements, [], "nor is an unsupported requirement row");

    const events = await visibilityEvents(m, bundle.source.id);
    assert.equal(events.length, 1);
    for (const key of ["eligibilityStatus", "availabilityStatus", "statusAfter"]) {
      assert.equal(key in events[0].details, false, "the visibility event carries no verification change");
    }
    assert.deepEqual(
      Object.keys(m.evaluateSourcePublication({
        termsStatus: "allowed", reusePolicy: "quote_only", authority: "official_primary",
        currentCycle: true, publishedAt: DECLARED_PUBLISHED_AT, currentVisibility: "run_private",
        publisherTrust: m.evaluatePublisherTrust({
          host: "example.org", declaredPublisher: PUBLISHER, entries: [{ host: "example.org", organizerKey: "example foundation" }],
        }),
      })).sort(),
      ["granted", "reason", "ruleId", "visibility"],
      "the policy can only decide visibility",
    );
    assert.match(m.VISIBILITY_AXES.verification, /never a visibility input/);
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url],
    });
  }
});

test("V7. unsupported, hidden, and contradictory claims never fill projected fields", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "claims", suffix);
  const runId = await makeRun(m, userId, "climate fellowship");
  const url = `https://example.org/${suffix}/weak-claims-program`;
  const title = `Weak Claims Climate Fellowship ${suffix}`;
  const text = programText(title, suffix, [
    "The participation fee is €5.000.",
    "The fellowship is free of charge.",
  ]);
  const privateUrl = `https://partner-${suffix}.example.org/${suffix}/weak-claims-private`;
  const derivedUrl = `https://other-${suffix}.example.org/${suffix}/weak-claims-derived`;
  const staleUrl = `https://stale-${suffix}.example.org/${suffix}/weak-claims-stale`;
  const opportunityIds = [];
  const sourceIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix, text,
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public");
    assert.ok(bundle.opportunity.deadline, "the stated deadline is projected");

    const seedSource = async (seedUrl, visibility, authority) => {
      const sourceId = randomUUID();
      sourceIds.push(sourceId);
      await m.db.insert(m.opportunitySourcesTable).values({
        id: sourceId,
        opportunityId: bundle.opportunity.id,
        url: seedUrl,
        title,
        domain: new URL(seedUrl).hostname,
        sourceType: "opportunity",
        sourceRole: "supporting",
        authority,
        visibility,
        reusePolicy: "quote_only",
        independenceStatus: "independent",
        independenceGroup: `domain:${new URL(seedUrl).hostname}`,
        retrievedAt: NOW,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
        lastConfirmedAt: NOW,
        isActive: true,
      });
      return sourceId;
    };
    const seedClaim = async (sourceId, seedUrl, claim, cycleState) => {
      const recorded = await m.recordDocument(m.db, {
        canonicalUrl: seedUrl,
        title,
        domain: new URL(seedUrl).hostname,
        retrievedAt: NOW,
        textContent: claim.quote,
        cycleState,
      });
      await m.db.insert(m.factClaimsTable).values({
        id: randomUUID(),
        opportunityId: bundle.opportunity.id,
        sourceId,
        documentId: recorded.document.id,
        factKey: claim.factKey,
        originalValue: claim.value,
        valueText: claim.value,
        normalizedValue: claim.normalized,
        quote: claim.quote,
        confidence: "0.700",
        claimStatus: claim.status,
        extractionMethod: "deterministic_rule",
        extractorVersion: "test-1",
        observedAt: NOW,
        extractedAt: NOW,
        lastConfirmedAt: NOW,
      });
    };

    await seedClaim(
      await seedSource(privateUrl, "run_private", "official_primary"),
      privateUrl,
      {
        factKey: "eligibility.countries", value: "Germany, France", normalized: "France,Germany",
        quote: "Open to applicants from Germany and France.", status: "stated",
      },
      "current",
    );
    await seedClaim(
      await seedSource(derivedUrl, "public", "official_secondary"),
      derivedUrl,
      {
        factKey: "eligibility.fields", value: "Climate science", normalized: "Climate science",
        quote: "A page that implies climate science without stating it.", status: "derived",
      },
      "current",
    );
    const staleDeadline = NOW.getUTCFullYear() - 1;
    await seedClaim(
      await seedSource(staleUrl, "public", "official_primary"),
      staleUrl,
      {
        factKey: "deadline", value: `Closed on 30 September ${staleDeadline}`, normalized: `${staleDeadline}-09-30`,
        quote: "Applications closed on 30 September last year.", status: "stated",
      },
      "unknown",
    );

    const projection = await m.projectOpportunityFacts(m.db, bundle.opportunity.id);
    assert.equal(projection.suppressed.privacy >= 1, true, "a private claim is withheld from the shared row");
    assert.equal(projection.suppressed.notStated >= 1, true, "a derived claim states nothing of its own");
    assert.equal(projection.suppressed.outOfCycle >= 1, true, "an out-of-cycle date is not current");
    assert.ok(projection.conflicts.some((conflict) => conflict.includes("cost.")), "free and fee contradict each other");

    const row = await opportunityRow(m, bundle.opportunity.id);
    assert.deepEqual(row.countries, [], "the private countries claim never lands");
    assert.deepEqual(row.fields, [], "the derived fields claim never lands");
    assert.equal(row.costAmount, null);
    assert.equal(row.costCurrency, null);
    assert.equal(row.isFree, null);
    assert.equal(row.deadline?.getUTCFullYear(), NOW.getUTCFullYear() + 1, "only the current, published date survives");
    assert.equal(row.eligibilityStatus, "unknown");
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [userId],
      documentUrls: [url, privateUrl, derivedUrl, staleUrl], sourceIds,
    });
  }
});

test("V8. one user cannot read another user's private data by any identifier", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "priv", suffix);
  const strangerId = await seedUser(m, "privother", suffix);
  const runId = await makeRun(m, ownerId, "private research");
  const url = `https://example.org/${suffix}/private-by-id`;
  const title = `Private By Id Fellowship ${suffix}`;
  const secret = `SECRET_ELIGIBILITY_${suffix}`;
  const opportunityIds = [];

  try {
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix, [`Only ${secret} holders may apply.`]),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: null,
    });
    opportunityIds.push(bundle.opportunity.id);
    const row = await opportunityRow(m, bundle.opportunity.id);
    assert.ok(row.description.includes(secret), "the private data exists on the shared tables");

    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false);
    assert.equal(await m.isOpportunityVisible(ownerId, bundle.opportunity.id), true);

    const provenanceReady = await m.provenanceSchemaReady(m.db);
    const hardeningReady = await m.provenanceHardeningReady(m.db);
    assert.equal(provenanceReady, true);
    const strangerSources = await m.loadAccessibleSources(bundle.opportunity.id, strangerId, provenanceReady);
    assert.equal(strangerSources.length, 0, "sources are hidden in SQL");

    const ownerEvidence = await m.projectOpportunityEvidence({
      opportunityId: bundle.opportunity.id, userId: ownerId, provenanceReady, hardeningReady,
      referencedEvidenceIds: new Set(),
    });
    const strangerEvidence = await m.projectOpportunityEvidence({
      opportunityId: bundle.opportunity.id, userId: strangerId, provenanceReady, hardeningReady,
      referencedEvidenceIds: new Set(),
    });
    assert.ok(ownerEvidence.evidence.length > 0, "the owner reads their own claims");
    assert.equal(strangerEvidence.evidence.length, 0, "a stranger reads none");

    const strangerDetail = await m.getOpportunityDetail(strangerId, row);
    assert.equal(strangerDetail, null, "the read model refuses a direct call for an unreadable card");
    const strangerCards = await m.listOpportunityViews(strangerId, { limit: 100 });
    const searchable = await m.listOpportunityViews(strangerId, { limit: 100, q: secret });
    assert.equal(searchable.some((item) => item.id === bundle.opportunity.id), false, "nor through a text search");
    assert.equal(searchable.length, 0);
    const serialized = JSON.stringify({ cards: strangerCards, searchable, detail: strangerDetail });
    for (const forbidden of [secret, url, `PRIVATE_QUERY_${suffix}`, `PROVIDER_SNIPPET_${suffix}`]) {
      assert.equal(serialized.includes(forbidden), false, `${forbidden} is not disclosed`);
    }

    const ownerDetail = await m.getOpportunityDetail(ownerId, row);
    assert.ok(ownerDetail.evidence.length > 0);
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [url],
    });
  }
});

test("V9. reprocessing changes nothing about publication without a decision", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "replay", suffix);
  const runId = await makeRun(m, userId, "climate fellowship");
  const url = `https://example.org/${suffix}/replayed-program`;
  const title = `Replayed Climate Fellowship ${suffix}`;
  const heldUrl = `https://example.org/${suffix}/replayed-held-program`;
  const heldTitle = `Replayed Held Climate Fellowship ${suffix}`;
  const opportunityIds = [];

  try {
    const first = await ingest(m, runId, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    opportunityIds.push(first.bundle.opportunity.id);
    assert.equal(first.bundle.source.visibility, "public");
    assert.equal(first.bundle.provenance.publication.granted, true);

    const replay = await ingest(m, runId, {
      url, title, suffix,
      text: `${programText(title, suffix)} Extra sentence for the replayed edition.`,
      html: silentPageHtml({ title, text: programText(title, suffix) }),
      publishedAt: null,
      termsStatus: null,
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      retrievedAt: new Date(NOW.getTime() + 3 * 86_400_000),
    });
    assert.equal(replay.bundle.source.id, first.bundle.source.id, "the same URL reuses the same source row");
    assert.notEqual(replay.bundle.document.id, first.bundle.document.id, "but the new edition is stored");
    assert.equal(replay.bundle.source.visibility, "public",
      "page noise never revokes a published source while the operator's own facts still hold");
    assert.equal(replay.bundle.provenance.publication.granted, false);
    assert.equal(replay.bundle.provenance.publication.ruleId, "terms_not_allowed");
    const events = await visibilityEvents(m, first.bundle.source.id);
    assert.equal(events.length, 1, "and writes no second visibility event");

    const heldFirst = await ingest(m, runId, {
      url: heldUrl, title: heldTitle, suffix,
      text: programText(heldTitle, suffix),
      html: silentPageHtml({ title: heldTitle, text: programText(heldTitle, suffix) }),
      publishedAt: null,
      termsStatus: null,
    });
    opportunityIds.push(heldFirst.bundle.opportunity.id);
    assert.equal(heldFirst.bundle.source.visibility, "run_private");
    assert.equal((await visibilityEvents(m, heldFirst.bundle.source.id)).length, 0);

    const heldReplay = await ingest(m, runId, {
      url: heldUrl, title: heldTitle, suffix,
      text: `${programText(heldTitle, suffix)} Second held observation.`,
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      retrievedAt: new Date(NOW.getTime() + 4 * 86_400_000),
    });
    assert.equal(heldReplay.bundle.source.visibility, "public", "publication happens only when the preconditions hold");
    assert.equal(heldReplay.bundle.provenance.publication.granted, true);
    const heldEvents = await visibilityEvents(m, heldReplay.bundle.source.id);
    assert.equal(heldEvents.length, 1);
    assert.equal(heldEvents[0].details.visibilityBefore, "run_private");
    assert.equal(heldEvents[0].details.ruleId, "official_source_published");
    assert.equal(heldEvents[0].details.termsStatus, "allowed");
    assert.equal(heldEvents[0].details.policy, m.PUBLICATION_POLICY_VERSION);
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url, heldUrl],
    });
  }
});

test("V10. the worker passes and stores publication metadata end to end", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "worker", suffix);
  const heldUserId = await seedUser(m, "workerheld", suffix);
  const strangerId = await seedUser(m, "workerother", suffix);
  const runId = await makeRun(m, userId, "climate fellowship");
  const heldRunId = await makeRun(m, heldUserId, "climate fellowship");
  const url = `https://example.org/${suffix}/worker-program`;
  const title = `Worker Climate Fellowship ${suffix}`;
  const heldUrl = `https://example.org/${suffix}/worker-undated`;
  const heldTitle = `Worker Undated Climate Fellowship ${suffix}`;
  const text = programText(title, suffix);
  const heldText = programText(heldTitle, suffix);
  const opportunityIds = [];
  // The worker calls no ingest() wrapper, so the operator approval is the environment it runs in.
  const restoreApproval = setApprovedPublisherDomains(FIXTURE_PUBLISHER_APPROVAL);

  try {
    assert.equal(m.getSourceDefinition("tavily").termsStatus, "allowed", "the search API itself is allowed");
    assert.equal(m.getSourceDefinition("tavily").contentTermsStatus, undefined, "search API terms do not authorize fetched publisher pages");
    const jobId = await insertDueJob(m, runId, "tavily");
    const job = await claimSpecificJob(m, `vis_worker_${runId.slice(0, 8)}`, jobId);
    assert.equal(job.kind, "source");
    assert.equal(job.sourceKey, "tavily");

    const searchCandidate = {
      title,
      url,
      snippet: `PROVIDER_SNIPPET_${suffix}`,
      domain: new URL(url).hostname,
      sourceKey: "tavily",
      query: `PRIVATE_QUERY_${suffix}`,
      rank: 1,
      rawMetadata: { retrievalMethod: "web_search" },
    };
    const adapter = stubSearchAdapter(m, [searchCandidate]);
    const pageAdapter = stubPageAdapter(m, new Map([
      [url, { title, text, html: declaringPageHtml({ url, publisher: PUBLISHER, publishedAt: DECLARED_PUBLISHED_AT, title, text }) }],
    ]));

    await m.executeSourceJob(job, undefined, { adapter, pageAdapter });

    const [storedJob] = await m.db.select().from(m.researchJobsTable).where(eq(m.researchJobsTable.id, jobId));
    assert.equal(storedJob.status, "completed");
    const [candidateRow] = await m.db.select().from(m.researchCandidatesTable)
      .where(and(eq(m.researchCandidatesTable.runId, runId), eq(m.researchCandidatesTable.canonicalUrl, url)));
    assert.equal(candidateRow.status, "persisted");

    const [source] = await m.db.select().from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.url, [url]));
    assert.ok(source, "the worker persisted the source");
    assert.equal(source.visibility, "run_private", "search-provider terms cannot publish a fetched publisher page");
    assert.equal(source.authority, "official_primary");
    assert.equal(source.reusePolicy, "quote_only", "the safe default is kept when no site policy exists");
    opportunityIds.push(source.opportunityId);

    const [document] = await m.db.select().from(m.sourceDocumentsTable)
      .where(inArray(m.sourceDocumentsTable.canonicalUrl, [url]));
    assert.equal(document.publishedAt.toISOString(), DECLARED_PUBLISHED_AT.toISOString(), "the page's own date is stored");

    const events = await visibilityEvents(m, source.id);
    assert.equal(events.length, 0, "a private page writes no publication grant");

    const [runEvent] = await m.db.select().from(m.agentEventsTable)
      .where(and(eq(m.agentEventsTable.runId, runId), eq(m.agentEventsTable.kind, "candidate_persisted")));
    assert.ok(runEvent, "the run audit records the decision");
    assert.equal(runEvent.metadata.visibility, "run_private");
    assert.equal(runEvent.metadata.termsStatus, null);
    assert.equal(runEvent.metadata.publicationRule, "terms_not_allowed");
    assert.equal(runEvent.metadata.publicationPolicy, m.PUBLICATION_POLICY_VERSION);
    assert.equal(runEvent.metadata.publicationGranted, false);
    assert.equal(runEvent.metadata.authority, "official_primary");

    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false, "the fetched page stays out of the shared catalog");

    const heldJobId = await insertDueJob(m, heldRunId, "tavily");
    const heldJob = await claimSpecificJob(m, `vis_worker_${heldRunId.slice(0, 8)}`, heldJobId);
    await m.executeSourceJob(heldJob, undefined, {
      adapter: stubSearchAdapter(m, [{
        ...searchCandidate, title: heldTitle, url: heldUrl, domain: new URL(heldUrl).hostname,
      }]),
      pageAdapter: stubPageAdapter(m, new Map([
        [heldUrl, { title: heldTitle, text: heldText, html: silentPageHtml({ title: heldTitle, text: heldText }) }],
      ])),
    });
    const [heldSource] = await m.db.select().from(m.opportunitySourcesTable)
      .where(inArray(m.opportunitySourcesTable.url, [heldUrl]));
    assert.ok(heldSource, "the held page was still persisted");
    assert.equal(heldSource.visibility, "run_private", "with nothing published about it");
    assert.equal(heldSource.authority, "unknown");
    opportunityIds.push(heldSource.opportunityId);
    const [heldRunEvent] = await m.db.select().from(m.agentEventsTable)
      .where(and(eq(m.agentEventsTable.runId, heldRunId), eq(m.agentEventsTable.kind, "candidate_persisted")));
    assert.equal(heldRunEvent.metadata.visibility, "run_private");
    assert.equal(heldRunEvent.metadata.termsStatus, null, "the fetched page has no reviewed content terms");
    assert.equal(heldRunEvent.metadata.publicationRule, "terms_not_allowed");
    assert.equal(heldRunEvent.metadata.publicationGranted, false);
    assert.equal(await m.isOpportunityVisible(strangerId, heldSource.opportunityId), false);

    const jasaRunId = await makeRun(m, userId, "jasa catalog");
    const jasaJobId = await insertDueJob(m, jasaRunId, "jasa");
    assert.equal(m.getSourceDefinition("jasa").termsStatus, "allowed");
    assert.equal(m.isIngestionAllowed(m.getSourceDefinition("jasa")), false,
      "authorized catalog terms still require explicit operator ingestion approval");
    await assert.rejects(
      () => m.executeSourceJob({
        id: jasaJobId, runId: jasaRunId, kind: "source", sourceKey: "jasa",
        status: "processing", attempts: 1, maxAttempts: 3, workerId: `vis_worker_${jasaRunId.slice(0, 8)}`,
      }),
      (error) => {
        assert.ok(error instanceof m.SourceAdapterError);
        assert.equal(error.code, "validation");
        return true;
      },
      "JASA is refused before any network or write",
    );
    const jasaCandidates = await m.db.select({ id: m.researchCandidatesTable.id }).from(m.researchCandidatesTable)
      .where(eq(m.researchCandidatesTable.runId, jasaRunId));
    assert.equal(jasaCandidates.length, 0, "and nothing was ingested");
    await cleanup(m, { runIds: [jasaRunId], userIds: [] });
  } finally {
    restoreApproval();
    await cleanup(m, {
      opportunityIds,
      runIds: [runId, heldRunId],
      userIds: [userId, heldUserId, strangerId],
      documentUrls: [url, heldUrl],
    });
  }
});
