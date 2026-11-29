import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { and, eq, inArray } from "drizzle-orm";

register("./test/ts-extension-hooks.mjs", import.meta.url);

import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import { declaringPageHtml } from "./test/publication-fixture.mjs";
import {
  DECLARED_PUBLISHED_AT,
  NOW,
  cleanup,
  makeRun,
  programText,
  seedUser,
  setApprovedPublisherDomains,
} from "./test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

/** The record the operator approved on 2026-11-04, in the shipped configuration format. */
const AAMC_HOST = "students-residents.aamc.org";
const AAMC_ORGANIZER = "Association of American Medical Colleges";
const AAMC_APPROVAL = `${AAMC_HOST}=${AAMC_ORGANIZER}`;
/** A university named in the AAMC catalogue; approval for it was never granted. */
const EINSTEIN_HOST = "www.einstein.yu.edu";
const EINSTEIN_ORGANIZER = "Albert Einstein College of Medicine";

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
    import("./sources/page-metadata.ts"),
    import("./sources/official-page.ts"),
    import("./sources/registry.ts"),
    import("./sources/types.ts"),
    import("./research-source.ts"),
    import("./provenance/publication.ts"),
    import("./provenance/publisher-trust.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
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
    rawMetadata: { retrievalMethod: "approved_page" },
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

/**
 * The page reader the worker actually uses, with only the network edge replaced.
 * Markup goes through the real metadata extractor, so a fixture cannot smuggle a
 * signal the page would not declare, and `links` is what the real reader would
 * have pulled out of that markup — the directory branch depends on it.
 */
function stubPageAdapter(m, pages, fetched) {
  return new m.OfficialPageAdapter({
    fetchPage: async (url) => {
      const page = pages.get(url);
      assert.ok(page, `the stubbed reader was asked for an unknown URL: ${url}`);
      fetched.push(url);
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
        links: page.links ?? [],
        publication,
        httpStatus: 200,
        contentType: "text/html",
      };
    },
  });
}

async function insertDueJob(m, runId, sourceKey) {
  const jobId = randomUUID();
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
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const job = await m.claimNextJob(workerId);
    assert.ok(job, "the claimed source job disappeared from the queue");
    if (job.id === jobId) return job;
    await m.releaseJobLease(job.id, job.workerId, "Claimed by the AAMC fixture for another run.");
  }
  throw new Error("Could not claim the fixture's own source job.");
}

/** Runs one real source job exactly as the worker loop does. */
async function runSourceJob(m, runId, candidates, pages, fetched, pageAdapterOverride) {
  const jobId = await insertDueJob(m, runId, "official_web");
  const job = await claimSpecificJob(m, `aamc_worker_${runId.slice(0, 8)}`, jobId);
  await m.executeSourceJob(job, undefined, {
    adapter: stubSearchAdapter(m, candidates),
    pageAdapter: pageAdapterOverride ?? stubPageAdapter(m, pages, fetched),
  });
  return jobId;
}

/**
 * The production page reader, with only the socket replaced: the markup goes
 * through the real fetch pipeline, so what the reader makes of a document it was
 * handed is the reader's own decision, not the fixture's.
 */
function realReader(m, htmlByHost, fetched) {
  return new m.OfficialPageAdapter({
    fetchPage: (url) => m.fetchReadablePage(url, {
      resolveAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async (target) => {
        fetched.push(target.toString());
        const html = htmlByHost.get(target.hostname);
        assert.ok(html, `the stubbed transport was asked for an unknown host: ${target.hostname}`);
        return {
          statusCode: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from(html),
        };
      },
    }),
  });
}

async function candidateRow(m, runId, url) {
  const [row] = await m.db.select().from(m.researchCandidatesTable)
    .where(and(eq(m.researchCandidatesTable.runId, runId), eq(m.researchCandidatesTable.canonicalUrl, url)));
  return row;
}

async function sourceFor(m, url) {
  const [row] = await m.db.select().from(m.opportunitySourcesTable)
    .where(inArray(m.opportunitySourcesTable.url, [url]));
  return row;
}

async function documentFor(m, url) {
  const [row] = await m.db.select().from(m.sourceDocumentsTable)
    .where(inArray(m.sourceDocumentsTable.canonicalUrl, [url]));
  return row;
}

