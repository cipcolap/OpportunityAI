import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluatePublisherTrust,
  parseApprovedPublisherEntries,
  parsePublisherAliasEntries,
  PUBLISHER_ALIAS_ENV,
  PUBLISHER_ALIAS_POLICY_VERSION,
  PUBLISHER_TRUST_ENV,
  PUBLISHER_TRUST_POLICY_VERSION,
  readApprovedPublisherAliases,
  readApprovedPublisherEntries,
  resolvePublisherTrust,
} from "./publisher-trust.ts";
import {
  ASPET,
  LIVE_CANSUR_SITE_NAME,
  LIVE_SURP_SITE_NAME,
} from "../test/case-western-fixtures.mjs";

const ENTRIES = parseApprovedPublisherEntries("example.org=Example Foundation, uni-lab.org");

test("nothing is trusted until an operator record exists", () => {
  const decision = evaluatePublisherTrust({
    host: "example.org",
    declaredPublisher: "Example Foundation",
    entries: [],
  });
  assert.equal(decision.trusted, false);
  assert.equal(decision.ruleId, "allowlist_not_configured");
  assert.equal(decision.state, "unknown");
  assert.equal(PUBLISHER_TRUST_POLICY_VERSION, "publisher-trust-v1");
});

test("an approved exact host bound to its declared organizer is verified", () => {
  const decision = evaluatePublisherTrust({
    host: "example.org",
    declaredPublisher: "Example Foundation",
    entries: ENTRIES,
  });
  assert.equal(decision.trusted, true);
  assert.equal(decision.state, "verified");
  assert.equal(decision.ruleId, "approved_publisher_domain");
  assert.equal(decision.host, "example.org");
});

test("approval is for one exact host: a subdomain never inherits it, in either direction", () => {
  for (const host of ["sub.example.org", "www2.example.org", "example.org.evil.net", "notexample.org"]) {
    const decision = evaluatePublisherTrust({ host, declaredPublisher: "Example Foundation", entries: ENTRIES });
    assert.equal(decision.trusted, false, host);
    assert.equal(decision.ruleId, "no_approved_publisher_record", host);
    assert.equal(decision.state, "unknown", host);
  }
  const onlySub = parseApprovedPublisherEntries("lab.example.org");
  assert.equal(evaluatePublisherTrust({ host: "example.org", entries: onlySub }).trusted, false,
    "and an approved subdomain does not approve its parent");
});

test("host spelling is normalized, so www and case cannot dodge or fake a record", () => {
  for (const host of ["www.example.org", "EXAMPLE.ORG", " example.org ", "example.org."]) {
    assert.equal(evaluatePublisherTrust({
      host,
      declaredPublisher: "Example Foundation",
      entries: ENTRIES,
    }).trusted, true, JSON.stringify(host));
  }
  const anyPublisher = parseApprovedPublisherEntries("press.example.com");
  assert.equal(evaluatePublisherTrust({ host: "www.press.example.com", entries: anyPublisher }).trusted, true,
    "a host-only record applies to whatever publisher the page binds to it");
});

test("an entry that names an organizer rejects a page that declares another or none", () => {
  const mismatch = evaluatePublisherTrust({
    host: "example.org",
    declaredPublisher: "Copycat Collective",
    entries: ENTRIES,
  });
  assert.equal(mismatch.trusted, false);
  assert.equal(mismatch.ruleId, "approved_publisher_organizer_mismatch");
  assert.equal(mismatch.state, "ambiguous", "the record and the page disagree, so neither can win");

  const undeclared = evaluatePublisherTrust({ host: "example.org", declaredPublisher: null, entries: ENTRIES });
  assert.equal(undeclared.trusted, false);
  assert.equal(undeclared.ruleId, "approved_publisher_organizer_undeclared");
  assert.equal(undeclared.state, "ambiguous");

  assert.equal(evaluatePublisherTrust({
    host: "example.org",
    declaredPublisher: "  Example   Foundation  ",
    entries: ENTRIES,
  }).trusted, true, "spacing, case and punctuation alone do not break a match");
});

