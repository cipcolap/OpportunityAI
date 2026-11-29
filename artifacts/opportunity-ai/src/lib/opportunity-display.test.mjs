import assert from "node:assert/strict";
import test from "node:test";
import {
  applicationPlanTitle,
  APPLICATION_STATUSES,
  availabilityLabel,
  availabilityNote,
  locationLabel,
  programTitle,
  sourceEligibilityLabel,
  sourceLinkLabel,
} from "./opportunity-display.ts";

// The exact strings the retained SURP record carries, so these tests fail if the
// display layer ever starts inventing a title or a verification claim.
const SURP_RAW_TITLE =
  "Summer Undergraduate Research Program (SURP) | Pharmacology | School of Medicine | Case Western Reserve University";
const SURP_PROGRAM_NAME = "Summer Undergraduate Research Program (SURP)";
const SURP_DESCRIPTION =
  "For nearly 40 years, the Department of Pharmacology has sponsored a Summer Undergraduate Research Program (SURP) designed to introduce college students to basic laboratory research.";

test("an opportunity with no stated country reads Unknown, never Global", () => {
  assert.equal(locationLabel([]), "Unknown");
  assert.equal(locationLabel(null), "Unknown");
  assert.equal(locationLabel(undefined), "Unknown");
  assert.equal(locationLabel(["", "   "]), "Unknown");
});

test("the published SURP card states no country rule, so its location stays Unknown", () => {
  const surp = { countries: [], availabilityStatus: "open" };
  assert.equal(locationLabel(surp.countries), "Unknown");
  assert.notEqual(locationLabel(surp.countries), "Global");
});

test("stated countries are shown as the source wrote them, capped at two", () => {
  assert.equal(locationLabel(["United States"]), "United States");
  assert.equal(locationLabel(["indonesia", "vietnam"]), "indonesia, vietnam");
  assert.equal(locationLabel(["France", "Germany", "Spain"]), "France, Germany");
  assert.equal(locationLabel(["  Canada  ", ""]), "Canada");
});

test("a country the page actually states is preserved, not replaced by Unknown", () => {
  assert.equal(locationLabel(["Global"]), "Global");
  assert.equal(locationLabel(["Worldwide"]), "Worldwide");
});

test("the SURP headline is the program name, not the whole site title", () => {
  assert.equal(programTitle(SURP_RAW_TITLE), SURP_PROGRAM_NAME);
  assert.ok(!programTitle(SURP_RAW_TITLE).includes("School of Medicine"));
  assert.ok(!programTitle(SURP_RAW_TITLE).includes("|"));
});

test("the shortened SURP headline is text the official source itself states", () => {
  assert.ok(
    SURP_DESCRIPTION.includes(programTitle(SURP_RAW_TITLE)),
    "the displayed program name must appear verbatim in the source description evidence",
  );
});

test("the organizer stays in its own field, so nothing is lost from the headline", () => {
  const organizerName = "Case Western Reserve University";
  assert.ok(SURP_RAW_TITLE.includes(organizerName));
  assert.ok(!programTitle(SURP_RAW_TITLE).includes(organizerName));
});

test("a title without a site separator is shown exactly as the source wrote it", () => {
  assert.equal(programTitle("Rhodes Scholarship"), "Rhodes Scholarship");
  assert.equal(programTitle("  Rhodes Scholarship  "), "Rhodes Scholarship");
});

test("only pipe-separated site segments are dropped, never a hyphenated program name", () => {
  assert.equal(
    programTitle("Summer Research Program - 2027 Cohort"),
    "Summer Research Program - 2027 Cohort",
  );
  assert.equal(
    programTitle("Summer Research Program – 2027 Cohort"),
    "Summer Research Program – 2027 Cohort",
  );
  assert.equal(programTitle("Fellowship | Host University"), "Fellowship");
});

test("a missing or malformed title never renders an empty headline", () => {
  assert.equal(programTitle(""), "Untitled opportunity");
  assert.equal(programTitle("   "), "Untitled opportunity");
  assert.equal(programTitle(" | Only a site name"), "| Only a site name");
});

test("an application plan shows the same source-backed program name without the raw site title", () => {
  assert.equal(applicationPlanTitle(`Application plan · ${SURP_RAW_TITLE}`), SURP_PROGRAM_NAME);
  assert.equal(applicationPlanTitle("Application plan · Rhodes Scholarship"), "Rhodes Scholarship");
  assert.equal(applicationPlanTitle("Application plan · Fellowship | Host University"), "Fellowship");
});

