import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { eq } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../lib/test-db-guard.mjs";
import {
  assertNoSecrets,
  startApi,
  startProductionApp,
} from "../lib/test/http-api.mjs";
import {
  CWRU_ALIAS_LIST,
  CWRU_APPROVAL,
  CWRU_HOST,
  CWRU_ORGANIZER,
  LIVE_CANSUR_PUBLISHED_AT_DECLARED,
  LIVE_CANSUR_SITE_NAME,
  LIVE_CANSUR_TEXT,
  LIVE_CANSUR_TITLE,
  LIVE_SURP_PUBLISHED_AT_DECLARED,
  LIVE_SURP_SITE_NAME,
  LIVE_SURP_TEXT,
  LIVE_SURP_TITLE,
  caseProgramText,
  caseServedPageHtml,
} from "../lib/test/case-western-fixtures.mjs";
import {
  NOW,
  cleanup,
  cleanupRun,
  ingest,
  makeRun,
  seedUser,
  setApprovedPageOwnership,
  setApprovedPublisherAliases,
} from "../lib/test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

/**
 * P0.5 §5 — the same approved `case.edu` host, read back through the shipped
 * HTTP endpoints rather than through a function: the Express router, the zod
 * response contracts and the SQL visibility predicates all decide what a normal
 * authorized user sees. How these tests reach the router, and what they
 * substitute, is in `lib/test/http-api.mjs`.
 *
 * W1–W5, W7–W9 serve the fixture that constructs the conditions a live Case
 * Western page did not meet. W6 serves the live pages exactly as they were
 * fetched, and asserts that a reader sees none of them. W10 sweeps every read the
 * P0.5.2 brief asks a user-facing surface to answer for, over both at once.
 */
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
    import("../lib/provenance/read-model.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

/** A page an operator's approval answers for: the university's own program page. */
function caseProgramFixture(input) {
  const url = `https://${CWRU_HOST}/${input.suffix}/${input.label}`;
  const title = `Summer Undergraduate Research Program ${input.label} ${input.suffix}`;
  const text = caseProgramText(title, input.suffix);
  return {
    url,
    title,
    text,
    html: caseServedPageHtml({
      url,
      title,
      siteName: CWRU_ORGANIZER,
      publishedAt: "2026-10-20T09:00:00-04:00",
      hostBound: true,
      text,
    }),
  };
}

async function ingestCaseProgram(m, runId, page, suffix) {
  const { bundle } = await ingest(m, runId, {
    url: page.url,
    title: page.title,
    suffix,
    text: page.text,
    termsStatus: "allowed",
    approvedPublishers: CWRU_APPROVAL,
    html: page.html,
  });
  return bundle;
}

/** The live CanSUR page, served exactly as the fetch recorded it. */
function liveCanSURFixture(suffix) {
  const url = `https://${CWRU_HOST}/${suffix}/cancer/training-education/cansur`;
  return {
    url,
    html: caseServedPageHtml({
      url,
      title: LIVE_CANSUR_TITLE,
      siteName: LIVE_CANSUR_SITE_NAME,
      publishedAt: LIVE_CANSUR_PUBLISHED_AT_DECLARED,
      hostBound: true,
      text: `<p>${LIVE_CANSUR_TEXT}</p>`,
    }),
  };
}

async function ingestHeld(m, runId, fixture, suffix) {
  const { bundle } = await ingest(m, runId, {
    url: fixture.url,
    title: fixture.title,
    suffix,
    text: fixture.text,
    termsStatus: "allowed",
    approvedPublishers: CWRU_APPROVAL,
    html: fixture.html,
  });
  return bundle;
}

const PROFILE = {
  displayName: "Test User",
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
  // The request schema marks this one optional while the response schema marks
  // it required; `routes/profile-http.integration.test.mjs` covers how the
  // repaired route resolves that (it answers from the stored row). A real
  // reader sends it, so this is the profile matching is scored against.
  deadlinePreference: "flexible",
};

test("W1. an unrelated authorized reader finds the published Case Western card in the catalog", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpown", suffix);
  const readerId = await seedUser(m, "cwrhttpreader", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-published" });
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public",
      "the operator record plus the organizer the page binds is what opened the catalog");

    const list = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(page.title)}`, { userId: readerId });
    assert.equal(list.status, 200);
    const card = list.json.items.find((item) => item.id === bundle.opportunity.id);
    assert.ok(card, "a reader who took no part in the run receives the card");
    assert.equal(card.description, bundle.evidence.quote, "under quote_only the card serves the stored quote");
    assert.equal(card.eligibilityStatus, "unknown", "visible is not verified");
    assert.equal(card.deadline?.slice(0, 10), `${NOW.getUTCFullYear() + 1}-01-15`,
      "the closing date the page stated, from the page, not from a model");
    assert.equal(card.officialUrl, page.url, "the card links the official page it was read from");
    assertNoSecrets(list.text, suffix, "the reader's list body");

    const unauthenticated = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(page.title)}`);
    assert.equal(unauthenticated.status, 401, "the privacy guard stays on without a session");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [page.url] });
  }
});