/** The audited publication decision the production path wrote for one source. */
async function visibilityEvent(m, sourceId) {
  const [row] = await m.db.select().from(m.sourceEventsTable)
    .where(and(
      eq(m.sourceEventsTable.sourceId, sourceId),
      eq(m.sourceEventsTable.eventType, "visibility_changed"),
    ));
  return row;
}

/**
 * A source that was never published changes no visibility, so it writes no
 * `visibility_changed` row. Its held state is audited in the run event, and the
 * rule that decided it is recomputed here from the host and the publisher name
 * that same run stored — the two inputs the policy was given.
 */
async function heldDecision(m, runId, url) {
  const events = await persistedRunEvents(m, runId);
  const runEvent = events.find((row) => row.metadata?.url === url);
  assert.ok(runEvent, "the run audit records the decision");
  const trust = m.resolvePublisherTrust({
    host: runEvent.metadata.domain,
    declaredPublisher: (await documentFor(m, url)).publisherName,
  });
  return { runEvent, trust };
}

async function persistedRunEvents(m, runId) {
  return m.db.select().from(m.agentEventsTable)
    .where(and(eq(m.agentEventsTable.runId, runId), eq(m.agentEventsTable.kind, "candidate_persisted")));
}

function officialPage(m, input) {
  return {
    title: input.title,
    text: input.text ?? programText(input.title, input.suffix),
    html: input.html ?? declaringPageHtml({
      url: input.url,
      publisher: input.publisher,
      publishedAt: input.publishedAt ?? DECLARED_PUBLISHED_AT,
      title: input.title,
      text: input.text ?? programText(input.title, input.suffix),
    }),
    links: input.links ?? [],
  };
}

