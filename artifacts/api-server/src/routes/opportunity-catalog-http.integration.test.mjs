import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../lib/test-db-guard.mjs";
import { startApi } from "../lib/test/http-api.mjs";
import { cleanup, makeRun, seedUser } from "../lib/test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  return dbModule;
}

async function seedCatalogFixture(m, input) {
  const opportunityId = `catalog-${input.key}-${input.suffix}`;
  const sourceId = input.sourceId ?? `jasa:source:catalog-${input.key}-${input.suffix}`;
  await m.db.insert(m.opportunitiesTable).values({
    id: opportunityId,
    slug: opportunityId,
    title: `${input.prefix} ${input.key}`,
    type: input.type ?? "fellowship",
    description: `Stored description for ${input.key}`,
    organizerName: "Catalog Fixture Organizer",
    officialUrl: `https://example.org/${input.suffix}/${input.key}`,
    applicationUrl: `https://example.org/${input.suffix}/${input.key}/apply`,
    deadline: input.deadline ?? null,
    deadlineType: input.deadline ? "application" : "none",
    eligibilityStatus: input.eligibilityStatus ?? "unknown",
    availabilityStatus: input.status,
  });
  await m.db.insert(m.opportunitySourcesTable).values({
    id: sourceId,
    opportunityId,
    url: `https://example.org/${input.suffix}/${input.key}/source`,
    title: `${input.prefix} ${input.key} source`,
    domain: "example.org",
    sourceType: input.sourceType ?? "catalog",
    authority: input.authority ?? "third_party_unverified",
    reusePolicy: input.reusePolicy ?? "excerpt",
    visibility: input.visibility ?? "public",
    isActive: input.isActive ?? true,
    retrievedAt: new Date("2026-11-28T08:00:00.000Z"),
  });
  if (input.evidence?.length) {
    await m.db.insert(m.evidenceRecordsTable).values(input.evidence.map((item, index) => ({
      id: `catalog-evidence-${input.key}-${input.suffix}-${index}`,
      opportunityId,
      sourceId,
      field: item.field,
      value: item.value,
      sourceUrl: `https://example.org/${input.suffix}/${input.key}/source`,
      sourceTitle: `${input.prefix} ${input.key} source`,
      sourceType: input.sourceType ?? "catalog",
      retrievedAt: new Date("2026-11-28T08:00:00.000Z"),
      confidence: "0.900",
      quote: item.quote ?? item.value,
      evidenceStatus: "source_supported",
    })));
  }
  if (input.runId) {
    await m.db.insert(m.researchRunOpportunitiesTable).values({
      id: randomUUID(),
      runId: input.runId,
      opportunityId,
      sourceId,
      sourceKey: input.sourceKey ?? "jasa",
      discoveryUrl: `https://example.org/${input.suffix}/${input.key}/source`,
    });
  }
  return { opportunityId, sourceId };
}

async function ids(response) {
  assert.equal(response.status, 200, response.text);
  return response.json.items.map((item) => item.id);
}

