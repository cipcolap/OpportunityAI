import assert from "node:assert/strict";
import test from "node:test";
import { formatLocalizedDate } from "./date-format.ts";
import { catalogs } from "./i18n-messages.ts";

test("Kazakh short dates replace missing month markers", () => {
  const value = "2026-12-08T12:00:00Z";
  const options = { month: "short", day: "numeric", timeZone: "Asia/Almaty" };
  const formatted = formatLocalizedDate("kk", value, options);
  const original = new Intl.DateTimeFormat("kk", { calendar: "gregory", ...options });
  const originalText = original.format(new Date(value));
  if (/^M\d{1,2}$/.test(original.formatToParts(new Date(value)).find(part => part.type === "month")?.value ?? "")) {
    assert.equal(formatted, originalText.replace(/M\d{1,2}/, "желтоқсан"));
  } else {
    assert.equal(formatted, originalText);
  }
  assert.doesNotMatch(formatted, /^M\d{1,2}/);
});

test("student-facing dates use Asia/Almaty in every locale", () => {
  const value = "2027-03-31T18:59:59.000Z";
  const options = { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  for (const locale of ["en", "ru", "kk"]) {
    const expected = new Intl.DateTimeFormat(locale, { ...options, calendar: "gregory", timeZone: "Asia/Almaty" });
    const expectedParts = expected.formatToParts(new Date(value));
    if (locale === "kk") {
      const month = expectedParts.find(part => part.type === "month");
      if (month && /^M\d{1,2}$/.test(month.value)) month.value = "сәуір";
    }
    assert.equal(
      formatLocalizedDate(locale, value, { ...options, timeZone: "UTC" }),
      expectedParts.map(part => part.value).join(""),
    );
  }
});

test("invalid source date text is preserved instead of throwing", () => {
  assert.equal(formatLocalizedDate("en", "28.11.2026"), "28.11.2026");
  assert.equal(formatLocalizedDate("ru", ""), "");
  assert.equal(formatLocalizedDate("kk", new Date("invalid")), "");
});

test("exact statuses, filters, and detail labels are localized in every catalog", () => {
  const keys = [
    "discovery.openRolling",
    "discovery.upcoming",
    "discovery.historical",
    "discovery.sourceJasa",
    "discovery.sourceOfficial",
    "discovery.sourceTavily",
    "profile.fundingPreference",
    "profile.funding.noPreference",
    "profile.funding.fullyFunded",
    "profile.funding.partiallyFunded",
    "profile.funding.tuitionFree",
    "profile.funding.paid",
    "profile.funding.fundingRequired",
    "category.hackathonsStartup",
    "category.summerSchools",
    "category.researchInternships",
    "category.olympiadsCompetitions",
    "category.scholarshipsGrants",
    "category.volunteeringLeadership",
    "category.educationalResources",
    "category.jobsRecruitment",
    "availability.openNow",
    "availability.rollingAdmissions",
    "availability.openingSoon",
    "availability.upcomingCycle",
    "availability.exactClosed",
    "availability.expired",
    "availability.notAnOpportunity",
    "availabilityNote.openNow",
    "availabilityNote.rollingAdmissions",
    "availabilityNote.openingSoon",
    "availabilityNote.upcomingCycle",
    "availabilityNote.exactClosed",
    "availabilityNote.expired",
    "availabilityNote.notAnOpportunity",
    "sourcePage.application",
    "opportunity.programDetails",
    "opportunity.fundingBenefits",
    "opportunity.eligibilityApplication",
    "opportunity.detailCategory",
    "opportunity.detailSubcategory",
    "opportunity.detailRecordType",
    "opportunity.detailTargetAudience",
    "opportunity.detailFormat",
    "opportunity.detailDuration",
    "opportunity.detailEventStart",
    "opportunity.detailEventEnd",
    "opportunity.detailApplicationOpen",
    "opportunity.detailPublished",
    "opportunity.detailCost",
    "opportunity.detailFundingType",
    "opportunity.detailFundingDetails",
    "opportunity.detailBenefits",
    "opportunity.detailEligibilityRequirements",
    "opportunity.detailGrades",
    "opportunity.detailCountries",
    "opportunity.detailKazakhstan",
    "opportunity.detailLanguages",
    "opportunity.detailDocuments",
    "opportunity.detailProcedure",
    "opportunity.detailSelection",
    "opportunity.evidenceDetails",
  ];
  for (const locale of ["en", "ru", "kk"]) {
    for (const key of keys) {
      assert.equal(typeof catalogs[locale][key], "string", `${locale}.${key}`);
      assert.ok(catalogs[locale][key].trim().length > 0, `${locale}.${key}`);
      assert.notEqual(catalogs[locale][key], key, `${locale}.${key}`);
    }
  }
});