test("A1. the approved AAMC host publishes through the worker as the organizer's own page", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcown", suffix);
  const strangerId = await seedUser(m, "aamcstranger", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${AAMC_HOST}/${suffix}/summer-undergraduate-research`;
  const title = `AAMC Summer Undergraduate Research Programme ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(AAMC_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, officialPage(m, { title, url, publisher: AAMC_ORGANIZER, suffix })],
    ]), fetched);

    const candidate = await candidateRow(m, runId, url);
    assert.equal(candidate.status, "persisted");
    const source = await sourceFor(m, url);
    assert.ok(source, "the worker persisted the source");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "public", "an approved host, its own organizer, a date and a current cycle");
    assert.equal(source.authority, "official_primary");
    assert.equal(source.authorityReason, "organizer_primary_page");
    assert.equal(source.reusePolicy, "quote_only", "approval to publish a source is not a licence to copy it");

    const document = await documentFor(m, url);
    assert.equal(document.publishedAt.toISOString(), DECLARED_PUBLISHED_AT.toISOString());
    assert.equal(document.cycleState, "current");

    const event = await visibilityEvent(m, source.id);
    assert.equal(event.details.ruleId, "official_source_published");
    assert.equal(event.details.publisherTrust, "approved_publisher_domain", "the operator record decided, not the page");
    assert.equal(event.details.termsStatus, "allowed");

    const [runEvent] = await persistedRunEvents(m, runId);
    assert.equal(runEvent.metadata.publicationRule, "official_source_published");
    assert.equal(runEvent.metadata.publicationGranted, true);
    assert.equal(runEvent.metadata.authority, "official_primary");

    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), true,
      "and the shared catalog can now read it");

    const claims = await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.documentId, document.id));
    for (const claim of claims) {
      assert.equal(claim.extractionMethod, "deterministic_rule");
      assert.equal(claim.extractionModel, null,
        "an approved publisher makes the card visible; it adds no fact the page does not state");
    }
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("A2. the approved host carrying a different organizer is refused by the organizer binding", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcmismatch", suffix);
  const strangerId = await seedUser(m, "aamcmismatchother", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${AAMC_HOST}/${suffix}/einstein-summer-research`;
  const title = `Einstein Summer Research Programme ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(AAMC_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      // The page binds its identity to the host it is served from, and names the
      // university as its publisher — exactly what a copy of a partner programme
      // hosted on the approved site looks like.
      [url, officialPage(m, { title, url, publisher: EINSTEIN_ORGANIZER, suffix })],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the page is still stored for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    assert.equal(source.authority, "unknown", "no ownership, so no official tier");

    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(runEvent.metadata.publicationGranted, false);
    assert.equal(runEvent.metadata.termsStatus, "allowed", "the registry allowed it; the operator record did not");
    assert.equal(trust.ruleId, "approved_publisher_organizer_mismatch",
      "the approval is for one organizer, so it cannot vouch for another one's programme");
    assert.equal(trust.state, "ambiguous");

    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("A3. an AAMC catalogue page stays a discovery surface, never an opportunity", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcdirectory", suffix);
  const strangerId = await seedUser(m, "aamcdirectoryother", suffix);
  const runId = await makeRun(m, userId, "biomedical summer research");
  const catalogUrl = `https://${AAMC_HOST}/${suffix}/phd-biomedical-science/summer-undergraduate-research-programs`;
  const catalogTitle = "Summer Undergraduate Research Programs";
  const listed = [
    { host: EINSTEIN_HOST, organizer: EINSTEIN_ORGANIZER, url: `https://${EINSTEIN_HOST}/${suffix}/summer-research` },
    { host: "www.bcm.edu", organizer: "Baylor College of Medicine", url: `https://www.bcm.edu/${suffix}/summer-research` },
    { host: "www.brown.edu", organizer: "Brown University", url: `https://www.brown.edu/${suffix}/summer-research` },
    // Beyond the three-link budget, so the worker must never ask for it.
    { host: "crissp.research.chop.edu", organizer: "Children's Hospital of Philadelphia", url: `https://crissp.research.chop.edu/${suffix}/summer-research` },
  ];
  const links = listed.map((entry) => ({
    title: `${entry.organizer} Summer Research Programme ${suffix}`,
    url: entry.url,
    domain: entry.host,
  }));
  const pages = new Map([
    [catalogUrl, officialPage(m, {
      title: catalogTitle,
      url: catalogUrl,
      publisher: AAMC_ORGANIZER,
      suffix,
      links,
      text: `${catalogTitle}. A curated listing of summer research programs run by member institutions, `
        + "with the application deadline and eligibility stated on each program's own site. "
        + links.map((link) => link.title).join(" "),
    })],
    ...listed.slice(0, 3).map((entry, index) => [entry.url, officialPage(m, {
      title: links[index].title, url: entry.url, publisher: entry.organizer, suffix,
    })]),
  ]);
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(AAMC_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(catalogTitle, catalogUrl, suffix)], pages, fetched);

    const catalogCandidate = await candidateRow(m, runId, catalogUrl);
    assert.equal(catalogCandidate.status, "directory", "the listing is recorded as a surface, not a programme");
    assert.equal(catalogCandidate.opportunityId, null, "and it never becomes an opportunity");
    assert.equal(catalogCandidate.extractionStatus, "directory_page");
    assert.equal(await sourceFor(m, catalogUrl), undefined, "no source row for a catalogue page");
    const catalogDocument = await documentFor(m, catalogUrl);
    assert.equal(catalogDocument.pageKind, "directory");
    assert.equal((await m.db.select().from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.documentId, catalogDocument.id))).length, 0,
      "a page that lists other people's programmes states no facts about them");

    const [queueEvent] = await m.db.select().from(m.agentEventsTable)
      .where(and(eq(m.agentEventsTable.runId, runId), eq(m.agentEventsTable.kind, "candidate_discovered")))
      .then((rows) => rows.filter((row) => row.metadata?.discoveredLinkCount != null));
    assert.equal(queueEvent.metadata.discoveredLinkCount, 3, "the expansion budget, whatever the page links to");
    assert.equal(queueEvent.metadata.directoryUrl, catalogUrl);
    const discoveries = await m.db.select().from(m.candidateDiscoveriesTable)
      .where(eq(m.candidateDiscoveriesTable.runId, runId));
    assert.equal(discoveries.length, 4, "the catalogue itself plus the three links the worker was allowed to follow");
    assert.equal(discoveries.filter((row) => row.rawMetadata?.discoveredFromDirectory === true).length, 3);
    assert.equal(fetched.includes(listed[3].url), false, "the fourth link was never requested");

    for (const entry of listed.slice(0, 3)) {
      const [row] = await m.db.select().from(m.researchCandidatesTable)
        .where(and(eq(m.researchCandidatesTable.runId, runId), eq(m.researchCandidatesTable.canonicalUrl, entry.url)));
      assert.ok(row, `${entry.host} was followed`);
      assert.equal(row.rawMetadata.discoveredFromDirectory, true);
      const source = await sourceFor(m, entry.url);
      assert.ok(source, `${entry.host} was persisted`);
      opportunityIds.push(source.opportunityId);
      assert.equal(source.visibility, "run_private",
        "a programme AAMC lists is not published because AAMC lists it");
      assert.notEqual(source.authority, "official_primary", "and it is never declared official from the catalogue");
      assert.equal(source.authority, "unknown");
      const { runEvent, trust } = await heldDecision(m, runId, entry.url);
      assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
      assert.equal(row.rawMetadata.directoryUrl, catalogUrl,
        "it was found through the AAMC catalogue, which is discovery evidence only");
      assert.equal(trust.ruleId, "no_approved_publisher_record",
        "each new organizer's host needs its own record; nothing was inherited from AAMC");
      assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
      const document = await documentFor(m, entry.url);
      assert.equal(document.publisherName, entry.organizer,
        "the page's own organizer is what was read, not AAMC");
    }

    const organizerNames = await m.db.select({ organizerName: m.opportunitiesTable.organizerName })
      .from(m.opportunitiesTable).where(inArray(m.opportunitiesTable.id, opportunityIds));
    for (const row of organizerNames) {
      assert.notEqual(row.organizerName, AAMC_ORGANIZER,
        "AAMC is never written as the organizer of a programme it only lists");
    }
  } finally {
    restoreApproval();
    await cleanup(m, {
      opportunityIds,
      runIds: [runId],
      userIds: [userId, strangerId],
      documentUrls: [catalogUrl, ...listed.slice(0, 3).map((entry) => entry.url)],
    });
  }
});