test("a page with no readable host cannot be checked at all", () => {
  const decision = evaluatePublisherTrust({ host: null, declaredPublisher: "Example Foundation", entries: ENTRIES });
  assert.equal(decision.trusted, false);
  assert.equal(decision.ruleId, "publisher_host_unreadable");
  assert.equal(decision.host, null);
});

test("a malformed approval can only approve less, never more", () => {
  const cases = [
    "*.example.org",
    "https://example.org",
    "example.org/path",
    "example.org:8443",
    "user:pass@example.org",
    "ex_ample.org",
    "198.51.100.7",
    "",
    "   ",
    ",,,",
  ];
  for (const value of cases) {
    assert.deepEqual(parseApprovedPublisherEntries(value), [], JSON.stringify(value));
  }
  assert.deepEqual(parseApprovedPublisherEntries("example.org="), [{ host: "example.org", organizerKey: null }],
    "an empty organizer half simply means the host-only record");
  const mixed = parseApprovedPublisherEntries("*.evil.com, example.org, lab.example.org=Example Foundation");
  assert.deepEqual(mixed, [
    { host: "example.org", organizerKey: null },
    { host: "lab.example.org", organizerKey: "example foundation" },
  ], "only the well-formed records survive");
  assert.deepEqual(parseApprovedPublisherEntries("example.org, EXAMPLE.ORG"), [{ host: "example.org", organizerKey: null }],
    "and a repeated host is recorded once");
});

test("the operator list is read from the environment it is configured in", () => {
  assert.deepEqual(readApprovedPublisherEntries({}), []);
  assert.equal(readApprovedPublisherEntries({ [PUBLISHER_TRUST_ENV]: "  example.org " })[0].host, "example.org");
  assert.deepEqual(readApprovedPublisherEntries({ [PUBLISHER_TRUST_ENV]: "" }), []);

  const previous = process.env[PUBLISHER_TRUST_ENV];
  delete process.env[PUBLISHER_TRUST_ENV];
  assert.equal(resolvePublisherTrust({ host: "example.org", declaredPublisher: "Example Foundation" }).trusted, false,
    "a default deployment trusts nothing");
  process.env[PUBLISHER_TRUST_ENV] = "example.org=Example Foundation";
  assert.equal(resolvePublisherTrust({ host: "example.org", declaredPublisher: "Example Foundation" }).trusted, true);
  assert.equal(resolvePublisherTrust({ host: "other.org", declaredPublisher: "Example Foundation" }).trusted, false);
  if (previous === undefined) delete process.env[PUBLISHER_TRUST_ENV];
  else process.env[PUBLISHER_TRUST_ENV] = previous;
});

/** The record the operator approved on 2026-11-04, in the shipped configuration format. */
const AAMC_APPROVAL = "students-residents.aamc.org=Association of American Medical Colleges";
const AAMC_ORGANIZER = "Association of American Medical Colleges";
const AAMC_ENTRIES = parseApprovedPublisherEntries(AAMC_APPROVAL);

test("the approved AAMC record is one exact host bound to one organizer", () => {
  assert.deepEqual(AAMC_ENTRIES, [{
    host: "students-residents.aamc.org",
    organizerKey: "association of american medical colleges",
  }], "one record, no wildcard, no parent domain");

  const own = evaluatePublisherTrust({
    host: "students-residents.aamc.org",
    declaredPublisher: AAMC_ORGANIZER,
    entries: AAMC_ENTRIES,
  });
  assert.equal(own.trusted, true);
  assert.equal(own.ruleId, "approved_publisher_domain");
  assert.equal(own.state, "verified");
});