test("catalog filters are exact, accessible, and preserve saved non-opportunity records over HTTP", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const prefix = `CATALOG_HTTP_${suffix}`;
  const readerId = await seedUser(m, "catalogreader", suffix);
  const ownerId = await seedUser(m, "catalogowner", suffix);
  const runId = await makeRun(m, ownerId, "catalog filter fixture");
  const opportunityIds = [];
  let nonOpportunityId;

  try {
    const add = async (key, options = {}) => {
      const result = await seedCatalogFixture(m, {
        key, suffix, prefix, status: "OPEN_NOW",
        evidence: [{ field: "category", value: "Research & Internships" }],
        ...options,
      });
      opportunityIds.push(result.opportunityId);
      return result;
    };

    const open = await add("open");
    const rolling = await add("rolling", { status: "ROLLING_ADMISSIONS" });
    const legacyOpen = await add("legacy-open", { status: "open" });
    const upcoming = await add("opening-soon", {
      status: "OPENING_SOON", authority: "official_primary", sourceType: "official_website",
      sourceId: `official-source-${suffix}`,
    });
    const cycle = await add("upcoming-cycle", { status: "UPCOMING_CYCLE" });
    const closed = await add("closed", { status: "CLOSED" });
    const expired = await add("expired", { status: "EXPIRED" });
    const quote = await add("quote", {
      status: "ROLLING_ADMISSIONS", reusePolicy: "quote_only",
      evidence: [{ field: "category", value: "Scholarships & Grants", quote: "Scholarships & Grants" }],
    });
    const linkOnly = await add("link-only", {
      status: "ROLLING_ADMISSIONS", reusePolicy: "link_only",
      evidence: [{ field: "category", value: "Research & Internships", quote: "LINK_ONLY_SECRET" }],
    });
    const privateRecord = await add("private", {
      status: "OPEN_NOW", visibility: "run_private", runId,
    });
    const inactive = await add("inactive", { status: "OPEN_NOW", isActive: false });
    const tavily = await add("tavily", {
      status: "ROLLING_ADMISSIONS", sourceId: `tavily-source-${suffix}`, runId, sourceKey: "tavily",
    });
    const nonOpportunity = await add("reference", { status: "NOT_AN_OPPORTUNITY" });
    nonOpportunityId = nonOpportunity.opportunityId;

    const detailRecord = await add("details", {
      deadline: new Date("2027-03-31T18:59:59.000Z"),
      evidence: [
        { field: "description", value: "Source-backed summary." },
        { field: "category", value: "Research & Internships" },
        { field: "opportunity_type", value: "Research internship" },
        { field: "location", value: "Unknown" },
        { field: "country", value: "Kazakhstan" },
        { field: "event_start_date", value: "2027-06-01" },
        { field: "event_end_date", value: "2027-08-31" },
        { field: "application_open_date", value: "2027-01-15" },
        { field: "jasa_published_at", value: "28.11.2026" },
        { field: "funding_type", value: "Fully funded" },
      ],
    });

    const query = (filters = "") => api.request("GET", `/opportunities?limit=50&q=${encodeURIComponent(prefix)}${filters}`, { userId: readerId });
    const exact = new Set(await ids(await query("&statuses=OPEN_NOW%2CROLLING_ADMISSIONS")));
    assert.deepEqual([...exact].sort(), [
      open, rolling, legacyOpen, quote, linkOnly, tavily, detailRecord,
    ].map((item) => item.opportunityId).sort());
    assert.equal(exact.has(nonOpportunityId), false);
    assert.equal(exact.has(privateRecord.opportunityId), false);

    const legacy = await ids(await query("&status=open"));
    assert.deepEqual(legacy.sort(), [open, legacyOpen, detailRecord].map((item) => item.opportunityId).sort());

    const jasa = new Set(await ids(await query("&source=jasa")));
    assert.equal(jasa.has(open.opportunityId), true);
    assert.equal(jasa.has(rolling.opportunityId), true);
    assert.equal(jasa.has(quote.opportunityId), true, "attribution filtering does not require content reuse rights");
    assert.equal(jasa.has(linkOnly.opportunityId), true);
    assert.equal(jasa.has(tavily.opportunityId), false);
    assert.equal(jasa.has(privateRecord.opportunityId), false);

    const official = await ids(await query("&source=official"));
    assert.deepEqual(official, [upcoming.opportunityId]);

    const tavilySource = await ids(await query("&source=tavily"));
    assert.deepEqual(tavilySource, [tavily.opportunityId]);

    const category = new Set(await ids(await query("&category=Research%20%26%20Internships")));
    assert.equal(category.has(open.opportunityId), true);
    assert.equal(category.has(quote.opportunityId), false);
    assert.equal(category.has(linkOnly.opportunityId), false, "link_only content cannot drive a category match");
    assert.equal(category.has(privateRecord.opportunityId), false, "hidden content cannot drive a category match");
    assert.equal(category.has(nonOpportunityId), false);
    assert.equal(category.has(inactive.opportunityId), false, "an inactive source does not filter the catalog");

    const quotedCategory = await ids(await query("&category=Scholarships%20%26%20Grants"));
    assert.deepEqual(quotedCategory, [quote.opportunityId]);

    const upcomingIds = await ids(await query("&upcoming=true"));
    assert.deepEqual(upcomingIds.sort(), [upcoming.opportunityId, cycle.opportunityId].sort());
    const historicalIds = await ids(await query("&historical=true"));
    assert.deepEqual(historicalIds.sort(), [closed.opportunityId, expired.opportunityId].sort());

    const invalidStatus = await query("&statuses=OPEN");
    assert.equal(invalidStatus.status, 400);
    const conflictingWindows = await query("&upcoming=true&historical=true");
    assert.equal(conflictingWindows.status, 400);

    const save = await api.request("POST", `/opportunities/${nonOpportunityId}/save`, { userId: readerId });
    assert.equal(save.status, 200);
    const saved = await api.request("GET", "/saved", { userId: readerId });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.items.some((item) => item.id === nonOpportunityId), true,
      "saved reference records remain recoverable even though normal discovery excludes them");

    const detail = await api.request("GET", `/opportunities/${detailRecord.opportunityId}`, { userId: readerId });
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.json.details.summary, "Source-backed summary.");
    assert.equal(detail.json.details.location, "Kazakhstan");
    assert.equal(detail.json.details.eventStartDate, "2027-06-01");
    assert.equal(detail.json.details.applicationOpenDate, "2027-01-15");
    assert.equal(detail.json.details.publishedAt, "28.11.2026");
    assert.equal(detail.json.deadline, "2027-03-31T18:59:59.000Z");
    assert.equal("deadline" in detail.json.details, false);
    assert.equal("matchValue" in detail.json.details, false);
    assert.equal(detail.json.evidence.some((item) => "matchValue" in item), false);

    const strangerDetail = await api.request("GET", `/opportunities/${privateRecord.opportunityId}`, { userId: readerId });
    assert.equal(strangerDetail.status, 404);
    const ownerDetail = await api.request("GET", `/opportunities/${privateRecord.opportunityId}`, { userId: ownerId });
    assert.equal(ownerDetail.status, 200);
    assert.equal(ownerDetail.json.details.category, "Research & Internships");
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds, runIds: [runId], userIds: [readerId, ownerId] });
  }
});