test("W2. the detail response attributes the card to its official source and verifies nothing", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpdetail", suffix);
  const readerId = await seedUser(m, "cwrhttpdetailr", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-detail" });
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);

    const detail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: readerId });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.sources.map((source) => source.url), [page.url],
      "the reader is told which single page the card came from");
    assert.ok(detail.json.evidence.length > 0, "and which sentence of it the card rests on");
    assert.equal(detail.json.eligibilityStatus, "unknown");
    assert.equal(detail.json.eligibility.every((item) => item.status === "unknown"), true,
      "publication publishes the card; it never verifies a criterion");
    assert.deepEqual(detail.json.countries, [],
      "the page stated no citizenship rule, so nothing is displayed as one");
    assert.equal(detail.json.organizerName, CWRU_HOST,
      "LIMITATION, recorded in docs/P0_5_CWRU_DISCOVERY_REPORT.md: the card's organizer is the host it was fetched from, not the approved organization's name");
    assert.equal(/"(?:verified|approved|certified|officiallyVerified|isVerified)"\s*:/.test(detail.text), false,
      "the contract exposes no approval boolean");
    assertNoSecrets(detail.text, suffix, "the reader's detail body");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [page.url] });
  }
});

test("W3. prose the reuse policy keeps is neither readable nor searchable through the catalog", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpprose", suffix);
  const readerId = await seedUser(m, "cwrhttpproser", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-prose" });
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.reusePolicy, "quote_only",
      "permission to publish a card was not permission to copy the page");

    const quoted = bundle.evidence.quote.split(" ").slice(0, 6).join(" ");
    const byQuote = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(quoted)}`, { userId: readerId });
    assert.equal(byQuote.json.items.some((item) => item.id === bundle.opportunity.id), true,
      "the sentence the reader may see is matchable");

    const beyondQuote = await api.request(
      "GET",
      `/opportunities?limit=50&q=${encodeURIComponent(`PROSE_MARKER_${suffix} appears only well`)}`,
      { userId: readerId },
    );
    assert.equal(beyondQuote.json.items.some((item) => item.id === bundle.opportunity.id), false,
      "a sentence kept out of the card is not reachable by searching for it");

    const list = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(page.title)}`, { userId: readerId });
    assert.equal(list.text.includes(`PROSE_MARKER_${suffix}`), false);
    const detail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: readerId });
    assert.equal(detail.text.includes(`PROSE_MARKER_${suffix}`), false);
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [page.url] });
  }
});

test("W4. the catalog's status and type filters never present an unknown as confirmed", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpfilter", suffix);
  const readerId = await seedUser(m, "cwrhttpfilterr", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-filters" });
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);
    const inItems = (json) => json.items.some((item) => item.id === bundle.opportunity.id);

    const verified = await api.request("GET", "/opportunities?limit=50&status=verified", { userId: readerId });
    assert.equal(inItems(verified.json), false,
      "an eligibility filter for verified criteria cannot return a card whose criteria are unverified");

    const unverified = await api.request("GET", "/opportunities?limit=50&status=unverified", { userId: readerId });
    assert.equal(inItems(unverified.json), false,
      "`status=unverified` is the availability filter, and this organizer page did state its cycle, so the card belongs in neither the unverified nor the closed bucket");

    const open = await api.request("GET", "/opportunities?limit=50&status=open", { userId: readerId });
    assert.equal(inItems(open.json), true, "the availability the page stated is what the open filter returns");
    const [openCard] = open.json.items.filter((item) => item.id === bundle.opportunity.id);
    assert.equal(openCard.eligibilityStatus, "unknown",
      "and an available program is still shown with unverified criteria: the open filter does not upgrade eligibility");

    const wrongType = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(page.title)}&type=competition`, { userId: readerId });
    assert.equal(inItems(wrongType.json), false, "a type the card does not carry excludes it");

    const rightType = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(page.title)}&type=${encodeURIComponent(bundle.opportunity.type)}`,
      { userId: readerId });
    assert.equal(inItems(rightType.json), true, `the card's own type (${bundle.opportunity.type}) keeps it`);

    const dashboard = await api.request("GET", "/dashboard", { userId: readerId });
    assert.equal(dashboard.status, 200);
    const upcoming = dashboard.json.upcomingDeadlines.filter((item) => item.id === bundle.opportunity.id);
    assert.equal(upcoming.length, 1,
      "the deadline the page stated places the card in the reader's upcoming view, which is the only server-side deadline filter the catalog has");
    assert.equal(new Date(upcoming[0].deadline).getUTCFullYear(), NOW.getUTCFullYear() + 1,
      "and it is filtered as a future date, not as the retrieval date");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [page.url] });
  }
});

