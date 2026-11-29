import assert from "node:assert/strict";
import test from "node:test";
import {
  authorityRank,
  detectCurrentCycle,
  detectPageKind,
  evaluateAuthority,
  evaluateFactAuthority,
  hasPageLevelOwnership,
  isOfficialAuthority,
} from "./authority.ts";

const retrievedAt = new Date("2026-10-31T00:00:00Z");
const relevant = { established: true, reason: "Title and organizer match the program." };

function base(overrides = {}) {
  return {
    ownership: {},
    relevance: relevant,
    currentCycle: true,
    retrievedAt,
    ...overrides,
  };
}

test("domain, title, rank, and adapter signals never grant ownership", () => {
  assert.equal(hasPageLevelOwnership({ domainOnly: true }), false);
  assert.equal(hasPageLevelOwnership({ titleClaimsOfficial: true }), false);
  assert.equal(hasPageLevelOwnership({ fetchedByAdapter: true }), false);
  assert.equal(hasPageLevelOwnership({ searchProviderRank: true }), false);
  const evaluation = evaluateAuthority(base({
    isPrimaryProgramPage: true,
    ownership: {
      domainOnly: true,
      titleClaimsOfficial: true,
      fetchedByAdapter: true,
      searchProviderRank: true,
    },
  }));
  assert.equal(evaluation.authority, "unknown");
  assert.equal(evaluation.ruleId, "insufficient_signals");
  assert.equal(evaluation.preconditions.ownership, false);
});

test("ownership with relevance, cycle, and a primary page yields official_primary", () => {
  assert.equal(hasPageLevelOwnership({ publisherMetadata: true }), true);
  const evaluation = evaluateAuthority(base({
    ownership: { publisherMetadata: true },
    isPrimaryProgramPage: true,
    publishedAt: new Date("2026-09-01T00:00:00Z"),
  }));
  assert.equal(evaluation.authority, "official_primary");
  assert.equal(evaluation.ruleId, "organizer_primary_page");
  assert.equal(isOfficialAuthority(evaluation.authority), true);
  assert.equal(authorityRank(evaluation.authority), 4);
});

test("missing relevance or a known cycle blocks every official tier", () => {
  assert.equal(evaluateAuthority(base({
    ownership: { publisherMetadata: true },
    relevance: { established: false },
    isPrimaryProgramPage: true,
  })).authority, "unknown");

  assert.equal(evaluateAuthority(base({
    ownership: { publisherMetadata: true },
    currentCycle: "unknown",
    isPrimaryProgramPage: true,
  })).authority, "unknown");

  assert.equal(evaluateAuthority(base({
    ownership: { footerLegalEntity: true },
    currentCycle: "unknown",
    isOrganizerControlledSecondary: true,
  })).authority, "unknown");
});

test("syndicated copies never receive official authority", () => {
  const evaluation = evaluateAuthority(base({
    ownership: { publisherMetadata: true },
    isPrimaryProgramPage: true,
    syndicatedCopy: true,
  }));
  assert.equal(evaluation.authority, "unknown");
});

test("directory pages are discovery surfaces, not evidence", () => {
  const evaluation = evaluateAuthority(base({
    pageKind: "directory",
    ownership: { publisherMetadata: true },
    isPrimaryProgramPage: true,
  }));
  assert.equal(evaluation.authority, "third_party_unverified");
  assert.equal(evaluation.ruleId, "unverified_secondary");
});

test("secondary official tiers still require ownership, cycle, and no syndication", () => {
  assert.equal(evaluateAuthority(base({
    ownership: { bylineAffiliation: true },
    isOrganizerControlledSecondary: true,
    publishedAt: new Date("2026-09-01T00:00:00Z"),
  })).authority, "official_secondary");

  assert.equal(evaluateAuthority(base({
    ownership: { crossLinkFromPrimary: true },
    institutionalPublisher: { ownsFundsOrAdministers: true, administersProgram: true },
    publishedAt: new Date("2026-09-01T00:00:00Z"),
  })).authority, "official_secondary");

  assert.equal(evaluateAuthority(base({
    ownership: { organizerDomainAllowlist: true },
    affiliatedPartner: { explicitAdministratorRole: true },
    publishedAt: new Date("2026-09-01T00:00:00Z"),
    syndicatedCopy: true,
  })).authority, "unknown");
});

