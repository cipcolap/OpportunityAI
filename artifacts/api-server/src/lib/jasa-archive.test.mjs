import assert from "node:assert/strict";
import test from "node:test";
import {
  JASA_CATALOG_URL,
  jasaIdentityMatches,
  jasaRecordIsCatalogVisible,
  jasaRecordIsExpired,
  normalizeJasaArchiveRecord,
  normalizeJasaOrganizer,
  normalizeJasaTitle,
  prepareJasaArchive,
} from "./jasa-archive.ts";

function archiveRecord(overrides = {}) {
  return {
    id: "jasa-test-program-2027",
    dedup_key: "test-program-2027",
    original_title: "Test Program 2027",
    standardized_title: "Test Program 2027",
    description: "A fixture used only by unit tests.",
    organizer: "Example Foundation",
    category: "Summer Schools & Educational Programs",
    opportunity_type: "summer_school",
    application_deadline: "2027-03-31",
    event_start_date: "2027-06-01",
    event_end_date: "2027-06-30",
    canonical_url: "https://example.org/program?utm_source=archive#overview",
    application_status: "OPEN_NOW",
    jasa_published_at: "28.11.2026",
    last_verified_at: "2026-11-28T13:10:00+05:00",
    ...overrides,
  };
}

test("archive normalization preserves stable identity, exact status, and Almaty deadline", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord());
  assert.equal(record.opportunityId, "jasa:jasa-test-program-2027");
  assert.equal(record.status, "OPEN_NOW");
  assert.equal(record.type, "summer_school");
  assert.equal(record.deadline?.toISOString(), "2027-03-31T18:59:59.000Z");
  assert.equal(record.eventStartDate, "2027-06-01");
  assert.equal(record.canonicalUrl, "https://example.org/program");
  assert.equal(record.publishedAt?.toISOString(), "2026-11-28T00:00:00.000Z");
});

test("calendar-invalid deadlines are rejected instead of normalized", () => {
  assert.throws(
    () => normalizeJasaArchiveRecord(archiveRecord({ application_deadline: "2027-02-30" })),
    (error) => error.code === undefined && /valid YYYY-MM-DD/.test(error.message),
  );
});

test("approximate publication dates and invalid URL labels remain raw evidence only", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord({
    canonical_url: "Official program page",
    official_website_url: "Apply here",
    jasa_published_at: "November 2026",
  }));
  assert.equal(record.canonicalUrl, null);
  assert.equal(record.officialWebsiteUrl, null);
  assert.equal(record.officialUrl, JASA_CATALOG_URL);
  assert.equal(record.publishedAt, null);
  assert.equal(record.raw.canonical_url, "Official program page");
  assert.equal(record.raw.jasa_published_at, "November 2026");
});

test("future event dates never create a deadline or active status", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord({
    application_deadline: null,
    event_start_date: "2027-06-01",
    application_status: "UNVERIFIED",
  }));
  assert.equal(record.deadline, null);
  assert.equal(record.status, "UNVERIFIED");
  assert.equal(jasaRecordIsExpired(record, new Date("2026-11-28T00:00:00Z")), false);
});

test("active records past their deadline are retained but excluded from the active catalog", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord());
  const now = new Date("2027-04-01T00:00:00+05:00");
  assert.equal(record.status, "OPEN_NOW");
  assert.equal(jasaRecordIsExpired(record, now), true);
  assert.equal(jasaRecordIsCatalogVisible(record, now), false);
});

test("archive preparation rejects duplicate stable IDs and dedup keys", () => {
  const prepared = prepareJasaArchive([
    archiveRecord(),
    archiveRecord({ standardized_title: "Another title" }),
    archiveRecord({ id: "jasa-other-program", dedup_key: "test-program-2027" }),
  ]);
  assert.equal(prepared.records.length, 1);
  assert.equal(prepared.rejected.length, 2);
});

