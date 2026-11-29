import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  evaluateOperatorOwnership,
  exactPageUrl,
  OPERATOR_OWNERSHIP_ENV,
  OPERATOR_OWNERSHIP_POLICY_VERSION,
  OPERATOR_OWNERSHIP_RULE_ID,
  operatorOwnershipAudit,
  parseOperatorOwnershipEntries,
  readOperatorOwnershipEntries,
  resolveOperatorOwnership,
} from "./operator-ownership.ts";
import {
  evaluatePublisherTrust,
  parseApprovedPublisherEntries,
  parsePublisherAliasEntries,
} from "./publisher-trust.ts";
import {
  deriveOfficialRoleClaims,
  deriveOwnershipSignals,
  EMPTY_PAGE_PUBLICATION_SIGNALS,
  evaluateSourcePublication,
} from "./publication.ts";
import { evaluateAuthority, evaluateFactAuthority, hasPageLevelOwnership } from "./authority.ts";
import {
  ASPET,
  CWRU_ALIAS_LIST,
  CWRU_APPROVAL,
  CWRU_HOST,
  CWRU_ORGANIZER,
  CWRU_OWNERSHIP_LIST,
  CWRU_SURP_OWNERSHIP,
  LIVE_CANSUR_SITE_NAME,
  LIVE_CANSUR_URL,
  LIVE_SURP_SITE_NAME,
  LIVE_SURP_URL,
} from "../test/case-western-fixtures.mjs";

/**
 * P0.5.3 §2 — the operator's ownership confirmation, exercised on the one record
 * the brief actually grants. Every refusal is asserted by its own rule id, so a
 * later change that widens the match shows up as a named rule going missing
 * rather than as a page quietly becoming public.
 */
const HOST_ENTRIES = parseApprovedPublisherEntries(CWRU_APPROVAL);
const ALIASES = parsePublisherAliasEntries(CWRU_ALIAS_LIST);
const ENTRIES = parseOperatorOwnershipEntries(CWRU_OWNERSHIP_LIST);
const TRUSTED = evaluatePublisherTrust({
  host: CWRU_HOST,
  declaredPublisher: LIVE_SURP_SITE_NAME,
  entries: HOST_ENTRIES,
  aliases: ALIASES,
});
const SURP_PATH = new URL(LIVE_SURP_URL).pathname;

function confirm(overrides = {}) {
  return evaluateOperatorOwnership({
    host: CWRU_HOST,
    canonicalUrl: LIVE_SURP_URL,
    declaredPublisher: LIVE_SURP_SITE_NAME,
    trust: TRUSTED,
    entries: ENTRIES,
    ...overrides,
  });
}

/** The signals the live SURP page served: a publisher and a canonical link, no host-bound identity. */
function surpSignals(overrides = {}) {
  return {
    ...EMPTY_PAGE_PUBLICATION_SIGNALS,
    host: CWRU_HOST,
    declaredPublisher: LIVE_SURP_SITE_NAME,
    selfCanonical: true,
    selfReferentialIdentity: false,
    legalEntityDeclared: true,
    publishedAt: new Date("2026-10-26T20:35:55Z"),
    publishedAtOrigin: "article_meta",
    ...overrides,
  };
}

const PUBLISHED_AT = new Date("2026-10-26T20:35:55Z");
const RETRIEVED_AT = new Date("2026-11-06T09:00:00Z");

