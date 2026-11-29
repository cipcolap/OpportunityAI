import assert from "node:assert/strict";
import test from "node:test";
import {
  cardProseTierFor,
  deriveOfficialRoleClaims,
  deriveOwnershipSignals,
  DISCOVERY_RECORD_VISIBILITY,
  EMPTY_PAGE_PUBLICATION_SIGNALS,
  evaluateSourcePublication,
  PUBLICATION_POLICY_VERSION,
  REUSE_POLICIES,
  VISIBILITY_AXES,
} from "./publication.ts";
import { evaluatePublisherTrust } from "./publisher-trust.ts";

const PUBLISHED = new Date("2026-09-01T00:00:00Z");

/** The operator records the tests borrow trust from: one approved host and organizer. */
const APPROVED_ENTRIES = [{ host: "example.org", organizerKey: "example foundation" }];
const TRUSTED = evaluatePublisherTrust({
  host: "example.org",
  declaredPublisher: "Example Foundation",
  entries: APPROVED_ENTRIES,
});
const UNAPPROVED_HOST = evaluatePublisherTrust({ host: "copycat.org", entries: APPROVED_ENTRIES });
const NO_APPROVAL_YET = evaluatePublisherTrust({
  host: "example.org",
  declaredPublisher: "Example Foundation",
  entries: [],
});

function publishable(overrides = {}) {
  return {
    termsStatus: "allowed",
    reusePolicy: "quote_only",
    authority: "official_primary",
    currentCycle: true,
    publishedAt: PUBLISHED,
    currentVisibility: "run_private",
    publisherTrust: TRUSTED,
    ...overrides,
  };
}

function signals(overrides = {}) {
  return { ...EMPTY_PAGE_PUBLICATION_SIGNALS, ...overrides };
}

test("every held-back reason names the missing precondition instead of a generic failure", () => {
  const cases = [
    [{ termsStatus: "restricted" }, "terms_not_allowed"],
    [{ termsStatus: null }, "terms_not_allowed"],
    [{ reusePolicy: "unknown" }, "reuse_policy_unknown"],
    [{ publisherTrust: UNAPPROVED_HOST }, "publisher_not_trusted"],
    [{ publisherTrust: null }, "publisher_not_trusted"],
    [{ revoked: true }, "revocation_in_force"],
    [{ authority: "third_party_structured" }, "authority_not_official"],
    [{ authority: "unknown" }, "authority_not_official"],
    [{ currentCycle: "unknown" }, "cycle_not_established"],
    [{ publishedAt: null }, "publication_not_recorded"],
    [{ publishedAt: new Date("bogus") }, "publication_not_recorded"],
  ];
  for (const [override, ruleId] of cases) {
    const decision = evaluateSourcePublication(publishable(override));
    assert.equal(decision.visibility, "run_private", JSON.stringify(override));
    assert.equal(decision.ruleId, ruleId, JSON.stringify(override));
    assert.equal(decision.granted, false);
    assert.ok(decision.reason.length > 20, ruleId);
  }
});

test("a caller can only narrow, never widen: restrictToRun beats every precondition", () => {
  const decision = evaluateSourcePublication(publishable({ restrictToRun: true }));
  assert.equal(decision.visibility, "run_private");
  assert.equal(decision.ruleId, "restricted_by_caller");
});

test("a registry objection, an untrusted publisher or a revocation takes a published source down", () => {
  const cases = [
    [{ termsStatus: "restricted" }, "terms_not_allowed"],
    [{ termsStatus: "unknown" }, "terms_not_allowed"],
    [{ reusePolicy: "unknown" }, "reuse_policy_unknown"],
    [{ publisherTrust: UNAPPROVED_HOST }, "publisher_not_trusted"],
    [{ publisherTrust: NO_APPROVAL_YET }, "publisher_not_trusted"],
    [{ revoked: true }, "revocation_in_force"],
  ];
  for (const [override, ruleId] of cases) {
    const decision = evaluateSourcePublication(publishable({ currentVisibility: "public", ...override }));
    assert.equal(decision.visibility, "run_private", JSON.stringify(override));
    assert.equal(decision.ruleId, ruleId, JSON.stringify(override));
    assert.equal(decision.granted, false, "a takedown is never reported as a grant");
    assert.ok(decision.reason.includes("taken back down"), ruleId);
  }
});