test("W5. a reader may save and unsave the published card, and may not save a held one", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpsave", suffix);
  const readerId = await seedUser(m, "cwrhttpsaver", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-save" });
  const held = { ...liveCanSURFixture(suffix), title: LIVE_CANSUR_TITLE, text: LIVE_CANSUR_TEXT };
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);
    const heldBundle = await ingestHeld(m, runId, held, suffix);
    opportunityIds.push(heldBundle.opportunity.id);
    assert.equal(heldBundle.source.visibility, "run_private");

    const save = await api.request("POST", `/opportunities/${bundle.opportunity.id}/save`, { userId: readerId });
    assert.equal(save.status, 200);
    assert.deepEqual(save.json, { saved: true });

    const savedList = await api.request("GET", "/saved", { userId: readerId });
    assert.equal(savedList.json.items.some((item) => item.id === bundle.opportunity.id), true);
    const savedOnly = await api.request("GET", "/opportunities?limit=50&savedOnly=true", { userId: readerId });
    assert.equal(savedOnly.json.items.some((item) => item.id === bundle.opportunity.id), true);

    const unsave = await api.request("DELETE", `/opportunities/${bundle.opportunity.id}/save`, { userId: readerId });
    assert.equal(unsave.status, 200);
    assert.deepEqual(unsave.json, { saved: false });
    const afterUnsave = await api.request("GET", "/opportunities?limit=50&savedOnly=true", { userId: readerId });
    assert.equal(afterUnsave.json.items.some((item) => item.id === bundle.opportunity.id), false);
    const [row] = await m.db.select({ id: m.savedOpportunitiesTable.id }).from(m.savedOpportunitiesTable)
      .where(eq(m.savedOpportunitiesTable.opportunityId, bundle.opportunity.id));
    assert.equal(row, undefined, "the round trip leaves no saved row behind");

    const heldSave = await api.request("POST", `/opportunities/${heldBundle.opportunity.id}/save`, { userId: readerId });
    assert.equal(heldSave.status, 404, "a source the policy held is indistinguishable from one that does not exist");
    const [heldRow] = await m.db.select({ id: m.savedOpportunitiesTable.id }).from(m.savedOpportunitiesTable)
      .where(eq(m.savedOpportunitiesTable.opportunityId, heldBundle.opportunity.id));
    assert.equal(heldRow, undefined, "and the refused write created nothing");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [page.url, held.url] });
  }
});