test("the one configured confirmation parses and confirms exactly the page it names", () => {
  assert.equal(ENTRIES.length, 1);
  assert.deepEqual(ENTRIES[0], {
    host: CWRU_HOST,
    canonicalUrl: LIVE_SURP_URL,
    declaredPublisher: LIVE_SURP_SITE_NAME,
    canonicalOrganizer: CWRU_ORGANIZER,
    scope: CWRU_SURP_OWNERSHIP.scope,
    rationale: CWRU_SURP_OWNERSHIP.rationale,
    appliedAt: "2026-11-06T00:00:00.000Z",
    approvalSource: CWRU_SURP_OWNERSHIP.approvalSource,
    policyVersion: OPERATOR_OWNERSHIP_POLICY_VERSION,
  });
  assert.deepEqual(readOperatorOwnershipEntries({ [OPERATOR_OWNERSHIP_ENV]: CWRU_OWNERSHIP_LIST }), ENTRIES);
  assert.deepEqual(readOperatorOwnershipEntries({}), []);

  const decision = confirm();
  assert.equal(decision.confirmed, true);
  assert.equal(decision.ruleId, OPERATOR_OWNERSHIP_RULE_ID);
  assert.equal(decision.ruleId, "operator_approved_publisher_alias");
  assert.equal(decision.policyVersion, OPERATOR_OWNERSHIP_POLICY_VERSION);
  assert.equal(decision.entry, ENTRIES[0]);
  assert.equal(decision.host, CWRU_HOST);
  assert.equal(decision.canonicalUrl, LIVE_SURP_URL);
  assert.equal(decision.declaredPublisher, LIVE_SURP_SITE_NAME);
  assert.ok(decision.reason.length > 40);

  const resolved = resolveOperatorOwnership({
    host: CWRU_HOST,
    canonicalUrl: LIVE_SURP_URL,
    declaredPublisher: LIVE_SURP_SITE_NAME,
    trust: TRUSTED,
    env: { [OPERATOR_OWNERSHIP_ENV]: CWRU_OWNERSHIP_LIST },
  });
  assert.equal(resolved.confirmed, true);
  assert.equal(resolveOperatorOwnership({
    host: CWRU_HOST, canonicalUrl: LIVE_SURP_URL, declaredPublisher: LIVE_SURP_SITE_NAME, trust: TRUSTED, env: {},
  }).ruleId, "operator_ownership_not_configured");
});

test("a structured page can be confirmed for publication without HTML discovery", () => {
  const [entry] = parseOperatorOwnershipEntries(JSON.stringify([{
    ...CWRU_SURP_OWNERSHIP,
    discoverable: false,
  }]));
  assert.equal(entry.discoverable, false);
  assert.equal(ENTRIES[0].discoverable, undefined);
});

test("a record missing any part of its own account is dropped rather than trusted", () => {
  for (const field of ["host", "canonicalUrl", "declaredPublisher", "canonicalOrganizer", "scope", "rationale", "appliedAt", "approvalSource"]) {
    const { [field]: _omitted, ...rest } = CWRU_SURP_OWNERSHIP;
    assert.deepEqual(parseOperatorOwnershipEntries(JSON.stringify([rest])), [], `${field} is required`);
    assert.deepEqual(parseOperatorOwnershipEntries(JSON.stringify([{ ...CWRU_SURP_OWNERSHIP, [field]: "   " }])), [], `${field} must be non-empty`);
  }
  for (const appliedAt of ["not-a-date", "", "2026-13-45", 1762387200]) {
    assert.deepEqual(parseOperatorOwnershipEntries(JSON.stringify([{ ...CWRU_SURP_OWNERSHIP, appliedAt }])), [], `appliedAt ${appliedAt}`);
  }
  assert.deepEqual(parseOperatorOwnershipEntries(JSON.stringify([CWRU_SURP_OWNERSHIP, CWRU_SURP_OWNERSHIP])), ENTRIES,
    "the same page twice is one record");
});

test("no wildcard, pattern, origin-only or cross-host record survives parsing", () => {
  const invalid = [
    { host: "*.case.edu" },
    { host: "case.edu/*" },
    { host: "https://case.edu" },
    { host: "case" },
    { canonicalUrl: "https://case.edu/medicine/*" },
    { canonicalUrl: "https://case.edu/" },
    { canonicalUrl: "https://case.edu" },
    { canonicalUrl: "https://medicine.case.edu/medicine/pharmacology/education-training/summer-undergraduate-research-program" },
    { canonicalUrl: "ftp://case.edu/medicine/pharmacology" },
    { canonicalUrl: "/medicine/pharmacology/education-training/summer-undergraduate-research-program" },
    { canonicalUrl: "https://user:pass@case.edu/medicine/pharmacology" },
    { declaredPublisher: "Pharmacology*" },
    { declaredPublisher: "*Case Western Reserve University" },
    { canonicalOrganizer: "Case Western*" },
  ];
  for (const override of invalid) {
    assert.deepEqual(parseOperatorOwnershipEntries(JSON.stringify([{ ...CWRU_SURP_OWNERSHIP, ...override }])), [],
      JSON.stringify(override));
  }
  for (const value of [null, undefined, "", "   ", "{", "[]", "{}", "\"x\"", "[1]", "[null]", "not json"]) {
    assert.deepEqual(parseOperatorOwnershipEntries(value), [], String(value));
  }
});