test("a policy fact never stated is not a change of policy: an absent terms statement holds", () => {
  const decision = evaluateSourcePublication(publishable({
    termsStatus: null,
    currentVisibility: "public",
  }));
  assert.equal(decision.visibility, "public", "a re-fetch that reports no terms changes nothing");
  assert.equal(decision.ruleId, "terms_not_allowed");
  assert.equal(decision.granted, false);
});

test("a published row is checked against every policy axis, not only the first to fail", () => {
  const decision = evaluateSourcePublication(publishable({
    termsStatus: null,
    currentVisibility: "public",
    publisherTrust: UNAPPROVED_HOST,
  }));
  assert.equal(decision.visibility, "run_private",
    "an unstated fact never hides a withdrawn publisher approval");
  assert.equal(decision.ruleId, "publisher_not_trusted", "and the reason names the axis that actually objects");
  assert.equal(decision.granted, false);

  const holdsWhenTrusted = evaluateSourcePublication(publishable({ termsStatus: null, currentVisibility: "public" }));
  assert.equal(holdsWhenTrusted.visibility, "public", "with every policy axis intact, holding is still holding");
  assert.equal(holdsWhenTrusted.ruleId, "terms_not_allowed");

  const pageSideStillHolds = evaluateSourcePublication(publishable({
    authority: "unknown",
    currentVisibility: "public",
    publisherTrust: UNAPPROVED_HOST,
  }));
  assert.equal(pageSideStillHolds.ruleId, "publisher_not_trusted",
    "a page-side hold never outranks an operator fact");
});

test("one noisy retrieval never unpublishes: a page-side failure only holds", () => {  const cases = [
    [{ authority: "unknown" }, "authority_not_official"],
    [{ currentCycle: "unknown" }, "cycle_not_established"],
    [{ publishedAt: null }, "publication_not_recorded"],
  ];
  for (const [override, ruleId] of cases) {
    const decision = evaluateSourcePublication(publishable({ currentVisibility: "public", ...override }));
    assert.equal(decision.visibility, "public", JSON.stringify(override));
    assert.equal(decision.ruleId, ruleId, JSON.stringify(override));
    assert.equal(decision.granted, false);
    assert.equal(decision.reason.includes("taken back down"), false, "and the reason says nothing was revoked");
  }
});

test("an operator revocation outranks every page fact, including a perfect re-fetch", () => {
  const decision = evaluateSourcePublication(publishable({ revoked: true }));
  assert.equal(decision.visibility, "run_private");
  assert.equal(decision.ruleId, "revocation_in_force");
  assert.equal(decision.granted, false, "so reprocessing cannot quietly republish without a re-approval");
});

test("an undated or unowned search result is never published for being convenient", () => {
  for (const authority of ["unknown", "third_party_unverified", "third_party_structured"]) {
    const decision = evaluateSourcePublication(publishable({ authority }));
    assert.equal(decision.visibility, "run_private", authority);
  }
  const noTerms = evaluateSourcePublication(publishable({ termsStatus: "unknown" }));
  assert.equal(noTerms.ruleId, "terms_not_allowed", "a provider whose terms are not cleared stays held");
  assert.equal(noTerms.visibility, "run_private");

  const lostTerms = evaluateSourcePublication(publishable({ termsStatus: "unknown", currentVisibility: "public" }));
  assert.equal(lostTerms.visibility, "run_private", "and a registry that later cannot clear its terms takes it back down");
});