test("A4. the AAMC parent domain gains nothing from the subdomain approval", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcparent", suffix);
  const strangerId = await seedUser(m, "aamcparentother", suffix);
  const runId = await makeRun(m, userId, "medical research programme");
  const url = `https://www.aamc.org/${suffix}/research-training-opportunities`;
  const title = `AAMC Research and Training Opportunities ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(AAMC_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      // The same organization, its own host, its own metadata — and still refused,
      // because the approval names one exact hostname.
      [url, officialPage(m, { title, url, publisher: AAMC_ORGANIZER, suffix })],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the page is kept for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(trust.ruleId, "no_approved_publisher_record");
    assert.equal(await m.isOpportunityVisible(strangerId, source.opportunityId), false);
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId, strangerId], documentUrls: [url] });
  }
});

test("A5. a real AAMC page naming its own site, not its organization, stays private", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcsitename", suffix);
  const runId = await makeRun(m, userId, "summer undergraduate research");
  const url = `https://${AAMC_HOST}/${suffix}/summer-undergraduate-research-programs`;
  const title = "Summer Undergraduate Research Programs";
  const text = `${title}. Applications for the 2027 cohort close on 30 September 2027. `
    + "The programme supports biomedical research with partner institutions across several regions.".repeat(4);
  // The markup AAMC actually serves: the site name in `og:site_name` is the
  // section, not the organization, and the entity reference arrives undecoded.
  const html = [
    "<!doctype html><html><head>",
    `<title>${title}</title>`,
    '<meta property="og:site_name" content="Students &amp; Residents">',
    `<meta property="article:published_time" content="${DECLARED_PUBLISHED_AT.toISOString()}">`,
    `<link rel="canonical" href="${url}">`,
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Program",
      name: title,
      publisher: {
        "@type": "Organization",
        name: "Students &amp; Residents",
        url: `https://${AAMC_HOST}/`,
        "@id": `https://${AAMC_HOST}/#organization`,
      },
    })}</script>`,
    "</head><body>",
    `<p>${text}</p>`,
    '<footer>&copy; Association of American Medical Colleges. All rights reserved.</footer>',
    "</body></html>",
  ].join("");
  const fetched = [];
  const opportunityIds = [];
  const restoreApproval = setApprovedPublisherDomains(AAMC_APPROVAL);

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, { title, text, html }],
    ]), fetched);

    const document = await documentFor(m, url);
    assert.equal(document.publishedAt.toISOString(), DECLARED_PUBLISHED_AT.toISOString(),
      "the date it declares is read correctly, so the hold is not a missing signal");
    assert.equal(document.cycleState, "current");

    const source = await sourceFor(m, url);
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(trust.ruleId, "approved_publisher_organizer_mismatch",
      "the page binds the approved host to a section name, so the organizer-bound record cannot match it");
    assert.equal(source.authority, "unknown", "and it therefore claims no official role");
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("A6. with no operator record at all, the same AAMC page publishes nothing", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcnoenv", suffix);
  const runId = await makeRun(m, userId, "summer research programme");
  const url = `https://${AAMC_HOST}/${suffix}/summer-undergraduate-research`;
  const title = `Unapproved AAMC Summer Research Programme ${suffix}`;
  const fetched = [];
  const opportunityIds = [];
  // The activation lives in the deployment environment, so removing it must
  // remove the publication: nothing in the repository approves a host by itself.
  const restoreApproval = setApprovedPublisherDomains("");

  try {
    await runSourceJob(m, runId, [searchCandidate(title, url, suffix)], new Map([
      [url, officialPage(m, { title, url, publisher: AAMC_ORGANIZER, suffix })],
    ]), fetched);

    const source = await sourceFor(m, url);
    assert.ok(source, "the page is still kept for the run that fetched it");
    opportunityIds.push(source.opportunityId);
    assert.equal(source.visibility, "run_private");
    const { runEvent, trust } = await heldDecision(m, runId, url);
    assert.equal(runEvent.metadata.publicationRule, "publisher_not_trusted");
    assert.equal(trust.ruleId, "allowlist_not_configured");
  } finally {
    restoreApproval();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});