test("nothing an AAMC page links to, and no neighbouring host, gains trust", () => {
  const unapproved = [
    "aamc.org",
    "www.aamc.org",
    "services.aamc.org",
    "malone.aamc.org",
    "students-residents.aamc.org.evil.net",
    "einstein.yu.edu",
    "www.bcm.edu",
    "harvard.edu",
  ];
  for (const host of unapproved) {
    const decision = evaluatePublisherTrust({
      host, declaredPublisher: AAMC_ORGANIZER, entries: AAMC_ENTRIES,
    });
    assert.equal(decision.trusted, false, host);
    assert.equal(decision.ruleId, "no_approved_publisher_record", host);
    assert.equal(decision.state, "unknown", host);
  }

  const misbound = evaluatePublisherTrust({
    host: "students-residents.aamc.org",
    declaredPublisher: "Albert Einstein College of Medicine",
    entries: AAMC_ENTRIES,
  });
  assert.equal(misbound.trusted, false,
    "a page on the approved host that binds a different organizer is not the organizer's own site");
  assert.equal(misbound.ruleId, "approved_publisher_organizer_mismatch");

  const undeclared = evaluatePublisherTrust({
    host: "students-residents.aamc.org", declaredPublisher: null, entries: AAMC_ENTRIES,
  });
  assert.equal(undeclared.ruleId, "approved_publisher_organizer_undeclared");

  assert.equal(evaluatePublisherTrust({
    host: "www.students-residents.aamc.org", declaredPublisher: AAMC_ORGANIZER, entries: AAMC_ENTRIES,
  }).trusted, true, "`www.` is stripped before matching, the same normalization every record goes through");
});

/** The record the operator approved on 2026-11-04 for the university's own host. */
const CWRU_APPROVAL = "case.edu=Case Western Reserve University";
const CWRU_ORGANIZER = "Case Western Reserve University";
const CWRU_ENTRIES = parseApprovedPublisherEntries(CWRU_APPROVAL);
const BOTH_APPROVALS = `${AAMC_APPROVAL},${CWRU_APPROVAL}`;

test("the approved Case Western record is one exact host bound to one organizer", () => {
  assert.deepEqual(CWRU_ENTRIES, [{
    host: "case.edu",
    organizerKey: "case western reserve university",
  }], "one record, no wildcard, no subdomain list");

  const own = evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: CWRU_ORGANIZER, entries: CWRU_ENTRIES,
  });
  assert.equal(own.trusted, true);
  assert.equal(own.ruleId, "approved_publisher_domain");
  assert.equal(own.state, "verified");

  const shipped = parseApprovedPublisherEntries(BOTH_APPROVALS);
  assert.equal(shipped.length, 2, "the shipped list carries both operator records, neither merged");
  for (const [host, organizer] of [
    ["students-residents.aamc.org", AAMC_ORGANIZER],
    ["case.edu", CWRU_ORGANIZER],
  ]) {
    assert.equal(evaluatePublisherTrust({ host, declaredPublisher: organizer, entries: shipped }).trusted, true, host);
  }
  assert.equal(evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: AAMC_ORGANIZER, entries: shipped,
  }).ruleId, "approved_publisher_organizer_mismatch",
  "an approval for one organizer never answers for another on the same host");
});

test("no Case Western subdomain, portal or partner institution gains trust", () => {
  const unapproved = [
    "med-ed.case.edu",
    "cwc.case.edu",
    "som.case.edu",
    "case.edu.evil.net",
    "notcase.edu",
    "cwru.edu",
    "cwru.infoready4.com",
    "infoready4.com",
    "aamc.org",
    "hrhea.org",
    "cornell.edu",
  ];
  for (const host of unapproved) {
    const decision = evaluatePublisherTrust({
      host, declaredPublisher: CWRU_ORGANIZER, entries: CWRU_ENTRIES,
    });
    assert.equal(decision.trusted, false, host);
    assert.equal(decision.ruleId, "no_approved_publisher_record", host);
    assert.equal(decision.state, "unknown", host);
  }

  assert.equal(evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: "Case Comprehensive Cancer Center", entries: CWRU_ENTRIES,
  }).ruleId, "approved_publisher_organizer_mismatch",
  "an affiliated center named on the page is not the approved organizer");
  assert.equal(evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: "American Society for Pharmacology and Experimental Therapeutics",
    entries: CWRU_ENTRIES,
  }).ruleId, "approved_publisher_organizer_mismatch",
  "a program's sponsor never becomes its publisher through this record");
  assert.equal(evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: null, entries: CWRU_ENTRIES,
  }).ruleId, "approved_publisher_organizer_undeclared",
  "the approved host still publishes nothing when the page declares no publisher to bind");
});