test("eligibilityStatus is labelled as a source fact, never as the student's own eligibility", () => {
  assert.equal(sourceEligibilityLabel("verified"), "Requirements from official source");
  assert.equal(sourceEligibilityLabel("unverified"), "Requirement source unconfirmed");
  assert.equal(sourceEligibilityLabel("unknown"), "No eligibility requirements extracted");
});

test("no eligibilityStatus value can produce a label claiming the student qualifies", () => {
  for (const status of ["verified", "unverified", "unknown", "eligible", "", "anything"]) {
    const label = sourceEligibilityLabel(status);
    assert.ok(label.length > 0, `${status} must still produce a label`);
    assert.ok(!/\byou\b|\byour\b|\beligible\b|\bqualif/i.test(label), `${status} produced "${label}"`);
    assert.notEqual(label, "verified", "the raw backend value must not be shown unlabelled");
  }
});

test("an unknown eligibilityStatus falls back to the least claiming label", () => {
  assert.equal(sourceEligibilityLabel("something-new"), "No eligibility requirements extracted");
  assert.equal(sourceEligibilityLabel(""), "No eligibility requirements extracted");
});

test("availabilityStatus open is described as a stated deadline, not confirmed availability", () => {
  assert.equal(availabilityLabel("open"), "Stated deadline ahead");
  assert.equal(availabilityLabel("closed"), "Stated deadline passed");
  assert.equal(availabilityLabel("unverified"), "Source only");
  assert.notEqual(availabilityLabel("open"), "Open now");
  assert.notEqual(availabilityLabel("open"), "Open");
});

test("the open note denies both confirmed application acceptance and independent verification", () => {
  const note = availabilityNote("open");
  assert.match(note, /official source page states a deadline/i);
  assert.match(note, /not confirmation that applications are being accepted/i);
  assert.match(note, /has not been independently verified/i);
});

test("the closed note does not claim the program is still accepting applications", () => {
  const note = availabilityNote("closed");
  assert.match(note, /already passed/i);
  assert.match(note, /has not been confirmed/i);
  assert.match(note, /has not been independently verified/i);
});

test("a search-retrieved source keeps its original unverified warning", () => {
  assert.equal(
    availabilityNote("unverified"),
    "This page was retrieved from search. Its official status and opportunity facts have not been independently verified.",
  );
});

test("every availability value yields a note, so the caveat is never hidden", () => {
  for (const status of ["open", "closed", "unverified", "", "unexpected"]) {
    const note = availabilityNote(status);
    assert.ok(note.length > 0, `${status} must still produce a note`);
    assert.match(note, /not been (independently verified|confirmed)/i, `${status} produced "${note}"`);
  }
});

test("the source link is named for what it is, never for a verification it does not carry", () => {
  assert.equal(sourceLinkLabel("open"), "Official source page");
  assert.equal(sourceLinkLabel("closed"), "Official source page");
  assert.equal(sourceLinkLabel("unverified"), "Retrieved source page");
  for (const status of ["open", "closed", "unverified", ""]) {
    assert.ok(!/verified|confirmed/i.test(sourceLinkLabel(status)));
  }
});

test("all exact application statuses have distinct, truthful display labels", () => {
  assert.deepEqual(APPLICATION_STATUSES.map(availabilityLabel), [
    "Open now",
    "Rolling admissions",
    "Opening soon",
    "Upcoming cycle",
    "Closed",
    "Expired",
    "Source only",
    "Not an opportunity",
  ]);
});

test("exact status notes do not turn catalog statements into independent verification", () => {
  for (const status of APPLICATION_STATUSES) {
    const note = availabilityNote(status);
    assert.ok(note.length > 0);
    assert.match(note, /not been independently verified/i, `${status} produced "${note}"`);
  }
  assert.match(availabilityNote("OPEN_NOW"), /catalog record states/i);
  assert.match(availabilityNote("OPENING_SOON"), /opening date.*not been independently verified/i);
  assert.match(availabilityNote("UPCOMING_CYCLE"), /current applications are not confirmed/i);
  assert.match(availabilityNote("NOT_AN_OPPORTUNITY"), /not an application opportunity/i);
});

test("an exact catalog status alone never makes its source official", () => {
  for (const status of APPLICATION_STATUSES) {
    assert.equal(sourceLinkLabel(status), "Application or source page");
    assert.ok(!/official|verified|confirmed/i.test(sourceLinkLabel(status)));
  }
});