test("the page URL is compared literally: a hash or trailing slash is the same page, anything else is not", () => {
  assert.equal(exactPageUrl(`${LIVE_SURP_URL}#apply`), LIVE_SURP_URL);
  assert.equal(exactPageUrl(`${LIVE_SURP_URL}/`), LIVE_SURP_URL);
  assert.equal(exactPageUrl(`https://CASE.EDU${SURP_PATH}`), LIVE_SURP_URL);
  assert.equal(exactPageUrl("https://case.edu/p?b=2&a=1"), "https://case.edu/p?a=1&b=2");
  assert.equal(exactPageUrl(`https://www.case.edu${SURP_PATH}`), `https://www.case.edu${SURP_PATH}`);
  assert.notEqual(exactPageUrl(`https://www.case.edu${SURP_PATH}`), LIVE_SURP_URL);
  assert.equal(exactPageUrl("https://case.edu:8443/p"), "https://case.edu:8443/p");
  for (const value of [null, "", SURP_PATH, "javascript:alert(1)", "https://user:pass@case.edu/p"]) {
    assert.equal(exactPageUrl(value), null, String(value));
  }
  assert.equal(confirm().confirmed, true);
  assert.equal(confirm({ canonicalUrl: `${LIVE_SURP_URL}#apply` }).confirmed, true);
  assert.equal(confirm({ canonicalUrl: `${LIVE_SURP_URL}/` }).confirmed, true);
  assert.equal(confirm({ canonicalUrl: `${LIVE_SURP_URL}?utm_source=newsletter` }).ruleId, "operator_ownership_url_mismatch",
    "this record keeps the query string: a different URL is a different page");
});

test("another page on the same approved host is not the confirmed page", () => {
  for (const canonicalUrl of [
    LIVE_CANSUR_URL,
    `${LIVE_SURP_URL}/apply`,
    "https://case.edu/medicine/pharmacology/education-training",
    "https://case.edu/medicine/pharmacology",
    `https://case.edu${SURP_PATH.toUpperCase()}`,
    `https://case.edu/other${SURP_PATH}`,
  ]) {
    const decision = confirm({ canonicalUrl });
    assert.equal(decision.confirmed, false, canonicalUrl);
    assert.equal(decision.ruleId, "operator_ownership_url_mismatch", canonicalUrl);
    assert.equal(decision.entry, null, "a refused page carries no record into the audit");
  }
});

test("another host, a subdomain and a www redirect all get nothing", () => {
  const cases = [
    ["example.org", `https://example.org${SURP_PATH}`, "operator_ownership_host_mismatch"],
    ["medicine.case.edu", `https://medicine.case.edu${SURP_PATH}`, "operator_ownership_host_mismatch"],
    ["cancer.case.edu", `https://cancer.case.edu${SURP_PATH}`, "operator_ownership_host_mismatch"],
    ["case.edu.example.org", `https://case.edu.example.org${SURP_PATH}`, "operator_ownership_host_mismatch"],
    ["www.case.edu", `https://www.case.edu${SURP_PATH}`, "operator_ownership_url_mismatch"],
    [CWRU_HOST, `https://www.case.edu${SURP_PATH}`, "operator_ownership_url_mismatch"],
    [null, LIVE_SURP_URL, "operator_ownership_host_mismatch"],
    [CWRU_HOST, null, "operator_ownership_host_mismatch"],
  ];
  for (const [host, canonicalUrl, ruleId] of cases) {
    const decision = confirm({ host, canonicalUrl });
    assert.equal(decision.confirmed, false, `${host} ${canonicalUrl}`);
    assert.equal(decision.ruleId, ruleId, `${host} ${canonicalUrl}`);
  }
});

test("another publisher on the same page is not the confirmed publisher", () => {
  for (const declaredPublisher of [
    LIVE_CANSUR_SITE_NAME,
    ASPET,
    CWRU_ORGANIZER,
    "Department of Pharmacology",
    `Something Else | ${LIVE_SURP_SITE_NAME}`,
    `${LIVE_SURP_SITE_NAME} | Something Else`,
    null,
    "",
  ]) {
    const decision = confirm({ declaredPublisher });
    assert.equal(decision.confirmed, false, String(declaredPublisher));
    assert.equal(decision.ruleId, "operator_ownership_publisher_mismatch", String(declaredPublisher));
  }
  assert.equal(confirm({ declaredPublisher: `  ${LIVE_SURP_SITE_NAME.toLowerCase()}  ` }).confirmed, true,
    "the shipped whole-string normalization applies; a suffix or substring rule does not");
});