test("www.case.edu is the same record as case.edu, and that aliasing stops there", () => {
  // Documented behavior of `normalizeHostname`, which strips one leading `www.`
  // before comparing: `www.case.edu` and `case.edu` are the same site and share
  // the operator's record. Every other subdomain is its own hostname and matches
  // nothing, so this is the one intentional exception to exact-host matching.
  for (const host of ["www.case.edu", "WWW.CASE.EDU", " case.edu ", "case.edu."]) {
    const decision = evaluatePublisherTrust({
      host, declaredPublisher: CWRU_ORGANIZER, entries: CWRU_ENTRIES,
    });
    assert.equal(decision.trusted, true, JSON.stringify(host));
    assert.equal(decision.host, "case.edu", `${JSON.stringify(host)} resolves to the approved record itself`);
  }
  for (const host of ["www.med-ed.case.edu", "wwww.case.edu", "www2.case.edu", "case.edu.www.evil.net"]) {
    assert.equal(evaluatePublisherTrust({
      host, declaredPublisher: CWRU_ORGANIZER, entries: CWRU_ENTRIES,
    }).trusted, false, `${host} is not the approved host under a different spelling`);
  }
  const subdomainRecord = parseApprovedPublisherEntries("www.case.edu=Case Western Reserve University");
  assert.deepEqual(subdomainRecord, CWRU_ENTRIES,
    "a `www.`-prefixed record parses to the same normalized host, so it cannot smuggle in a second record");
});

/**
 * P0.5.1 §2 — the two publisher strings the live Case Western pages actually
 * declare, and the shape they declare them in: a CMS breadcrumb that ends with
 * the university. The operator approved one organization, so a unit named in
 * front of it is a different declared publisher, and the rule has to refuse in
 * both directions — a department cannot borrow the approval, and a copycat
 * cannot earn it by writing the approved name into the tail of its own string.
 */
test("a breadcrumb that ends with the approved organizer is still not the approved organizer", () => {
  for (const declared of [LIVE_SURP_SITE_NAME, LIVE_CANSUR_SITE_NAME]) {
    const decision = evaluatePublisherTrust({
      host: "case.edu", declaredPublisher: declared, entries: CWRU_ENTRIES,
    });
    assert.equal(decision.trusted, false, declared);
    assert.equal(decision.ruleId, "approved_publisher_organizer_mismatch", declared);
    assert.equal(decision.state, "ambiguous",
      `${declared}: the host is approved and the publisher is not, which is an operator question, not a fetch error`);
    assert.equal(decision.entry, null, "and no partial match leaves a record attached to the decision");
  }

  assert.equal(evaluatePublisherTrust({
    host: "case.edu",
    declaredPublisher: "Institute of Made-Up Science | School of Medicine | Case Western Reserve University",
    entries: CWRU_ENTRIES,
  }).trusted, false, "writing the approved name into a breadcrumb tail borrows nothing");
  assert.equal(evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: "Case Western Reserve", entries: CWRU_ENTRIES,
  }).trusted, false, "and a shorter name that starts like the approved one is not it either");
  assert.equal(evaluatePublisherTrust({
    host: "case.edu", declaredPublisher: CWRU_ORGANIZER, entries: CWRU_ENTRIES,
  }).trusted, true, "the university naming itself, and nothing in front of it, is the only string this record answers for");
});