test("A7. a machine-check interstitial from the approved host becomes no record", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const userId = await seedUser(m, "aamcchallenge", suffix);
  const runId = await makeRun(m, userId, "research and training opportunities");
  const url = `https://${AAMC_HOST}/research-and-training-opportunities/research-and-training-opportunities`;
  const title = "Research and Training Opportunities";
  // What the host served during the §3 live check: HTTP 200 and a document whose
  // entire readable content is the browser challenge. Answering it is out of
  // scope, so the run has to stop at "this is not the page".
  const challengeHtml = [
    "<html><head><title>Client Challenge</title></head><body>",
    '<div class="page-content-wrapper"><p>A required part of this site couldn’t load.',
    "If that's unexpected, please double-check your browser settings to make sure",
    "JavaScript and cookies are enabled.</p></div>",
    "</body></html>",
  ].join(" ");
  const fetched = [];
  const restoreApproval = setApprovedPublisherDomains(AAMC_APPROVAL);

  try {
    const jobId = await runSourceJob(
      m,
      runId,
      [searchCandidate(title, url, suffix)],
      null,
      fetched,
      realReader(m, new Map([[AAMC_HOST, challengeHtml]]), fetched),
    );

    const candidate = await candidateRow(m, runId, url);
    assert.equal(candidate.status, "fetch_failed", "the reader refused the document, so nothing was extracted");
    assert.equal(candidate.opportunityId, null);
    assert.equal(candidate.documentId, null, "and the challenge is not stored as a source document");
    assert.equal(await sourceFor(m, url), undefined);
    assert.equal(await documentFor(m, url), undefined);
    assert.equal((await persistedRunEvents(m, runId)).length, 0,
      "the run reports no saved record for a page it was never given");

    const [job] = await m.db.select({ lastError: m.researchJobsTable.lastError })
      .from(m.researchJobsTable).where(eq(m.researchJobsTable.id, jobId));
    assert.match(job.lastError, /machine-check/, "the audit says why the page was refused");
    assert.equal(fetched.length, 1, "a terminal refusal is never retried against the host");
  } finally {
    restoreApproval();
    await cleanup(m, { runIds: [runId], userIds: [userId], documentUrls: [url] });
  }
});