test("no official tier is granted without a declared publication date", () => {
  const evaluation = evaluateAuthority(base({
    ownership: { publisherMetadata: true },
    isPrimaryProgramPage: true,
  }));
  assert.equal(evaluation.authority, "unknown");
  assert.equal(evaluation.ruleId, "publication_not_recorded");
  assert.equal(evaluation.preconditions.publicationRecorded, false);
  assert.equal(isOfficialAuthority(evaluation.authority), false);

  // An undated rolling program still needs a declared publication date.
  assert.equal(evaluateAuthority(base({
    ownership: { publisherMetadata: true },
    isPrimaryProgramPage: true,
    currentCycle: "undated",
  })).authority, "unknown");

  // A clearly third-party page is never unknown, but a missing publication date
  // demotes it from the structured tier to unverified.
  const thirdParty = evaluateAuthority(base({
    structuredDatabase: { hasStructuredData: true, hasEditorialProcess: true },
  }));
  assert.equal(thirdParty.authority, "third_party_unverified");
  assert.equal(isOfficialAuthority(thirdParty.authority), false);
});

test("structured databases and news reports are never official", () => {
  assert.equal(evaluateAuthority(base({
    structuredDatabase: { hasStructuredData: true, hasEditorialProcess: true },
    publishedAt: new Date("2026-09-01T00:00:00Z"),
  })).authority, "third_party_structured");
  assert.equal(evaluateAuthority(base({
    newsArticle: { namedByline: true, publicationDate: true, editorialOrganization: true },
    publishedAt: new Date("2026-09-01T00:00:00Z"),
  })).authority, "third_party_structured");
  assert.equal(evaluateAuthority(base({
    newsArticle: { namedByline: true, publicationDate: true, editorialOrganization: true },
  })).authority, "third_party_unverified");
  assert.equal(isOfficialAuthority("third_party_structured"), false);
});

test("fact authority requires explicit support and a current cycle", () => {
  assert.equal(evaluateFactAuthority({
    authority: "official_primary",
    factKey: "deadline",
    factExplicitlySupported: false,
    currentCycle: true,
  }).ruleId, "fact_not_supported");

  const outOfCycle = evaluateFactAuthority({
    authority: "official_primary",
    factKey: "deadline",
    factExplicitlySupported: true,
    currentCycle: "unknown",
  });
  assert.equal(outOfCycle.authority, "unknown");
  assert.equal(outOfCycle.ruleId, "out_of_cycle");

  assert.equal(evaluateFactAuthority({
    authority: "official_primary",
    factKey: "description",
    factExplicitlySupported: true,
    currentCycle: "unknown",
  }).authority, "official_primary");

  const supported = evaluateFactAuthority({
    authority: "third_party_structured",
    factKey: "deadline",
    factExplicitlySupported: true,
    currentCycle: true,
  });
  assert.equal(supported.authority, "third_party_structured");
  assert.equal(supported.ruleId, "fact_supported_by_source");

  // Every tier keeps its own authority for an explicitly supported fact inside
  // the cycle, and loses it for a time-sensitive fact out of cycle.
  for (const tier of [
    "official_primary",
    "official_secondary",
    "third_party_structured",
    "third_party_unverified",
    "unknown",
  ]) {
    assert.equal(evaluateFactAuthority({
      authority: tier,
      factKey: "cost.amount",
      factExplicitlySupported: true,
      currentCycle: "undated",
    }).authority, tier);
    assert.equal(evaluateFactAuthority({
      authority: tier,
      factKey: "application.url",
      factExplicitlySupported: true,
      currentCycle: "unknown",
    }).authority, "unknown");
    assert.equal(evaluateFactAuthority({
      authority: tier,
      factKey: "description",
      factExplicitlySupported: false,
      currentCycle: true,
    }).authority, "unknown");
  }
});

test("current cycle detection recognises rolling programs and current years", () => {
  assert.equal(detectCurrentCycle("Applications are accepted at any time.", retrievedAt).state, "undated");
  assert.equal(detectCurrentCycle("The 2026 and 2027 editions open soon.", retrievedAt).state, true);
  assert.equal(detectCurrentCycle("The 2019 edition has closed.", retrievedAt).state, "unknown");
});