test("W6. the live Case Western pages reach no reader who did not fetch them", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttplive", suffix);
  const readerId = await seedUser(m, "cwrhttpliver", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const surpUrl = `https://${CWRU_HOST}/${suffix}/medicine/pharmacology/summer-undergraduate-research-program`;
  const portalUrl = `https://med-ed.${CWRU_HOST}/${suffix}/apply`;
  const cansur = { ...liveCanSURFixture(suffix), title: LIVE_CANSUR_TITLE, text: LIVE_CANSUR_TEXT };
  const surp = {
    url: surpUrl,
    title: LIVE_SURP_TITLE,
    text: LIVE_SURP_TEXT,
    html: caseServedPageHtml({
      url: surpUrl,
      title: LIVE_SURP_TITLE,
      siteName: LIVE_SURP_SITE_NAME,
      publishedAt: LIVE_SURP_PUBLISHED_AT_DECLARED,
      hostBound: true,
      text: "<p>Skip to main content</p>",
    }),
  };
  const portalTitle = `SURP Application Portal ${suffix}`;
  const portal = {
    url: portalUrl,
    title: portalTitle,
    text: caseProgramText(portalTitle, suffix),
    html: caseServedPageHtml({
      url: portalUrl,
      title: portalTitle,
      siteName: CWRU_ORGANIZER,
      publishedAt: "2026-10-20T09:00:00-04:00",
      hostBound: true,
      text: caseProgramText(portalTitle, suffix),
    }),
  };
  const opportunityIds = [];

  try {
    const bundles = {
      SURP: await ingestHeld(m, runId, surp, suffix),
      CanSUR: await ingestHeld(m, runId, cansur, suffix),
      portal: await ingestHeld(m, runId, portal, suffix),
    };
    for (const [label, bundle] of Object.entries(bundles)) {
      assert.equal(bundle.source.visibility, "run_private", `${label} stays in the run that fetched it`);
      opportunityIds.push(bundle.opportunity.id);
    }

    const list = await api.request("GET", "/opportunities?limit=50", { userId: readerId });
    assert.equal(list.status, 200);
    for (const [label, bundle] of Object.entries(bundles)) {
      assert.equal(list.json.items.some((item) => item.id === bundle.opportunity.id), false,
        `${label} is not in a reader's catalog`);
    }

    const surpDetail = await api.request("GET", `/opportunities/${bundles.SURP.opportunity.id}`, { userId: readerId });
    assert.equal(surpDetail.status, 404);
    const cansurDetail = await api.request("GET", `/opportunities/${bundles.CanSUR.opportunity.id}`, { userId: readerId });
    assert.equal(cansurDetail.status, 404, "the center's own page is not the approved organizer's publication");
    const portalDetail = await api.request("GET", `/opportunities/${bundles.portal.opportunity.id}`, { userId: readerId });
    assert.equal(portalDetail.status, 404, "and an unapproved subdomain gains nothing from the parent approval");

    const byProse = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent("supports 32 undergraduates")}`, { userId: readerId });
    assert.equal(byProse.json.items.some((item) => item.id === bundles.CanSUR.opportunity.id), false,
      "held prose is not even matchable by a search");

    const owner = await api.request("GET", `/opportunities/${bundles.CanSUR.opportunity.id}`, { userId: ownerId });
    assert.equal(owner.status, 200, "the run owner still reads their own discovery");
    assert.equal(owner.json.description.includes("Case Comprehensive Cancer Center"), true,
      "the owner reads the page they fetched, not a hidden third party's text");
    assertNoSecrets(`${list.text}${surpDetail.text}${cansurDetail.text}${portalDetail.text}${byProse.text}`,
      suffix, "the reader's bodies");
  } finally {
    await api.close();
    await cleanup(m, {
      opportunityIds, runIds: [runId], userIds: [ownerId, readerId],
      documentUrls: [surp.url, cansur.url, portal.url],
    });
  }
});

test("W7. matching the published card against a full profile still reports unknown criteria as unknown", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpmatch", suffix);
  const readerId = await seedUser(m, "cwrhttpmatchr", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-match" });
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);

    const { deadlinePreference: _omit, ...incomplete } = PROFILE;
    const omitted = await api.request("PUT", "/profile", { userId: readerId, body: incomplete });
    assert.equal(omitted.status, 200,
      "P0.5.1 repair: a body that leaves out the one field the request schema calls optional is a legal write, "
      + "and the route now answers from the stored row instead of throwing while validating the response");
    assert.equal(omitted.json.deadlinePreference, null,
      "what comes back is the column the database holds, which is what the response contract declares");

    const profile = await api.request("PUT", "/profile", { userId: readerId, body: PROFILE });
    assert.equal(profile.status, 200, "and the same reader with a complete profile is an ordinary authorized user");

    const match = await api.request("GET", `/opportunities/${bundle.opportunity.id}/match`, { userId: readerId });
    assert.equal(match.status, 200);
    assert.equal(match.json.scoreStatus, "insufficient_information",
      "a card whose criteria the page never states is reported as unscorable, not as a weak match");
    assert.equal(match.json.score, null, "and no score is invented to fill the gap");
    assert.deepEqual(match.json.matchedFactors, [],
      "the page stated no age range, country or field, so nothing can be scored as matched");
    assert.deepEqual(match.json.mismatchedFactors, ["Goal type"],
      "the classified research program does not match the reader's recorded fellowship preference");
    assert.deepEqual(match.json.unknownFactors, [
      "Age", "Country", "Field", "Language", "Education", "Enrollment", "Grade level",
      "Academic requirements", "Previous experience",
    ], "every criterion the official page is silent about stays an unknown, never an assumption");
    assert.deepEqual(match.json.blockers, [], "and an absent criterion is never reported as a blocker either");

    const detail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: readerId });
    assert.equal(detail.json.eligibility.every((item) => item.status === "unknown"), true,
      "the card itself keeps the same answer the match gives");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId, readerId], documentUrls: [page.url] });
  }
});

test("W8. the shipped app answers health and refuses unauthenticated reads of the Case card", { skip }, async () => {
  const m = await loadModules();
  const api = await startProductionApp();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrhttpprod", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-prod" });
  const opportunityIds = [];

  try {
    const bundle = await ingestCaseProgram(m, runId, page, suffix);
    opportunityIds.push(bundle.opportunity.id);

    const health = await api.request("GET", "/healthz");
    assert.ok([200, 503].includes(health.status), "health is reachable without a session");
    assert.ok(["ok", "degraded"].includes(health.json?.status), `got ${JSON.stringify(health.json)}`);

    const list = await api.request("GET", "/opportunities?limit=50", { userId: ownerId });
    assert.equal(list.status, 401);
    assert.deepEqual(list.json, { error: "Authentication required" });
    const detail = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: ownerId });
    assert.equal(detail.status, 401, "a published card is still behind a session");
    assertNoSecrets(`${list.text}${detail.text}`, suffix, "the unauthenticated bodies");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [ownerId], documentUrls: [page.url] });
  }
});

test("W9. re-reading the same approved page leaves one card in the catalog, not two", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const firstOwnerId = await seedUser(m, "cwrhttpdupa", suffix);
  const secondOwnerId = await seedUser(m, "cwrhttpdupb", suffix);
  const readerId = await seedUser(m, "cwrhttpdupr", suffix);
  const firstRunId = await makeRun(m, firstOwnerId, "summer research programme");
  const secondRunId = await makeRun(m, secondOwnerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-duplicate" });
  const opportunityIds = [];

  try {
    const first = await ingestCaseProgram(m, firstRunId, page, suffix);
    const second = await ingest(m, secondRunId, {
      url: page.url,
      title: page.title,
      suffix,
      text: page.text,
      termsStatus: "allowed",
      approvedPublishers: CWRU_APPROVAL,
      // The same page one day later: the URL and the title are unchanged.
      retrievedAt: new Date(NOW.getTime() + 86_400_000),
      html: page.html,
    });
    assert.equal(second.bundle.opportunity.id, first.opportunity.id,
      "the second read is the same opportunity, not a new one");
    opportunityIds.push(first.opportunity.id);

    const counts = await Promise.all([
      m.db.select({ id: m.opportunitySourcesTable.id }).from(m.opportunitySourcesTable)
        .where(eq(m.opportunitySourcesTable.url, page.url)),
      m.db.select({ id: m.sourceDocumentsTable.id }).from(m.sourceDocumentsTable)
        .where(eq(m.sourceDocumentsTable.canonicalUrl, page.url)),
      m.db.select({ id: m.opportunitiesTable.id }).from(m.opportunitiesTable)
        .where(eq(m.opportunitiesTable.officialUrl, page.url)),
    ]);
    assert.deepEqual(counts.map((rows) => rows.length), [1, 1, 1],
      "one source row, one captured page and one card for a URL read twice by two different runs");

    const list = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(page.title)}`, { userId: readerId });
    const cards = list.json.items.filter((item) => item.id === first.opportunity.id);
    assert.equal(cards.length, 1, "a reader sees the card once");
    assert.equal(list.json.items.length, 1, `not ${list.json.items.length} copies of it`);
  } finally {
    await api.close();
    await cleanup(m, {
      opportunityIds, runIds: [firstRunId, secondRunId],
      userIds: [firstOwnerId, secondOwnerId, readerId],
      documentUrls: [page.url],
    });
  }
});