test("all preconditions met is the only way in, and it is reported as a grant", () => {
  const decision = evaluateSourcePublication(publishable());
  assert.equal(decision.visibility, "public");
  assert.equal(decision.ruleId, "official_source_published");
  assert.equal(decision.granted, true);
  assert.equal(decision.reason.includes("Registry terms"), true);
  assert.equal(decision.reason.includes("trusts the publisher"), true);

  const alreadyPublic = evaluateSourcePublication(publishable({ currentVisibility: "public" }));
  assert.equal(alreadyPublic.granted, false, "already-public is not a second grant");
});

test("an undated page is a publication record once its cycle is settled", () => {
  assert.equal(evaluateSourcePublication(publishable({ currentCycle: "undated" })).visibility, "public",
    "a program that never states dates is still a published page");
  assert.equal(evaluateSourcePublication(publishable({ currentCycle: false })).visibility, "public",
    "a finished cycle is published history; availability status carries that, not visibility");
});

test("ownership needs an approved host; a page that vouches for itself gets none", () => {
  const hostBound = signals({
    host: "example.org",
    declaredPublisher: "Example Foundation",
    selfReferentialIdentity: true,
    legalEntityDeclared: true,
  });
  assert.deepEqual(deriveOwnershipSignals(hostBound, TRUSTED), {
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    organizerDomainAllowlist: true,
    operatorConfirmedOwnership: false,
    selfDeclaredPublisherIdentity: false,
  }, "an operator record plus a host-bound page is ownership");
  assert.deepEqual(deriveOwnershipSignals(hostBound, NO_APPROVAL_YET), {
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    organizerDomainAllowlist: false,
    operatorConfirmedOwnership: false,
    selfDeclaredPublisherIdentity: true,
  }, "metadata, JSON-LD, a canonical link and a footer are what any copycat can write");
  assert.deepEqual(deriveOwnershipSignals(hostBound, null), {
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    organizerDomainAllowlist: false,
    operatorConfirmedOwnership: false,
    selfDeclaredPublisherIdentity: true,
  }, "and no trust check at all is never a pass");
  assert.equal(deriveOwnershipSignals(signals({ ...hostBound, declaredPublisher: null }), TRUSTED).selfDeclaredPublisherIdentity, false);
  assert.deepEqual(deriveOwnershipSignals(signals({ ...hostBound, selfReferentialIdentity: false }), TRUSTED), {
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    organizerDomainAllowlist: false,
    operatorConfirmedOwnership: false,
    selfDeclaredPublisherIdentity: false,
  }, "a publisher name alone is not ownership");
  assert.deepEqual(deriveOwnershipSignals(EMPTY_PAGE_PUBLICATION_SIGNALS, TRUSTED), {
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    organizerDomainAllowlist: false,
    operatorConfirmedOwnership: false,
    selfDeclaredPublisherIdentity: false,
  });
});

test("a role claim requires an approved host, a bound publisher and a canonical page", () => {
  const bound = signals({
    host: "example.org",
    declaredPublisher: "Example Foundation",
    selfReferentialIdentity: true,
    selfCanonical: true,
  });
  assert.deepEqual(deriveOfficialRoleClaims(bound, null, TRUSTED), { isPrimaryProgramPage: true, isOrganizerControlledSecondary: false });
  assert.deepEqual(deriveOfficialRoleClaims(bound, "program_page", TRUSTED), { isPrimaryProgramPage: true, isOrganizerControlledSecondary: false });
  assert.deepEqual(deriveOfficialRoleClaims(bound, "faq", TRUSTED), { isPrimaryProgramPage: false, isOrganizerControlledSecondary: true });
  assert.deepEqual(deriveOfficialRoleClaims(bound, "application_portal", TRUSTED), { isPrimaryProgramPage: false, isOrganizerControlledSecondary: true });
  for (const pageKind of ["directory", "news", "blog", "social_post"]) {
    assert.deepEqual(
      deriveOfficialRoleClaims(bound, pageKind, TRUSTED),
      { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false },
      `${pageKind} is a third-party surface`,
    );
  }
  for (const trust of [NO_APPROVAL_YET, UNAPPROVED_HOST, null]) {
    assert.deepEqual(
      deriveOfficialRoleClaims(bound, "program_page", trust),
      { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false },
      "a self-declared host is not an organizer's own site",
    );
  }
  for (const notBound of [
    signals({ ...bound, selfReferentialIdentity: false }),
    signals({ ...bound, selfCanonical: false }),
    signals({ ...bound, declaredPublisher: null }),
  ]) {
    assert.deepEqual(
      deriveOfficialRoleClaims(notBound, "program_page", TRUSTED),
      { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false },
    );
  }
});