test("the confirmation never stands in for publisher trust or for the host record's organizer", () => {
  const withoutAlias = evaluatePublisherTrust({
    host: CWRU_HOST, declaredPublisher: LIVE_SURP_SITE_NAME, entries: HOST_ENTRIES,
  });
  assert.equal(withoutAlias.trusted, false);
  assert.equal(confirm({ trust: withoutAlias }).ruleId, "operator_ownership_publisher_untrusted");
  assert.equal(confirm({ trust: null }).ruleId, "operator_ownership_publisher_untrusted");
  assert.equal(confirm({
    trust: evaluatePublisherTrust({ host: CWRU_HOST, declaredPublisher: LIVE_SURP_SITE_NAME, entries: [] }),
  }).ruleId, "operator_ownership_publisher_untrusted");

  const otherOrganizer = "Some Other University";
  const decision = confirm({
    trust: evaluatePublisherTrust({
      host: CWRU_HOST,
      declaredPublisher: LIVE_SURP_SITE_NAME,
      entries: parseApprovedPublisherEntries(`${CWRU_HOST}=${otherOrganizer}`),
      aliases: parsePublisherAliasEntries(JSON.stringify([{
        host: CWRU_HOST, declaredPublisher: LIVE_SURP_SITE_NAME, canonicalOrganizer: otherOrganizer, scope: "unit test",
      }])),
    }),
  });
  assert.equal(decision.confirmed, false);
  assert.equal(decision.ruleId, "operator_ownership_organizer_mismatch");
  assert.equal(ENTRIES[0].canonicalOrganizer, CWRU_ORGANIZER);
});

test("ownership is reported as its own signal and the page's own claim is left alone", () => {
  const signals = surpSignals();
  const decision = confirm();
  assert.deepEqual(deriveOwnershipSignals(signals, TRUSTED, decision), {
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    organizerDomainAllowlist: false,
    operatorConfirmedOwnership: true,
    selfDeclaredPublisherIdentity: false,
  });
  assert.equal(signals.selfReferentialIdentity, false, "the confirmation is never written into the page's own signal");
  assert.equal(deriveOwnershipSignals(signals, TRUSTED).operatorConfirmedOwnership, false);
  assert.equal(deriveOwnershipSignals(signals, TRUSTED, null).operatorConfirmedOwnership, false);
  assert.equal(deriveOwnershipSignals(signals, TRUSTED, confirm({ canonicalUrl: LIVE_CANSUR_URL })).operatorConfirmedOwnership, false);
  assert.equal(deriveOwnershipSignals(surpSignals({ selfCanonical: false }), TRUSTED, decision).operatorConfirmedOwnership, false);
  assert.equal(deriveOwnershipSignals(surpSignals({ declaredPublisher: null }), TRUSTED, decision).operatorConfirmedOwnership, false);

  const hostBound = deriveOwnershipSignals(surpSignals({ selfReferentialIdentity: true }), TRUSTED, decision);
  assert.equal(hostBound.organizerDomainAllowlist, true);
  assert.equal(hostBound.operatorConfirmedOwnership, false, "a page that proves its own identity keeps the page-proven rule");
  assert.equal(hasPageLevelOwnership({ selfDeclaredPublisherIdentity: true }), false);
  assert.equal(hasPageLevelOwnership({ operatorConfirmedOwnership: true }), true);
});

test("an operator-confirmed page is a primary program page and never a secondary property", () => {
  const decision = confirm();
  assert.deepEqual(deriveOfficialRoleClaims(surpSignals(), "program_page", TRUSTED, decision),
    { isPrimaryProgramPage: true, isOrganizerControlledSecondary: false });
  for (const pageKind of [null, "faq", "official_pdf", "application_portal", "directory", "news", "blog", "social_post"]) {
    assert.deepEqual(deriveOfficialRoleClaims(surpSignals(), pageKind, TRUSTED, decision),
      { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false }, String(pageKind));
  }
  assert.deepEqual(deriveOfficialRoleClaims(surpSignals(), "procurement_notice", TRUSTED, decision),
    { isPrimaryProgramPage: true, isOrganizerControlledSecondary: false });
  assert.deepEqual(deriveOfficialRoleClaims(surpSignals(), "procurement_notice", TRUSTED),
    { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false });
  assert.deepEqual(deriveOfficialRoleClaims(surpSignals({ selfCanonical: false }), "program_page", TRUSTED, decision),
    { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false });
  assert.deepEqual(deriveOfficialRoleClaims(surpSignals({ declaredPublisher: null }), "program_page", TRUSTED, decision),
    { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false });
  assert.deepEqual(deriveOfficialRoleClaims(surpSignals(), "program_page", TRUSTED),
    { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false });
});