/**
 * The two Case Western pages exactly as the live reader captured them, replayed
 * through the HTTP surface under run-isolated canonical URLs. The captured bytes
 * stay unchanged apart from their own URLs, so a persistent live record cannot
 * be deduplicated, mutated, or deleted by this sweep.
 */
const CAPTURED_PAGES = [
  {
    key: "SURP",
    file: "../lib/test/fixtures/case-edu-surp.html",
    url: "https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program",
  },
  {
    key: "CanSUR",
    file: "../lib/test/fixtures/case-edu-cansur.html",
    url: "https://case.edu/cancer/training-education/cansur",
  },
];

function capturedPage(m, entry, suffix) {
  const url = `https://${CWRU_HOST}/${suffix}${new URL(entry.url).pathname}`;
  const sourceHtml = readFileSync(new URL(entry.file, import.meta.url), "utf8");
  const html = sourceHtml.replaceAll(entry.url, url);
  const read = m.extractReadablePage(html, entry.key, url);
  return { ...entry, url, html, title: read.title, text: read.textContent, links: read.links };
}

test("W10. every user-facing read answers for the admissible card and for nothing the real pages stored", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "cwrsweepown", suffix);
  const readerId = await seedUser(m, "cwrsweepreader", suffix);
  const runId = await makeRun(m, ownerId, "summer research programme");
  const live = CAPTURED_PAGES.map((entry) => capturedPage(m, entry, suffix));
  const admissible = caseProgramFixture({ suffix, label: "http-sweep" });
  const restoreAliases = setApprovedPublisherAliases(CWRU_ALIAS_LIST);
  const restoreOwnership = setApprovedPageOwnership(null);

  try {
    const liveBundles = new Map();
    for (const page of live) {
      const bundle = await ingestHeld(m, runId, page, suffix);
      liveBundles.set(page.key, bundle);
    }
    const card = await ingestCaseProgram(m, runId, admissible, suffix);

    const surp = liveBundles.get("SURP");
    const cansur = liveBundles.get("CanSUR");
    assert.equal(surp.source.visibility, "public",
      "P0.5.2 §1+§9: the operator's Pharmacology alias answers publisher trust and the captured page's "
      + "host-bound identity supplies official authority without exact-page confirmation");
    assert.equal(surp.source.authority, "official_primary");
    assert.equal(surp.source.authorityReason, "organizer_primary_page");
    assert.equal(cansur.source.visibility, "run_private",
      "§8: the cancer center's page is not in the alias and stays in the run that fetched it");
    assert.equal(card.source.visibility, "public",
      "the card this phase can publish is the one whose page binds the approved organizer to the host");

    const storedClaims = async (bundle) => m.db
      .select({
        factKey: m.factClaimsTable.factKey,
        normalizedValue: m.factClaimsTable.normalizedValue,
        quote: m.factClaimsTable.quote,
      })
      .from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.documentId, bundle.document.id));

    for (const [key, bundle] of liveBundles) {
      const claims = await storedClaims(bundle);
      const deadlineClaims = claims.filter((claim) => claim.factKey === "deadline");
      assert.equal(deadlineClaims.length, 1,
        `§2: the closing date the ${key} page states is stored as one claim, with its verbatim quote`);
      assert.equal(deadlineClaims[0].normalizedValue, "2027-01-15",
        `and ${key}'s claim normalizes to the date the page names, not to the day it was fetched`);
      assert.ok(deadlineClaims[0].quote.length > 10, `${key}: the quote is the sentence, not the date`);
      assert.equal(claims.some((claim) => claim.factKey.startsWith("eligibility")), true,
        `§3: ${key}'s stated criteria are stored too`);
      assert.equal(claims.some((claim) => claim.factKey.startsWith("requirements.")), true,
        `§3: and so is ${key}'s requirement list`);
      assert.equal(claims.filter((claim) => claim.factKey.startsWith("cost.")).length, 0,
        `§6: neither page's stipend sentence became a cost claim`);
    }

    const [surpRow] = await m.db.select({
      deadline: m.opportunitiesTable.deadline,
      costAmount: m.opportunitiesTable.costAmount,
      isFree: m.opportunitiesTable.isFree,
    }).from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, surp.opportunity.id));
    assert.equal(surpRow.deadline.toISOString(), "2027-01-15T18:59:59.999Z",
      "the public SURP card carries the deadline its official source states");
    assert.equal(surpRow.costAmount, null);
    assert.equal(surpRow.isFree, null, "and nothing is claimed about the cost either way");

    const [cansurRow] = await m.db.select({
      deadline: m.opportunitiesTable.deadline,
      costAmount: m.opportunitiesTable.costAmount,
      isFree: m.opportunitiesTable.isFree,
    }).from(m.opportunitiesTable).where(eq(m.opportunitiesTable.id, cansur.opportunity.id));
    assert.equal(cansurRow.deadline, null,
      "while CanSUR is private its projected card carries none of what the document holds, not even the date");
    assert.equal(cansurRow.costAmount, null);
    assert.equal(cansurRow.isFree, null, "and nothing is claimed about the cost either way");

    const privateReads = [];
    for (const [key, bundle] of [["CanSUR", cansur]]) {
      const id = bundle.opportunity.id;
      const list = await api.request("GET", "/opportunities?limit=50", { userId: readerId });
      assert.equal(list.json.items.some((item) => item.id === id), false, `${key} is not in a reader's catalog`);
      const byTitle = await api.request(
        "GET", `/opportunities?limit=50&q=${encodeURIComponent(bundle.opportunity.title)}`, { userId: readerId },
      );
      assert.equal(byTitle.json.items.some((item) => item.id === id), false,
        `${key} is not findable by searching for the title its own page carries`);
      const detail = await api.request("GET", `/opportunities/${id}`, { userId: readerId });
      assert.equal(detail.status, 404, `${key} detail — and with it its sources and evidence — is unreachable`);
      const match = await api.request("GET", `/opportunities/${id}/match`, { userId: readerId });
      assert.equal(match.status, 404, `${key} cannot be scored against a profile either`);
      const save = await api.request("POST", `/opportunities/${id}/save`, { userId: readerId });
      assert.equal(save.status, 404, `${key} cannot be saved`);
      const [savedRow] = await m.db.select({ id: m.savedOpportunitiesTable.id }).from(m.savedOpportunitiesTable)
        .where(eq(m.savedOpportunitiesTable.opportunityId, id));
      assert.equal(savedRow, undefined, `and the refused save left no row for ${key}`);
      privateReads.push(list.text, byTitle.text, detail.text, match.text, save.text);
    }

    const privateProse = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent("U.S. citizens, or Permanent residents")}`, { userId: readerId });
    assert.equal(privateProse.json.items.some((item) => item.id === cansur.opportunity.id), false,
      "the citizenship rule CanSUR states is not searchable prose in a reader's catalog");

    const dashboard = await api.request("GET", "/dashboard", { userId: readerId });
    assert.equal(dashboard.json.upcomingDeadlines.some((item) => item.id === cansur.opportunity.id), false,
      "the private CanSUR deadline never appears in the reader's upcoming view");
    for (const [key, bundle] of [["CanSUR", cansur]]) {
      const own = await api.request("GET", `/opportunities/${bundle.opportunity.id}`, { userId: ownerId });
      assert.equal(own.status, 200, `${key} stays readable by the run that fetched it`);
      assert.equal(own.json.deadline, null, "for its owner too, a private source projects no facts onto the card");
    }

    const ids = (json) => json.items.map((item) => item.id);
    const baseline = await api.request(
      "GET", `/opportunities?limit=50&q=${encodeURIComponent(admissible.title)}`, { userId: readerId },
    );
    const [item] = baseline.json.items.filter((entry) => entry.id === card.opportunity.id);
    assert.ok(item, "the admissible card is in the catalog under a search for its own title");
    assert.equal(item.deadline?.slice(0, 10), `${NOW.getUTCFullYear() + 1}-01-15`,
      "§2 through HTTP: the stated closing date reaches a reader once the page is admissible");
    assert.equal(item.eligibilityStatus, "unknown", "§3: being published is not being verified");

    const detail = await api.request("GET", `/opportunities/${card.opportunity.id}`, { userId: readerId });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.sources.map((source) => source.url), [admissible.url]);
    assert.ok(detail.json.evidence.length > 0, "the card names the sentences it rests on");
    assert.equal(detail.json.evidence.every((entry) => entry.sourceUrl === admissible.url), true,
      "and every piece of evidence points back at the one page it was read from");
    assert.equal(detail.json.evidence.some((entry) => typeof entry.quote === "string" && entry.quote.length > 0), true,
      "under quote_only the reader is given the page's own words, not a paraphrase");
    assert.equal(detail.json.costAmount, null,
      "§6 through HTTP: this page states a $5,000 stipend and the card shows no cost");
    assert.equal(detail.json.isFree, null, "nor does a stipend make the program free");
    assert.deepEqual(detail.json.countries, [], "§3: the page states no country rule, so the card shows none");
    assert.equal(detail.json.eligibility.every((entry) => entry.status === "unknown"), true);

    const profile = await api.request("PUT", "/profile", { userId: readerId, body: PROFILE });
    assert.equal(profile.status, 200);
    const match = await api.request("GET", `/opportunities/${card.opportunity.id}/match`, { userId: readerId });
    assert.equal(match.status, 200, "a card a reader may see is a card they may score");
    assert.equal(match.json.scoreStatus, "insufficient_information");
    assert.deepEqual(match.json.unknownFactors, [
      "Age", "Country", "Field", "Language", "Education", "Enrollment", "Grade level",
      "Academic requirements", "Previous experience",
    ], "§3: criteria the page never stated stay unknown in the match, not guessed from the reader's profile");

    const verified = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(admissible.title)}&status=verified`,
      { userId: readerId });
    assert.equal(ids(verified.json).includes(card.opportunity.id), false,
      "§10: the eligibility filter cannot return a card whose criteria are unverified");
    const open = await api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(admissible.title)}&status=open`,
      { userId: readerId });
    assert.equal(ids(open.json).includes(card.opportunity.id), true,
      "while the availability the page stated is what `open` returns");

    const unsupported = await api.request("GET",
      `/opportunities?limit=50&q=${encodeURIComponent(admissible.title)}`
      + "&deadlineBefore=2027-06-01&eligibilityStatus=verified&minStipend=5000", { userId: readerId });
    assert.equal(unsupported.status, 200,
      "a deadline or eligibility filter is not a 400 because the query contract is not strict");
    assert.deepEqual(ids(unsupported.json), ids(baseline.json),
      "LIMITATION, §10: it is also not a filter. `ListOpportunitiesQueryParams` carries only q, type, status, "
      + "savedOnly, limit and offset, so a date range or a criterion cannot be asked of the catalog at all — "
      + "the contract change the next phase needs, recorded in docs/P0_5_2_FIRST_PUBLIC_OPPORTUNITY_REPORT.md");

    const save = await api.request("POST", `/opportunities/${card.opportunity.id}/save`, { userId: readerId });
    assert.deepEqual(save.json, { saved: true });
    const savedList = await api.request("GET", "/saved", { userId: readerId });
    assert.equal(ids(savedList.json).includes(card.opportunity.id), true, "the saved read answers");
    const unsave = await api.request("DELETE", `/opportunities/${card.opportunity.id}/save`, { userId: readerId });
    assert.deepEqual(unsave.json, { saved: false }, "and the round trip closes");
    const savedAfter = await api.request("GET", "/saved", { userId: readerId });
    assert.equal(ids(savedAfter.json).includes(card.opportunity.id), false);

    assertNoSecrets(
      `${privateReads.join("")}${privateProse.text}${dashboard.text}${baseline.text}${detail.text}${match.text}${unsupported.text}`,
      suffix, "the reader's bodies");
  } finally {
    restoreOwnership();
    restoreAliases();
    await api.close();
    await cleanupRun(m, { runId, userIds: [ownerId, readerId] });
  }
});

test("W11. cleaning an exact-duplicate sweep preserves the opportunity and document it already found", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const existingOwnerId = await seedUser(m, "cwrhttpkeepown", suffix);
  const sweepOwnerId = await seedUser(m, "cwrhttpsweepown", suffix);
  const existingRunId = await makeRun(m, existingOwnerId, "summer research programme");
  const sweepRunId = await makeRun(m, sweepOwnerId, "summer research programme");
  const page = caseProgramFixture({ suffix, label: "http-cleanup-preserves-existing" });

  try {
    const existing = await ingestCaseProgram(m, existingRunId, page, suffix);
    const duplicate = await ingestCaseProgram(m, sweepRunId, page, suffix);
    assert.equal(duplicate.opportunity.id, existing.opportunity.id);
    assert.equal(duplicate.document.id, existing.document.id);
    assert.equal(duplicate.duplicateLevel, "exact_duplicate");

    await cleanupRun(m, { runId: sweepRunId, userIds: [sweepOwnerId] });

    const [opportunity] = await m.db.select({ id: m.opportunitiesTable.id }).from(m.opportunitiesTable)
      .where(eq(m.opportunitiesTable.id, existing.opportunity.id));
    const [source] = await m.db.select({ id: m.opportunitySourcesTable.id }).from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.id, existing.source.id));
    const [document] = await m.db.select({ id: m.sourceDocumentsTable.id }).from(m.sourceDocumentsTable)
      .where(eq(m.sourceDocumentsTable.id, existing.document.id));
    const claims = await m.db.select({ id: m.factClaimsTable.id }).from(m.factClaimsTable)
      .where(eq(m.factClaimsTable.documentId, existing.document.id));
    assert.ok(opportunity, "the preexisting opportunity survives the duplicate run's cleanup");
    assert.ok(source, "and so does its source provenance");
    assert.ok(document, "and the immutable page it was read from");
    assert.ok(claims.length > 0, "cleanup also preserves the facts extracted from that page");
  } finally {
    await cleanupRun(m, { runId: existingRunId, userIds: [existingOwnerId] });
    await cleanupRun(m, { runId: sweepRunId, userIds: [sweepOwnerId] });
  }
});