/**
 * P0.5.2 §1 — the one publisher alias the operator granted on 2026-11-05: the
 * Department of Pharmacology's own publications on the exact host `case.edu`,
 * resolving to the organizer the host record already names. An alias narrows that
 * record to one exact publisher string; it approves no host, no subdomain, no
 * other unit, no sponsor and no partner institution.
 */
const SURP_ALIAS = {
  host: "case.edu",
  declaredPublisher: LIVE_SURP_SITE_NAME,
  canonicalOrganizer: CWRU_ORGANIZER,
  scope: "Publications of the Department of Pharmacology on case.edu",
  policyVersion: PUBLISHER_ALIAS_POLICY_VERSION,
};
const ALIASES = [SURP_ALIAS];
const aliased = (host, declaredPublisher) => evaluatePublisherTrust({
  host, declaredPublisher, entries: CWRU_ENTRIES, aliases: ALIASES,
});

test("1. the exact approved alias for the exact approved host is trusted", () => {
  const decision = aliased("case.edu", LIVE_SURP_SITE_NAME);
  assert.equal(decision.trusted, true);
  assert.equal(decision.state, "verified");
  assert.equal(decision.ruleId, "approved_publisher_alias");
  assert.equal(decision.entry.host, "case.edu", "the host record still decided that the host is approved");
  assert.deepEqual(decision.alias, SURP_ALIAS, "and the alias record itself stays attached for the audit");

  assert.equal(aliased("case.edu", `  ${LIVE_SURP_SITE_NAME.toLowerCase()} `).trusted, true,
    "spacing and case alone do not break the binding, the same normalization a host record uses");
});

test("2. the organizer the host record names stays approved with an alias configured", () => {
  const decision = aliased("case.edu", CWRU_ORGANIZER);
  assert.equal(decision.trusted, true);
  assert.equal(decision.ruleId, "approved_publisher_domain", "the host record answers for it directly");
  assert.equal(decision.alias, null, "and no alias is borrowed when none is needed");
});

test("3. no other Case Western unit is approved by an alias written for one of them", () => {
  for (const declared of [
    "Optometry | School of Medicine | Case Western Reserve University",
    "Institute of Made-Up Science | School of Medicine | Case Western Reserve University",
    "Paediatrics | School of Medicine",
    "Pharmacology",
    "School of Medicine | Case Western Reserve University",
    "Pharmacology | School of Medicine | Case Western Reserve Universit",
    "Pharmacology | School of Medicine | Case Western Reserve University | Extraneous Tail",
  ]) {
    const decision = aliased("case.edu", declared);
    assert.equal(decision.trusted, false, declared);
    assert.equal(decision.ruleId, "approved_publisher_organizer_mismatch", declared);
    assert.equal(decision.alias, null, `${declared}: no partial match leaves a record attached`);
  }
});

test("4. a sponsor, a partner or any other publisher on the approved host stays untrusted", () => {
  for (const declared of [
    ASPET,
    "American Society for Pharmacology and Experimental Therapeutics | Case Western Reserve University",
    "Association of American Medical Colleges",
    "Example Foundation",
    "Cleveland Clinic",
    "University Hospitals Seidman Cancer Center",
    null,
  ]) {
    const decision = aliased("case.edu", declared);
    assert.equal(decision.trusted, false, JSON.stringify(declared));
    assert.equal(decision.alias, null, JSON.stringify(declared));
    assert.equal(
      decision.ruleId,
      declared === null ? "approved_publisher_organizer_undeclared" : "approved_publisher_organizer_mismatch",
      JSON.stringify(declared),
    );
  }
});

test("5. CanSUR and the cancer center are not approved by the pharmacology alias", () => {
  for (const declared of [
    LIVE_CANSUR_SITE_NAME,
    "Case Comprehensive Cancer Center",
    "Case Comprehensive Cancer Center | School of Medicine",
  ]) {
    const decision = aliased("case.edu", declared);
    assert.equal(decision.trusted, false, declared);
    assert.equal(decision.ruleId, "approved_publisher_organizer_mismatch", declared);
    assert.equal(decision.state, "ambiguous", `${declared}: a consortium centre is an operator question, not a fetch error`);
    assert.equal(decision.alias, null, declared);
  }
});

