import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ||= "postgres://test:test@127.0.0.1:5432/opportunityai_test";

const { drizzle } = await import("drizzle-orm/node-postgres");
const { PgDialect } = await import("drizzle-orm/pg-core");
const { buildInternalCatalogQuery, mapInternalCatalogRows } = await import("./internal-catalog.ts");

const compile = (input) => {
  const query = buildInternalCatalogQuery(input, drizzle.mock());
  return new PgDialect().sqlToQuery(query.getSQL());
};

test("internal catalog SQL requires an active public source and prioritizes JASA rows", () => {
  const { sql, params } = compile({
    queries: ["climate engineering"],
    limit: 100,
    userId: "user-history",
  });
  assert.match(sql, /"opportunity_sources"\."visibility" = \$\d+/);
  assert.match(sql, /"opportunity_sources"\."is_active" = \$\d+/);
  assert.match(sql, /row_number\(\) over/);
  assert.match(sql, /partition by "opportunity_id"/);
  assert.match(sql, /case when "id" like \$\d+ then 1 else 0 end/);
  assert.match(sql, /order by "source_priority" desc,/);
  assert.match(sql, /"availability_status" in/);
  assert.match(sql, /"evidence_records"/);
  assert.match(sql, /"reuse_policy"/);
  assert.match(sql, /"agent_runs"\."user_id" = \$\d+/);
  assert.equal(params.includes("public"), true);
  assert.equal(params.includes(true), true);
  assert.equal(params.includes("jasa:source:%"), true);
  assert.equal(params.includes("OPEN_NOW"), true);
  assert.equal(params.includes("ROLLING_ADMISSIONS"), true);
  assert.equal(params.includes("OPENING_SOON"), true);
  assert.equal(params.includes("user-history"), true);
  assert.equal(params.includes("%climate%"), true);
  assert.equal(params.includes("%engineering%"), true);
  assert.match(sql, /limit \$\d+/);
  assert.equal(params.at(-1), 20);
});

test("catalog text is parameterized and description matching remains source/reuse scoped", () => {
  const { sql, params } = compile({ queries: ["climate' OR 1=1 --"], limit: 5 });
  assert.equal(sql.includes("climate' OR 1=1 --"), false);
  assert.equal(params.some((param) => typeof param === "string" && param.includes("OR 1=1")), false);
  assert.match(sql, /"evidence_records"\."source_id" = "internal_catalog_source"\."id"/);
  assert.match(sql, /"evidence_records"\."field" in/);
  assert.match(sql, /"reuse_policy" = \$\d+/);
  assert.match(sql, /"evidence_records"\."quote"/);
});

test("specific query tokens exclude unrelated active rows from the catalog result set", () => {
  const { sql } = compile({ queries: ["climate engineering"], limit: 5, userId: "user-history" });
  const whereClause = sql.slice(sql.indexOf(" where "), sql.indexOf(" order by "));
  assert.doesNotMatch(whereClause, /"availability_status" in/);
  assert.doesNotMatch(whereClause, /"agent_runs"/);
  assert.match(whereClause, /> 0/);
});

test("default catalog search is active-only when no user history is supplied", () => {
  const { sql, params } = compile({ queries: [], limit: 5 });
  assert.match(sql, /"availability_status" in/);
  assert.equal(params.includes("OPEN_NOW"), true);
  assert.equal(params.includes("ROLLING_ADMISSIONS"), true);
  assert.equal(params.includes("OPENING_SOON"), true);
  assert.doesNotMatch(sql, /"agent_runs"/);
  assert.doesNotMatch(sql, /false desc/);
  assert.doesNotMatch(sql, /, 0 desc,/);
});

test("catalog history is owner-scoped and never broadens public source visibility", () => {
  const { sql, params } = compile({ queries: [], limit: 5, userId: "owner-history" });
  assert.match(sql, /inner join "agent_runs" on "agent_runs"\."id" = "research_run_opportunities"\."run_id"/);
  assert.match(sql, /"research_run_opportunities"\."opportunity_id" = "opportunities"\."id"/);
  assert.match(sql, /"agent_runs"\."user_id" = \$\d+/);
  assert.match(sql, /"opportunity_sources"\."visibility" = \$\d+/);
  assert.match(sql, /"opportunity_sources"\."is_active" = \$\d+/);
  assert.equal(params.filter((param) => param === "owner-history").length, 2);
  assert.equal(params.includes("public"), true);
  assert.equal(params.includes(true), true);
  assert.doesNotMatch(sql, /run_private/);

  const blankOwner = compile({ queries: [], limit: 5, userId: "   " });
  assert.doesNotMatch(blankOwner.sql, /"agent_runs"/);
});

const baseRow = {
  opportunityId: "jasa:jasa-alpha",
  title: "Climate Fellowship",
  organizerName: "Example University",
  type: "fellowship",
  availabilityStatus: "OPEN_NOW",
  lastVerifiedAt: new Date("2026-10-01T00:00:00.000Z"),
  sourceId: "jasa:source:jasa-alpha",
  sourceUrl: "https://university.example/official",
  sourceType: "catalog",
  authority: "third_party_unverified",
  reusePolicy: "excerpt",
  visibility: "public",
  isActive: true,
};

test("internal candidates use stable JASA URLs, unique canonical URLs, and public metadata", () => {
  const candidates = mapInternalCatalogRows([
    baseRow,
    { ...baseRow, opportunityId: "jasa:jasa-alpha-duplicate" },
    {
      ...baseRow,
      opportunityId: "official:one",
      sourceId: "source:official:one",
      sourceUrl: "https://university.example/program?utm_source=archive#top",
      sourceType: "official_website",
      authority: "official_primary",
    },
    { ...baseRow, opportunityId: "private:one", sourceId: "source:private", visibility: "run_private" },
    { ...baseRow, opportunityId: "inactive:one", sourceId: "source:inactive", isActive: false },
    { ...baseRow, opportunityId: "unsafe:one", sourceId: "source:unsafe", sourceUrl: "http://127.0.0.1/private" },
  ]);
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates.map((candidate) => candidate.url), [
    "https://www.jasa.dev/opportunities?archive_id=jasa-alpha",
    "https://university.example/program",
  ]);
  assert.equal(candidates[0].sourceKey, "jasa");
  assert.deepEqual(candidates[0].rawMetadata, {
    internalCatalog: true,
    internalOpportunityId: "jasa:jasa-alpha",
    internalSourceId: "jasa:source:jasa-alpha",
    provider: "internal_catalog",
    sourceKey: "jasa",
    sourceProvider: "jasa",
    authority: "third_party_unverified",
    availabilityStatus: "OPEN_NOW",
    reusePolicy: "excerpt",
    visibility: "public",
  });
  assert.equal(candidates[1].rawMetadata.internalCatalog, true);
  assert.equal(candidates[1].rawMetadata.sourceProvider, "official_website");
  assert.deepEqual(candidates.map((candidate) => candidate.rank), [1, 2]);
});
