import assert from "node:assert/strict";
import test from "node:test";
import {
  PUBLICATION_POLICY_INITIATOR,
  PUBLICATION_REAPPROVED_EVENT,
  PUBLICATION_REVOKED_EVENT,
  REVOKED_VISIBILITY,
  REVOCATION_POLICY_VERSION,
  publicationAuditDetails,
  publicationEventInput,
  publicationLockFromEvents,
} from "./revocation-audit.ts";
import { evaluateSourcePublication } from "./publication.ts";

const AT = new Date("2026-11-03T09:00:00Z");
const DEMOTION = evaluateSourcePublication({
  termsStatus: "restricted",
  reusePolicy: "excerpt",
  authority: "official_primary",
  currentCycle: true,
  publishedAt: new Date("2026-09-01T00:00:00Z"),
  currentVisibility: "public",
  publisherTrust: {
    trusted: true, state: "verified", ruleId: "approved_publisher_domain",
    reason: "approved", host: "example.org", entry: null,
  },
});

function event(eventType, details = {}, occurredAt = AT, id = `event_${eventType}_${occurredAt.getTime()}`) {
  return { id, eventType, details, occurredAt, createdAt: occurredAt };
}

test("a revocation audit payload names its reason, its initiator and its time", () => {
  const details = publicationAuditDetails({
    action: "revoked",
    decision: DEMOTION,
    visibilityBefore: "public",
    visibilityAfter: REVOKED_VISIBILITY,
    initiatedBy: "operator:test-operator",
    initiatedAt: AT,
    reason: "Publisher asked us to take this listing down.",
    termsStatus: "restricted",
    reusePolicy: "excerpt",
    authority: "official_primary",
    authorityRule: "organizer_primary_page",
    publisherTrustState: "verified",
    publisherTrustRule: "approved_publisher_domain",
    documentId: "doc_1",
  });
  assert.deepEqual(Object.keys(details).sort(), [
    "authority",
    "authorityRule",
    "documentId",
    "initiatedAt",
    "initiatedBy",
    "policy",
    "publicationAction",
    "publisherTrust",
    "publisherTrustRule",
    "reason",
    "reusePolicy",
    "revocationPolicy",
    "ruleId",
    "termsStatus",
    "visibilityAfter",
    "visibilityBefore",
  ]);
  assert.equal(details.publicationAction, "revoked");
  assert.equal(details.reason, "Publisher asked us to take this listing down.", "the operator's own words survive");
  assert.equal(details.initiatedBy, "operator:test-operator");
  assert.equal(details.initiatedAt, "2026-11-03T09:00:00.000Z", "and the time is an absolute timestamp");
  assert.equal(details.visibilityBefore, "public");
  assert.equal(details.visibilityAfter, "run_private");
  assert.equal(details.ruleId, DEMOTION.ruleId, "the policy rule that decided travels with it");
  assert.equal(details.revocationPolicy, REVOCATION_POLICY_VERSION);
  assert.equal(REVOKED_VISIBILITY, "run_private", "the safe state is the only one a revocation may set");
});

test("an automatic demotion is attributed to the policy that made it", () => {
  const details = publicationAuditDetails({
    action: "revoked",
    decision: DEMOTION,
    visibilityBefore: "public",
    visibilityAfter: "run_private",
    initiatedBy: PUBLICATION_POLICY_INITIATOR,
    initiatedAt: AT,
  });
  assert.equal(details.initiatedBy, "publication-policy");
  assert.equal(details.reason, DEMOTION.reason, "with no operator words, the policy reason is recorded");
});

test("a database without the widened vocabulary still records the action", () => {
  const details = publicationAuditDetails({
    action: "revoked",
    visibilityBefore: "public",
    visibilityAfter: "run_private",
    initiatedBy: "operator:test-operator",
    initiatedAt: AT,
    reason: "Terms changed.",
  });
  const extended = publicationEventInput({
    sourceId: "src_1",
    action: "revoked",
    details,
    occurredAt: AT,
    extendedVocabulary: true,
  });
  assert.equal(extended.eventType, PUBLICATION_REVOKED_EVENT);
  assert.equal(extended.details.legacyPublicationEventFallback, undefined);

  const legacy = publicationEventInput({
    sourceId: "src_1",
    action: "revoked",
    details,
    occurredAt: AT,
    extendedVocabulary: false,
  });
  assert.equal(legacy.eventType, "visibility_changed");
  assert.equal(legacy.details.legacyPublicationEventFallback, true);
  assert.equal(legacy.details.reason, "Terms changed.", "the payload is the same, only the label differs");

  const reapproved = publicationEventInput({
    sourceId: "src_1",
    action: "reapproved",
    details: { ...details, publicationAction: "reapproved" },
    occurredAt: AT,
    extendedVocabulary: true,
  });
  assert.equal(reapproved.eventType, PUBLICATION_REAPPROVED_EVENT);
});

test("the latest action decides the lock, and only actions count", () => {
  assert.deepEqual(publicationLockFromEvents([]), { revoked: false, event: null });
  assert.deepEqual(publicationLockFromEvents([
    event("retrieved"),
    event("visibility_changed", { ruleId: "official_source_published" }),
  ]), { revoked: false, event: null }, "a grant is not a revocation");

  const revokedLast = publicationLockFromEvents([
    event(PUBLICATION_REVOKED_EVENT, { reason: "Publisher withdrew consent.", initiatedBy: "operator:a" }),
    event(PUBLICATION_REAPPROVED_EVENT, { reason: "Cleared by legal.", initiatedBy: "operator:b" }),
  ]);
  assert.equal(revokedLast.revoked, true);
  assert.equal(revokedLast.event.reason, "Publisher withdrew consent.");
  assert.equal(revokedLast.event.initiatedBy, "operator:a");
  assert.equal(revokedLast.event.initiatedAt.toISOString(), "2026-11-03T09:00:00.000Z");

  const reapprovedLast = publicationLockFromEvents([
    event(PUBLICATION_REAPPROVED_EVENT, { reason: "Cleared by legal.", initiatedBy: "operator:b" }),
    event(PUBLICATION_REVOKED_EVENT, { reason: "Publisher withdrew consent.", initiatedBy: "operator:a" }),
  ]);
  assert.equal(reapprovedLast.revoked, false, "a re-approval lifts exactly the revocation before it");
  assert.equal(reapprovedLast.event.initiatedBy, "operator:b");

  const legacy = publicationLockFromEvents([
    event("visibility_changed", { publicationAction: "revoked", reason: "Terms changed.", initiatedBy: PUBLICATION_POLICY_INITIATOR }),
  ]);
  assert.equal(legacy.revoked, true, "the fallback label still carries the action");
  assert.equal(legacy.event.reason, "Terms changed.");

  assert.deepEqual(publicationLockFromEvents([event("visibility_changed", { reason: "terms_not_allowed" })]),
    { revoked: false, event: null }, "a plain grant holds no action");
});