test("identity matching requires title agreement and a canonical URL or meaningful organizer", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord({
    jasa_reference_url: "https://t.me/s/shared_archive",
  }));
  assert.equal(jasaIdentityMatches(record, {
    title: "A different program",
    officialUrl: record.canonicalUrl,
    organizerName: "Another Foundation",
  }), false);
  assert.equal(jasaIdentityMatches(record, {
    title: record.title,
    officialUrl: "https://example.org/another-page",
    organizerName: "Another Foundation",
  }), false);
  assert.equal(jasaIdentityMatches(record, {
    title: record.title,
    officialUrl: record.canonicalUrl,
    organizerName: "",
  }), true);
  assert.equal(jasaIdentityMatches(record, {
    title: record.title,
    officialUrl: "https://example.org/another-page",
    organizerName: "Example Foundation",
  }), true);
});

test("placeholder organizers and generic website URLs cannot establish identity", () => {
  for (const organizer of [
    "Организатор не извлечён",
    "Не извлечён из доступного поста",
    "Центральная Азия / организатор не извлечён",
    "Unknown organizer",
  ]) {
    assert.equal(normalizeJasaOrganizer(organizer), "");
  }
  const record = normalizeJasaArchiveRecord(archiveRecord({
    canonical_url: null,
    official_website_url: "https://example.org/",
    organizer: "Организатор не извлечён",
    jasa_reference_url: "https://t.me/s/shared_archive",
  }));
  assert.equal(jasaIdentityMatches(record, {
    title: record.title,
    officialUrl: "https://example.org/",
    organizerName: "Организатор не извлечён",
  }), false);
});

test("different annual cycles cannot match even when title and organizer agree", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord());
  assert.equal(jasaIdentityMatches(record, {
    title: "Test Program 2026",
    officialUrl: record.canonicalUrl,
    organizerName: record.organizer,
  }), false);
});

test("Cyrillic and Latin titles fold conservatively across Russian and Kazakh scripts", () => {
  assert.equal(normalizeJasaTitle("Шымкентская летняя школа 2027"), "shymkentskaya letnyaya shkola 2027");
  assert.equal(normalizeJasaTitle("Қазақстан зерттеу мектебі"), "qazaqstan zertteu mektebi");
  const record = normalizeJasaArchiveRecord(archiveRecord({
    standardized_title: "Шымкентская летняя школа 2027",
    organizer: "Another Foundation",
  }));
  assert.equal(jasaIdentityMatches(record, {
    title: "Shymkentskaya letnyaya shkola 2027",
    officialUrl: record.canonicalUrl,
    organizerName: "Another Foundation",
  }), true);
});

test("translated titles require a specific canonical page and organizer website", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord({
    standardized_title: "Research Summer School",
    official_website_url: "https://example.org/foundation",
    organizer: "Пример Фонд",
  }));
  const opportunity = {
    title: "Летняя исследовательская школа",
    officialUrl: record.canonicalUrl,
    organizerName: "Example Foundation",
    organizerWebsite: "https://example.org/foundation",
  };
  assert.equal(jasaIdentityMatches(record, opportunity), true);
  assert.equal(jasaIdentityMatches(record, { ...opportunity, officialUrl: "https://example.org/another" }), false);
  assert.equal(jasaIdentityMatches(record, { ...opportunity, organizerWebsite: "https://example.org/" }), false);
});

test("deadline years separate recurring programs when titles omit the cycle", () => {
  const record = normalizeJasaArchiveRecord(archiveRecord({
    standardized_title: "Recurring Research Program",
    dedup_key: "recurring-research-program",
    application_deadline: "2027-03-31",
  }));
  assert.equal(jasaIdentityMatches(record, {
    title: record.title,
    officialUrl: record.canonicalUrl,
    organizerName: record.organizer,
    deadline: new Date("2026-03-31T18:59:59.000Z"),
  }), false);
  assert.equal(jasaIdentityMatches(record, {
    title: record.title,
    officialUrl: record.canonicalUrl,
    organizerName: record.organizer,
    deadline: new Date("2027-03-31T18:59:59.000Z"),
  }), true);
});