function authorityInput(overrides = {}) {
  const decision = confirm();
  const signals = surpSignals();
  const role = deriveOfficialRoleClaims(signals, "program_page", TRUSTED, decision);
  return {
    pageKind: "program_page",
    ownership: deriveOwnershipSignals(signals, TRUSTED, decision),
    relevance: { established: true, reason: "unit test" },
    currentCycle: true,
    publishedAt: PUBLISHED_AT,
    retrievedAt: RETRIEVED_AT,
    isPrimaryProgramPage: role.isPrimaryProgramPage,
    isOrganizerControlledSecondary: role.isOrganizerControlledSecondary,
    ...overrides,
  };
}

test("the operator path reaches official_primary under its own rule id", () => {
  const evaluation = evaluateAuthority(authorityInput());
  assert.equal(evaluation.authority, "official_primary");
  assert.equal(evaluation.ruleId, "operator_confirmed_primary_page");
  assert.deepEqual(evaluation.preconditions, {
    ownership: true, relevance: true, currentCycle: true, publicationRecorded: true, factSupportEvaluated: false,
  });
  const pageProven = evaluateAuthority(authorityInput({
    ownership: { ...authorityInput().ownership, organizerDomainAllowlist: true, operatorConfirmedOwnership: false },
  }));
  assert.equal(pageProven.ruleId, "organizer_primary_page");
});

test("every other authority precondition is still mandatory under an operator confirmation", () => {
  const cases = [
    [{ publishedAt: null }, "unknown", "publication_not_recorded"],
    [{ currentCycle: "unknown" }, "unknown", "insufficient_signals"],
    [{ currentCycle: false }, "unknown", "insufficient_signals"],
    [{ relevance: { established: false, reason: "not about this opportunity" } }, "unknown", "insufficient_signals"],
    [{ syndicatedCopy: true }, "unknown", "insufficient_signals"],
    [{ pageKind: "directory" }, "third_party_unverified", "unverified_secondary"],
    [{ isPrimaryProgramPage: false }, "unknown", "insufficient_signals"],
    [{ ownership: { selfDeclaredPublisherIdentity: true } }, "unknown", "insufficient_signals"],
  ];
  for (const [override, authority, ruleId] of cases) {
    const evaluation = evaluateAuthority(authorityInput(override));
    assert.equal(evaluation.authority, authority, JSON.stringify(override));
    assert.equal(evaluation.ruleId, ruleId, JSON.stringify(override));
  }
  assert.deepEqual(evaluateFactAuthority({
    authority: "official_primary", factKey: "deadline", factExplicitlySupported: false, currentCycle: true,
  }), {
    authority: "unknown",
    ruleId: "fact_not_supported",
    reason: "The source does not explicitly state this fact.",
  }, "an operator confirmation verifies no claim");
});

function publishable(overrides = {}) {
  return {
    termsStatus: "allowed",
    reusePolicy: "quote_only",
    authority: "official_primary",
    currentCycle: true,
    publishedAt: PUBLISHED_AT,
    currentVisibility: "run_private",
    publisherTrust: TRUSTED,
    operatorOwnership: confirm(),
    authorityRuleId: "operator_confirmed_primary_page",
    ...overrides,
  };
}

test("withdrawing the confirmation takes down a published source that rested on it, and only that one", () => {
  const granted = evaluateSourcePublication(publishable());
  assert.equal(granted.visibility, "public");
  assert.equal(granted.ruleId, "official_source_published");
  assert.equal(granted.granted, true);

  const stays = evaluateSourcePublication(publishable({ currentVisibility: "public" }));
  assert.equal(stays.visibility, "public");
  assert.equal(stays.granted, false);

  for (const operatorOwnership of [null, undefined, confirm({ canonicalUrl: LIVE_CANSUR_URL })]) {
    const withdrawn = evaluateSourcePublication(publishable({ currentVisibility: "public", operatorOwnership }));
    assert.equal(withdrawn.visibility, "run_private");
    assert.equal(withdrawn.ruleId, "operator_ownership_withdrawn");
    assert.equal(withdrawn.granted, false);
    assert.match(withdrawn.reason, /taken back down/);
  }
  const held = evaluateSourcePublication(publishable({ operatorOwnership: null, authority: "unknown" }));
  assert.equal(held.ruleId, "operator_ownership_withdrawn", "the stored basis is consulted before the page-side tier");
  assert.equal(held.visibility, "run_private");

  const pageProven = evaluateSourcePublication(publishable({
    currentVisibility: "public", operatorOwnership: null, authorityRuleId: "organizer_primary_page",
  }));
  assert.equal(pageProven.visibility, "public", "a page that proves its own ownership is untouched by the withdrawal");
  assert.equal(evaluateSourcePublication(publishable({
    currentVisibility: "public", operatorOwnership: null, termsStatus: "restricted",
  })).ruleId, "terms_not_allowed", "the registry still outranks the confirmation");
  const revoked = evaluateSourcePublication(publishable({ operatorOwnership: null, revoked: true }));
  assert.equal(revoked.ruleId, "revocation_in_force", "an explicit revocation outranks ownership withdrawal");
  assert.equal(revoked.visibility, "run_private");
});