test("6. the same publisher string on any other host is still an unapproved host", () => {
  for (const host of [
    "pharmacology.case.edu",
    "case.edu.evil.net",
    "cwrupharmacology.org",
    "pharmacology.org",
    "aamc.org",
    "students-residents.aamc.org",
    "localhost",
  ]) {
    const decision = evaluatePublisherTrust({
      host, declaredPublisher: LIVE_SURP_SITE_NAME, entries: CWRU_ENTRIES, aliases: ALIASES,
    });
    assert.equal(decision.trusted, false, host);
    assert.equal(decision.ruleId, "no_approved_publisher_record", host);
    assert.equal(decision.state, "unknown", host);
    assert.equal(decision.alias, null, `${host}: an alias never carries a host that has no record`);
  }
});

test("7. neither a parent nor a sibling subdomain gains the alias", () => {
  for (const host of [
    "medicine.case.edu",
    "som.case.edu",
    "med-ed.case.edu",
    "www.medicine.case.edu",
    "pharmacology.case.edu",
    "case.education",
    "notcase.edu",
    "edu",
  ]) {
    const decision = evaluatePublisherTrust({
      host, declaredPublisher: LIVE_SURP_SITE_NAME, entries: CWRU_ENTRIES, aliases: ALIASES,
    });
    assert.equal(decision.trusted, false, host);
    assert.equal(decision.ruleId, "no_approved_publisher_record", host);
    assert.equal(decision.alias, null, host);
  }
  assert.equal(aliased("case.edu", LIVE_SURP_SITE_NAME).trusted, true, "the approved host itself, and only it");
  assert.deepEqual(parseApprovedPublisherEntries("pharmacology.case.edu=Pharmacology"), [
    { host: "pharmacology.case.edu", organizerKey: "pharmacology" },
  ], "a subdomain would need its own operator record, which none exists");
});

test("an alias narrows its host record and can never widen it", () => {
  assert.equal(evaluatePublisherTrust({
    host: "case.edu",
    declaredPublisher: LIVE_SURP_SITE_NAME,
    entries: CWRU_ENTRIES,
    aliases: [{ ...SURP_ALIAS, canonicalOrganizer: "Some Other University" }],
  }).trusted, false, "an alias for a different organizer than the host record names approves nothing");

  assert.equal(evaluatePublisherTrust({
    host: "case.edu",
    declaredPublisher: LIVE_SURP_SITE_NAME,
    entries: parseApprovedPublisherEntries("students-residents.aamc.org=Association of American Medical Colleges"),
    aliases: ALIASES,
  }).ruleId, "no_approved_publisher_record", "with the Case host record removed the alias alone decides nothing");

  assert.equal(evaluatePublisherTrust({
    host: "case.edu",
    declaredPublisher: LIVE_SURP_SITE_NAME,
    entries: [],
    aliases: ALIASES,
  }).ruleId, "allowlist_not_configured", "and an empty host list trusts nothing, aliases or no aliases");

  assert.equal(evaluatePublisherTrust({
    host: "case.edu",
    declaredPublisher: "Something Else",
    entries: parseApprovedPublisherEntries("case.edu"),
    aliases: ALIASES,
  }).ruleId, "approved_publisher_domain", "a host-only record needs no alias to be honoured");
});