test("a scoped JASA operator grant publishes catalog data without pretending it is official", () => {
  const grant = { sourceKey: "jasa", scope: "ingest_and_display", authorized: true, approvedAt: "2026-11-28T00:00:00Z" };
  const decision = evaluateSourcePublication(publishable({
    authority: "third_party_unverified",
    currentCycle: "unknown",
    publishedAt: null,
    publisherTrust: null,
    reusePolicy: "excerpt",
    operatorCatalogGrant: grant,
  }));
  assert.equal(decision.visibility, "public");
  assert.equal(decision.ruleId, "operator_authorized_catalog_published");
  assert.equal(decision.granted, true);
  assert.match(decision.reason, /not presented as organizer-owned/);
});

test("a catalog grant cannot bypass terms, reuse policy, revocation, or caller restriction", () => {
  const grant = { sourceKey: "jasa", scope: "ingest_and_display", authorized: true, approvedAt: "2026-11-28T00:00:00Z" };
  const cases = [
    [{ termsStatus: "restricted" }, "terms_not_allowed"],
    [{ reusePolicy: "unknown" }, "reuse_policy_unknown"],
    [{ revoked: true }, "revocation_in_force"],
    [{ restrictToRun: true }, "restricted_by_caller"],
  ];
  for (const [override, ruleId] of cases) {
    const decision = evaluateSourcePublication(publishable({ operatorCatalogGrant: grant, ...override }));
    assert.equal(decision.visibility, "run_private", ruleId);
    assert.equal(decision.ruleId, ruleId);
  }
});

test("a catalog grant is exact and withdrawing it takes down only its own publication basis", () => {
  const grant = { sourceKey: "jasa", scope: "ingest_and_display", authorized: true, approvedAt: "2026-11-28T00:00:00Z" };
  for (const operatorCatalogGrant of [
    null,
    { ...grant, sourceKey: "other" },
    { ...grant, scope: "ingest_only" },
    { ...grant, authorized: false },
    { ...grant, approvedAt: "not-a-date" },
  ]) {
    const decision = evaluateSourcePublication(publishable({ authority: "third_party_unverified", operatorCatalogGrant }));
    assert.equal(decision.visibility, "run_private");
    assert.equal(decision.ruleId, "authority_not_official");
  }
  const withdrawn = evaluateSourcePublication(publishable({
    authority: "third_party_unverified",
    currentVisibility: "public",
    authorityRuleId: "operator_authorized_catalog_published",
    operatorCatalogGrant: null,
  }));
  assert.equal(withdrawn.visibility, "run_private");
  assert.equal(withdrawn.ruleId, "operator_catalog_withdrawn");
  assert.equal(withdrawn.granted, false);
});

test("the card prose tier follows the reuse policy and nothing else", () => {
  assert.equal(cardProseTierFor("excerpt"), "full");
  assert.equal(cardProseTierFor("quote_only"), "quote");
  assert.equal(cardProseTierFor("link_only"), "attribution");
  assert.equal(REUSE_POLICIES.length, 3);
});

test("visibility axes are documented separately and none inherits another", () => {
  assert.deepEqual(Object.keys(VISIBILITY_AXES), [
    "card",
    "discoveryRecord",
    "document",
    "claims",
    "reusePolicy",
    "verification",
  ]);
  assert.equal(DISCOVERY_RECORD_VISIBILITY, "owner_run_only");
  assert.equal(PUBLICATION_POLICY_VERSION, "publication-v3");
});