test("the audit keeps the basis, the scope, the applied date and the approval source", () => {
  const decidedAt = new Date("2026-11-06T09:15:00Z");
  const audit = operatorOwnershipAudit(confirm(), decidedAt);
  assert.equal(audit.ruleId, OPERATOR_OWNERSHIP_RULE_ID);
  assert.equal(audit.policyVersion, OPERATOR_OWNERSHIP_POLICY_VERSION);
  assert.equal(audit.confirmed, true);
  assert.equal(audit.decidedAt, decidedAt.toISOString());
  assert.equal(audit.host, CWRU_HOST);
  assert.equal(audit.canonicalUrl, LIVE_SURP_URL);
  assert.equal(audit.declaredPublisher, LIVE_SURP_SITE_NAME);
  assert.deepEqual(audit.record, {
    canonicalOrganizer: CWRU_ORGANIZER,
    declaredPublisher: LIVE_SURP_SITE_NAME,
    scope: CWRU_SURP_OWNERSHIP.scope,
    rationale: CWRU_SURP_OWNERSHIP.rationale,
    appliedAt: "2026-11-06T00:00:00.000Z",
    approvalSource: CWRU_SURP_OWNERSHIP.approvalSource,
    policyVersion: OPERATOR_OWNERSHIP_POLICY_VERSION,
  });

  const refused = operatorOwnershipAudit(confirm({ canonicalUrl: LIVE_CANSUR_URL }), decidedAt);
  assert.equal(refused.confirmed, false);
  assert.equal(refused.ruleId, "operator_ownership_url_mismatch");
  assert.equal(refused.record, null);
  assert.equal(refused.canonicalUrl, LIVE_CANSUR_URL);

  const mismatch = operatorOwnershipAudit(confirm({ declaredPublisher: ASPET }), decidedAt);
  assert.equal(mismatch.declaredPublisher, ASPET, "what the page declared");
  assert.equal(mismatch.record.declaredPublisher, LIVE_SURP_SITE_NAME, "what the operator confirmed");
  assert.equal(mismatch.confirmed, false);
});

test("the shipped configuration carries exactly this one confirmation and widens nothing else", () => {
  const example = readFileSync(new URL("../../../../../.env.example", import.meta.url), "utf8");
  const configured = (key) => {
    const line = example.split("\n").find((row) => row.startsWith(`${key}=`));
    assert.ok(line, `${key} must stay configured in .env.example`);
    return line.slice(key.length + 1);
  };

  const confirmations = parseOperatorOwnershipEntries(configured(OPERATOR_OWNERSHIP_ENV));
  assert.deepEqual(confirmations, ENTRIES, "the shipped record is the one the operator granted");
  assert.equal(confirmations.length, 1, "a second page would be a wider approval than the brief grants");
  assert.equal(confirmations[0].canonicalUrl, LIVE_SURP_URL);
  assert.equal(confirmations[0].host, CWRU_HOST);
  assert.equal(confirmations[0].declaredPublisher, LIVE_SURP_SITE_NAME);
  assert.equal(confirmations[0].canonicalOrganizer, CWRU_ORGANIZER);

  assert.deepEqual(
    parseApprovedPublisherEntries(configured("APPROVED_PUBLISHER_DOMAINS")),
    parseApprovedPublisherEntries(
      `students-residents.aamc.org=Association of American Medical Colleges,${CWRU_APPROVAL}`,
    ),
    "the host allowlist still names the AAMC host and case.edu, and nothing else",
  );
  assert.deepEqual(parsePublisherAliasEntries(configured("APPROVED_PUBLISHER_ALIASES")), ALIASES,
    "the alias record is unchanged");
  assert.equal(configured("JASA_INGESTION_APPROVED"), "false", "JASA ingestion stays off");
});