test("a malformed alias list approves nothing, while a well-formed one survives normalization", () => {
  for (const value of [
    "",
    "   ",
    "not json",
    JSON.stringify({ host: "case.edu" }),
    JSON.stringify([]),
    JSON.stringify([null, "case.edu", 7, { host: "case.edu" }]),
    JSON.stringify([{ host: "case.edu", declaredPublisher: "   ", canonicalOrganizer: CWRU_ORGANIZER }]),
    JSON.stringify([{ host: "*.case.edu", declaredPublisher: LIVE_SURP_SITE_NAME, canonicalOrganizer: CWRU_ORGANIZER }]),
    JSON.stringify([{ host: "https://case.edu/path", declaredPublisher: LIVE_SURP_SITE_NAME, canonicalOrganizer: CWRU_ORGANIZER }]),
    JSON.stringify([{ host: "case.edu:443", declaredPublisher: LIVE_SURP_SITE_NAME, canonicalOrganizer: CWRU_ORGANIZER }]),
    JSON.stringify([{ host: "edu", declaredPublisher: LIVE_SURP_SITE_NAME, canonicalOrganizer: CWRU_ORGANIZER }]),
    JSON.stringify([{ host: "case.edu", declaredPublisher: LIVE_SURP_SITE_NAME, canonicalOrganizer: "=" }]),
  ]) {
    assert.deepEqual(parsePublisherAliasEntries(value), [], JSON.stringify(value));
  }

  const parsed = parsePublisherAliasEntries(
    JSON.stringify([SURP_ALIAS, { ...SURP_ALIAS, scope: "a repeat of the same binding" },
      { host: "WWW.CASE.EDU", declaredPublisher: "  Optometry | School of Medicine  ", canonicalOrganizer: "Optometry" }]),
  );
  assert.equal(parsed.length, 2, "a duplicate binding is recorded once and a different unit is its own record");
  assert.equal(parsed[0].host, "case.edu");
  assert.equal(parsed[0].declaredPublisher, LIVE_SURP_SITE_NAME, "the publisher string is kept as the operator wrote it");
  assert.equal(parsed[0].policyVersion, PUBLISHER_ALIAS_POLICY_VERSION);
  assert.equal(readApprovedPublisherAliases({}).length, 0);
  assert.deepEqual(readApprovedPublisherAliases({ [PUBLISHER_ALIAS_ENV]: JSON.stringify([SURP_ALIAS]) }), [
    { ...SURP_ALIAS, policyVersion: PUBLISHER_ALIAS_POLICY_VERSION },
  ]);
});

test("the alias is read from the environment the operator configures it in", () => {
  const previousDomains = process.env[PUBLISHER_TRUST_ENV];
  const previousAliases = process.env[PUBLISHER_ALIAS_ENV];
  try {
    process.env[PUBLISHER_TRUST_ENV] = CWRU_APPROVAL;
    delete process.env[PUBLISHER_ALIAS_ENV];
    assert.equal(resolvePublisherTrust({ host: "case.edu", declaredPublisher: LIVE_SURP_SITE_NAME }).trusted, false,
      "without an alias record the department still borrows nothing");
    process.env[PUBLISHER_ALIAS_ENV] = JSON.stringify([SURP_ALIAS]);
    const decision = resolvePublisherTrust({ host: "case.edu", declaredPublisher: LIVE_SURP_SITE_NAME });
    assert.equal(decision.trusted, true, "the same process env carries both halves of the operator's decision");
    assert.equal(decision.ruleId, "approved_publisher_alias");
    assert.equal(resolvePublisherTrust({
      host: "case.edu", declaredPublisher: LIVE_CANSUR_SITE_NAME,
    }).trusted, false, "and the centre on the same host is still refused");
    process.env[PUBLISHER_ALIAS_ENV] = "{ not json";
    assert.equal(resolvePublisherTrust({ host: "case.edu", declaredPublisher: LIVE_SURP_SITE_NAME }).trusted, false,
      "a value that does not parse approves nothing");
  } finally {
    if (previousDomains === undefined) delete process.env[PUBLISHER_TRUST_ENV];
    else process.env[PUBLISHER_TRUST_ENV] = previousDomains;
    if (previousAliases === undefined) delete process.env[PUBLISHER_ALIAS_ENV];
    else process.env[PUBLISHER_ALIAS_ENV] = previousAliases;
  }
});