test("page kind detection does not guess an unmarked program page", () => {
  assert.equal(detectPageKind({ url: "https://example.org/program", title: "Climate Fellowship", text: "Overview" }), null);
  assert.equal(detectPageKind({ classification: "directory" }), "directory");
  assert.equal(detectPageKind({ url: "https://example.org/faq" }), "faq");
  assert.equal(detectPageKind({ url: "https://example.org/apply", text: "" }), "application_portal");
  assert.equal(detectPageKind({ url: "https://example.org/files/brochure.pdf" }), null);
  assert.equal(detectPageKind({ url: "https://example.org/documents/brochure.pdf" }), "official_pdf");
});

/**
 * P0.5.2 §5 — `undated` is a statement about how applications are received. A
 * center that offers "ongoing cancer studies", funds "rolling" proposal reviews or
 * works "year-round" has said nothing about its own closing date, and one such
 * word used to decide the cycle of the whole page.
 */
test("a schedule word outside the application process does not undate a program", () => {
  const cases = [
    "Contributing to ongoing cancer studies at Case CCC. Applications for 2027 are open until January 15, 2027.",
    "The lab runs rolling demonstrations of its equipment each 2027 summer.",
    "Faculty review grant proposals year-round, and the 2027 fellowship closes Jan. 15, 2027.",
  ];
  for (const text of cases) {
    assert.equal(detectCurrentCycle(text, retrievedAt).state, true, text);
  }
});

test("an application process that is genuinely rolling is still undated", () => {
  const cases = [
    "Admissions are rolling for the 2027 cohort.",
    "Applications are accepted on a rolling basis.",
    "We accept applications year-round for 2027.",
    "Applications are reviewed at any time.",
    "The portal is always open and there is no deadline. Apply for 2027.",
  ];
  for (const text of cases) {
    assert.equal(detectCurrentCycle(text, retrievedAt).state, "undated", text);
  }
});

/**
 * P0.5.2 §4 — the role of a page is read from its structure and its substance.
 * Every program page links to its own portal and says "Apply Now!", and that used
 * to make every one of them a portal: a role claim about a submission workflow
 * the page never was.
 */
const SURP_LIKE_TEXT = [
  "For nearly 40 years, the Department of Pharmacology has sponsored a Summer Undergraduate",
  "Research Program (SURP) designed to introduce college students to basic laboratory research.",
  "This program is dedicated to rising juniors and seniors who major in biomedical sciences.",
  "Eligibility: applicants must be enrolled as undergraduates. Applications will be accepted",
  "Nov. 1st, 2026 - Jan. 15th, 2027. Students receive a $5,000 stipend for the program.",
  "Apply Now! The application portal is maintained by the university registrar.",
].join(" ");

test("a program page that names its own apply button stays a program page", () => {
  assert.equal(detectPageKind({
    url: "https://case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program",
    title: "Summer Undergraduate Research Program (SURP)",
    text: SURP_LIKE_TEXT,
  }), "program_page", "the page describes a program, so that is what it is");
  assert.equal(detectPageKind({
    url: "https://case.edu/cancer/training-education/cansur",
    title: "Cancer-focused Summer Undergraduate Research (CanSUR)",
    text: SURP_LIKE_TEXT,
  }), "program_page");
});

test("one call to action states no workflow by itself", () => {
  assert.equal(detectPageKind({
    url: "https://example.org/fellowship", title: "Fellowship", text: "Apply Now! Visit the application portal.",
  }), null, "a page that is neither a program description nor a proven workflow is not given a role");
});

test("a genuine portal is still recognised, by its URL and by its login", () => {
  assert.equal(detectPageKind({
    url: "https://med-ed.case.edu/apply/surp", title: "SURP Application Portal", text: SURP_LIKE_TEXT,
  }), "application_portal", "the URL is the workflow, whatever the page says about the program");
  assert.equal(detectPageKind({
    url: "https://example.org/portal", title: "Applicant Login",
    text: "Log in to your account. Upload your transcripts and submit your application.",
  }), "application_portal", "a page whose whole content is the form is the portal");
});

test("program prose is a role the page earns, not one a link gives it", () => {
  assert.equal(detectPageKind({
    url: "https://example.org/news/summer-research-2027", title: "News", text: SURP_LIKE_TEXT,
  }), "news", "the surface the page sits on still decides first");
  assert.equal(detectPageKind({ classification: "directory", text: SURP_LIKE_TEXT }), "directory");
});
