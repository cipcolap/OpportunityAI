import assert from "node:assert/strict";
import test from "node:test";
import {
  OpportunityCatalogFilterError,
  buildOpportunityDetails,
  parseOpportunityStatusFilter,
} from "./opportunity-catalog.ts";
import { JASA_APPLICATION_STATUSES } from "./jasa-archive.ts";

test("the catalog parser accepts every exact application status", () => {
  assert.deepEqual(JASA_APPLICATION_STATUSES, [
    "OPEN_NOW",
    "ROLLING_ADMISSIONS",
    "OPENING_SOON",
    "UPCOMING_CYCLE",
    "CLOSED",
    "EXPIRED",
    "UNVERIFIED",
    "NOT_AN_OPPORTUNITY",
  ]);
  for (const status of JASA_APPLICATION_STATUSES) {
    assert.deepEqual(parseOpportunityStatusFilter(status), {
      availabilityStatuses: [status],
      eligibilityStatuses: [],
    });
  }
});

test("comma-separated exact statuses are trimmed and deduplicated", () => {
  assert.deepEqual(
    parseOpportunityStatusFilter(undefined, " open_now, ROLLING_ADMISSIONS,OPEN_NOW "),
    { availabilityStatuses: ["OPEN_NOW", "ROLLING_ADMISSIONS"], eligibilityStatuses: [] },
  );
});

test("legacy status aliases keep their existing meaning", () => {
  assert.deepEqual(parseOpportunityStatusFilter("open"), {
    availabilityStatuses: ["OPEN_NOW"], eligibilityStatuses: [],
  });
  assert.deepEqual(parseOpportunityStatusFilter("closed"), {
    availabilityStatuses: ["CLOSED"], eligibilityStatuses: [],
  });
  assert.deepEqual(parseOpportunityStatusFilter("unverified"), {
    availabilityStatuses: ["UNVERIFIED"], eligibilityStatuses: [],
  });
  assert.deepEqual(parseOpportunityStatusFilter("verified"), {
    availabilityStatuses: [], eligibilityStatuses: ["verified"],
  });
});

test("legacy and exact filters can be combined without losing either condition", () => {
  assert.deepEqual(parseOpportunityStatusFilter("verified", "UPCOMING_CYCLE"), {
    availabilityStatuses: ["UPCOMING_CYCLE"], eligibilityStatuses: ["verified"],
  });
  assert.deepEqual(parseOpportunityStatusFilter("OPEN_NOW", "ROLLING_ADMISSIONS"), {
    availabilityStatuses: ["ROLLING_ADMISSIONS", "OPEN_NOW"], eligibilityStatuses: [],
  });
});

test("blank filters stay unfiltered while malformed values are rejected", () => {
  assert.deepEqual(parseOpportunityStatusFilter("  ", "  "), {
    availabilityStatuses: [], eligibilityStatuses: [],
  });
  for (const value of ["OPEN", "anything", ",OPEN_NOW", "OPEN_NOW,", "OPEN_NOW,,CLOSED"]) {
    assert.throws(
      () => parseOpportunityStatusFilter(undefined, value),
      OpportunityCatalogFilterError,
      value,
    );
  }
  assert.throws(() => parseOpportunityStatusFilter("eligible"), OpportunityCatalogFilterError);
});

test("normalized details use only known source values and preserve field aliases", () => {
  const details = buildOpportunityDetails([
    { field: "description", value: "A source-backed program summary." },
    { field: "category", value: "Research & Internships" },
    { field: "location", value: "Unknown" },
    { field: "country", value: "Kazakhstan" },
    { field: "opportunity_type", value: "Internship" },
    { field: "event_start_date", value: "2027-06-01" },
    { field: "event_end_date", value: "2027-08-31" },
    { field: "application_open_date", value: "2027-01-15" },
    { field: "jasa_published_at", value: "28.11.2026" },
    { field: "eligibility_requirements", value: "Undergraduate students" },
    { field: "required_documents", value: "CV and transcript" },
  ]);

  assert.equal(details.summary, "A source-backed program summary.");
  assert.equal(details.category, "Research & Internships");
  assert.equal(details.location, "Kazakhstan");
  assert.equal(details.recordType, "Internship");
  assert.equal(details.eventStartDate, "2027-06-01");
  assert.equal(details.eventEndDate, "2027-08-31");
  assert.equal(details.applicationOpenDate, "2027-01-15");
  assert.equal(details.publishedAt, "28.11.2026");
  assert.equal(details.eligibilityRequirements, "Undergraduate students");
  assert.equal(details.requiredDocuments, "CV and transcript");
  assert.equal("deadline" in details, false, "event dates never become the application deadline");
});

test("unknown placeholders and blank values never become student-facing facts", () => {
  const placeholders = [
    "", "  ", "Unknown", "not specified", "Not extracted", "N/A", "TBD",
    "не указан", "неизвестно", "жоқ", "белгісіз", "-",
  ];
  const details = buildOpportunityDetails(placeholders.flatMap((value, index) => [
    { field: "description", value },
    { field: `unmapped_${index}`, value },
  ]));
  assert.ok(Object.values(details).every((value) => value === null));
});

test("the first readable stated value wins without exposing internal match values", () => {
  const details = buildOpportunityDetails([
    { field: "summary", value: "ignored" },
    { field: "funding_type", value: "Fully funded" },
    { field: "funding_type", value: "Partially funded" },
    { field: "matchValue", value: "internal-only" },
  ]);
  assert.equal(details.fundingType, "Fully funded");
  assert.equal("matchValue" in details, false);
  assert.equal("unmapped" in details, false);
});
