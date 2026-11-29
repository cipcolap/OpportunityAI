import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "./test-db-guard.mjs";
import { declaringPageHtml, silentPageHtml } from "./test/publication-fixture.mjs";
import {
  DECLARED_PUBLISHED_AT,
  FIXTURE_PUBLISHER_APPROVAL,
  FIXTURE_PUBLISHER_APPROVAL_FOR_ORGANIZER,
  NOW,
  PUBLISHER,
  cleanup,
  ingest,
  makeRun,
  opportunityRow,
  programText,
  publicationEvents,
  seedUser,
  visibilityEvents,
} from "./test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

const OPERATOR = "operator:p0_3_fixture";

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const modules = await Promise.all([
    import("./domain.ts"),
    import("./research-engine/persist.ts"),
    import("./research-engine/job-runner.ts"),
    import("./research-engine/queue.ts"),
    import("./sources/candidate.ts"),
    import("./provenance/read-model.ts"),
    import("./provenance/repository.ts"),
    import("./provenance/fact-projection.ts"),
    import("./provenance/publication.ts"),
    import("./provenance/publisher-trust.ts"),
    import("./provenance/revocation.ts"),
    import("./provenance/revocation-audit.ts"),
    import("./provenance/terms-reevaluation.ts"),
    import("./sources/registry.ts"),
    import("./sources/page-metadata.ts"),
    import("./sources/official-page.ts"),
    import("./research-source.ts"),
  ]);
  return Object.assign({}, dbModule, ...modules);
}

/** Every row a published card depends on, counted so a revocation can be proven non-destructive. */
async function historyCounts(m, bundle, runId) {
  const count = async (table, where) => {
    const [row] = await m.db
      .select({ value: sql`count(*)::int` })
      .from(table)
      .where(where);
    return row.value;
  };
  return {
    documents: await count(m.sourceDocumentsTable, inArray(m.sourceDocumentsTable.canonicalUrl, [bundle.source.url])),
    claims: await count(m.factClaimsTable, eq(m.factClaimsTable.opportunityId, bundle.opportunity.id)),
    evidence: await count(m.evidenceRecordsTable, eq(m.evidenceRecordsTable.opportunityId, bundle.opportunity.id)),
    discoveries: await count(m.candidateDiscoveriesTable, eq(m.candidateDiscoveriesTable.runId, runId)),
    candidates: await count(m.researchCandidatesTable, eq(m.researchCandidatesTable.runId, runId)),
    runLinks: await count(m.researchRunOpportunitiesTable, eq(m.researchRunOpportunitiesTable.opportunityId, bundle.opportunity.id)),
    opportunity: await count(m.opportunitiesTable, eq(m.opportunitiesTable.id, bundle.opportunity.id)),
  };
}

async function revokedByOperator(m, bundle, reason) {
  return m.revokeSourcePublication(m.db, {
    sourceId: bundle.source.id,
    initiatedBy: OPERATOR,
    reason,
    initiatedAt: new Date("2026-11-20T09:00:00Z"),
  });
}

/** Publishes the fixture page and returns it together with the ids a test must clean up. */
async function publishCard(m, context, input = {}) {
  const { runId, suffix, title, url } = context;
  const result = await ingest(m, runId, {
    url,
    title,
    suffix,
    text: context.text,
    publishedAt: DECLARED_PUBLISHED_AT,
    termsStatus: "allowed",
    approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    ...input,
  });
  context.opportunityIds.push(result.bundle.opportunity.id);
  return result;
}

function cardContext(runId, suffix, label) {
  const url = `https://example.org/${suffix}/${label}`;
  const title = `${label.replace(/-/g, " ").replace(/^\w/, (c) => c.toUpperCase())} Climate Fellowship ${suffix}`;
  return { runId, url, title, suffix, text: programText(title, suffix), opportunityIds: [] };
}

test("T1. an operator revocation moves one source to the safe state and deletes nothing", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "revoked", suffix);
  const strangerId = await seedUser(m, "revokedother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "revoked-card");
  const reason = "The publisher disowned this page after the host changed hands.";

  try {
    const { bundle } = await publishCard(m, context, { reusePolicy: "excerpt" });
    assert.equal(bundle.source.visibility, "public", "the policy published it first");
    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), true);
    const publishedRow = await opportunityRow(m, bundle.opportunity.id);
    assert.ok(publishedRow.deadline, "and its current date was projected onto the shared row");
    const before = await historyCounts(m, bundle, runId);
    assert.ok(before.claims > 0 && before.documents > 0 && before.evidence > 0 && before.discoveries > 0,
      "the fixture really wrote the history that has to survive");
    assert.equal(await m.publicationRevocationVocabularyReady(m.db), true,
      "migration 0007 is applied, so the revocation has its own event type");

    const revocation = await revokedByOperator(m, bundle, reason);
    assert.equal(revocation.changed, true);
    assert.equal(revocation.visibilityBefore, "public");
    assert.equal(revocation.visibilityAfter, "run_private", "the safe state is the column default, not a new state");
    assert.ok(revocation.projection.cleared.includes("deadline"), "the date that only this source supported is cleared");
    const afterRow = await opportunityRow(m, bundle.opportunity.id);
    assert.equal(afterRow.deadline, null);
    assert.ok(afterRow.description.length > 0, "the opportunity itself is never deleted");

    const after = await historyCounts(m, bundle, runId);
    assert.deepEqual(after, before, "every history row is still there");

    const events = await m.db.select().from(m.sourceEventsTable)
      .where(and(
        eq(m.sourceEventsTable.sourceId, bundle.source.id),
        eq(m.sourceEventsTable.eventType, "publication_revoked"),
      ));
    assert.equal(events.length, 1, "one audit event for one revocation");
    assert.equal(events[0].details.initiatedBy, OPERATOR, "who did it");
    assert.equal(events[0].details.reason, reason, "why");
    assert.equal(events[0].details.initiatedAt, "2026-11-20T09:00:00.000Z", "when");
    assert.equal(events[0].details.publicationAction, "revoked");
    assert.equal(events[0].details.revocationPolicy, m.REVOCATION_POLICY_VERSION);
    assert.equal(events[0].details.policy, m.PUBLICATION_POLICY_VERSION);
    assert.equal(events[0].details.visibilityBefore, "public");
    assert.equal(events[0].details.visibilityAfter, "run_private");
    assert.equal(events[0].details.documentId, bundle.document.id, "the audited row names the document version it read");
    assert.equal(events[0].occurredAt.toISOString(), "2026-11-20T09:00:00.000Z");

    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false,
      "a revoked card leaves the shared catalog");
    assert.equal(await m.getOpportunityDetail(strangerId, afterRow), null,
      "and the read model refuses it without any route helping");
    const strangerCards = await m.listOpportunityViews(strangerId, { limit: 100 });
    assert.equal(strangerCards.some((card) => card.id === bundle.opportunity.id), false);
    const ownerDetail = await m.getOpportunityDetail(ownerId, afterRow);
    assert.ok(ownerDetail, "the run owner still reads their own discovery");
    assert.equal(JSON.stringify(strangerCards).includes(context.text.slice(0, 80)), false,
      "no revoked card text reaches a catalog reader");
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId],
      userIds: [ownerId, strangerId], documentUrls: [context.url],
    });
  }
});

test("T2. a repeated revocation changes nothing and cannot rewrite the audit trail", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "revoke2", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "revoked-twice");

  try {
    const { bundle } = await publishCard(m, context);
    const first = await revokedByOperator(m, bundle, "First revocation reason.");
    const second = await revokedByOperator(m, bundle, "A second operator pressed the same button.");
    assert.equal(first.changed, true);
    assert.equal(second.changed, false, "the second call is a no-op");
    assert.equal(second.event, null, "and writes no audit row");
    assert.equal(second.visibilityAfter, "run_private");

    const events = await publicationEvents(m, bundle.source.id);
    const revocations = events.filter((event) => event.eventType === "publication_revoked");
    assert.equal(revocations.length, 1, "the trail still holds exactly one revocation");
    assert.equal(revocations[0].details.reason, "First revocation reason.", "with the first reason");
    assert.equal(revocations[0].details.initiatedAt, "2026-11-20T09:00:00.000Z", "and the first time");

    const lock = await m.loadPublicationLock(m.db, bundle.source.id);
    assert.equal(lock.revoked, true);
    assert.equal(lock.event.initiatedBy, OPERATOR);
    assert.equal(lock.event.reason, "First revocation reason.");
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId], userIds: [ownerId], documentUrls: [context.url],
    });
  }
});

test("T3. a re-fetch never republishes a revoked source; an operator re-approval plus a fresh check does", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "reapprove", suffix);
  const strangerId = await seedUser(m, "reapproveother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "revoked-then-reapproved");

  try {
    const { bundle } = await publishCard(m, context);
    await revokedByOperator(m, bundle, "Revoked pending a verification of the hosting organisation.");
    const strangerRow = await opportunityRow(m, bundle.opportunity.id);
    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false);

    const replay = await publishCard(m, context, { retrievedAt: new Date(NOW.getTime() + 2 * 86_400_000) });
    assert.equal(replay.bundle.source.id, bundle.source.id, "the same URL is the same source row");
    assert.equal(replay.bundle.source.visibility, "run_private",
      "a perfect page never lifts an operator's revocation by itself");
    assert.equal(replay.bundle.provenance.publication.ruleId, "revocation_in_force");
    assert.equal(replay.bundle.provenance.publication.revocationInForce, true);
    assert.equal(replay.bundle.provenance.publication.granted, false);
    assert.equal((await publicationEvents(m, bundle.source.id)).length, 2,
      "and a held re-fetch writes no extra event");
    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false);
    assert.equal(await m.getOpportunityDetail(strangerId, strangerRow), null);

    const reapproval = await m.reapproveSourcePublication(m.db, {
      sourceId: bundle.source.id,
      initiatedBy: OPERATOR,
      reason: "The organisation confirmed the host and asked for the card back.",
      initiatedAt: new Date("2026-11-21T09:00:00Z"),
    });
    assert.equal(reapproval.changed, true);
    assert.equal(reapproval.revoked, false, "the lock is lifted");
    const [stillPrivate] = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.id, bundle.source.id));
    assert.equal(stillPrivate.visibility, "run_private",
      "a re-approval re-checks the source, it does not publish it");
    const reapprovalEvents = await m.db.select().from(m.sourceEventsTable)
      .where(and(
        eq(m.sourceEventsTable.sourceId, bundle.source.id),
        eq(m.sourceEventsTable.eventType, "publication_reapproved"),
      ));
    assert.equal(reapprovalEvents.length, 1);
    assert.equal(reapprovalEvents[0].details.publicationAction, "reapproved");
    assert.equal(reapprovalEvents[0].details.initiatedBy, OPERATOR);

    const republished = await publishCard(m, context, { retrievedAt: new Date(NOW.getTime() + 3 * 86_400_000) });
    assert.equal(republished.bundle.source.visibility, "public", "the next check re-applies the whole policy");
    assert.equal(republished.bundle.provenance.publication.revocationInForce, false);
    assert.equal(republished.bundle.provenance.publication.granted, true);
    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), true);

    const grantEvents = await visibilityEvents(m, bundle.source.id);
    const last = grantEvents[grantEvents.length - 1];
    assert.equal(last.details.visibilityBefore, "run_private");
    assert.equal(last.details.visibilityAfter, "public");
    assert.equal(last.details.publisherTrust, "approved_publisher_domain");

    const unrevoked = await m.reapproveSourcePublication(m.db, {
      sourceId: bundle.source.id, initiatedBy: OPERATOR, reason: "Approving something that was never revoked.",
    });
    assert.equal(unrevoked.changed, false, "a re-approval with no revocation in force records nothing");
    assert.equal(unrevoked.event, null);
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId],
      userIds: [ownerId, strangerId], documentUrls: [context.url],
    });
  }
});

test("T4. a registry terms objection on the next check takes a published source down, audited", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "terms", suffix);
  const strangerId = await seedUser(m, "termsother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const restricted = cardContext(runId, suffix, "terms-restricted");
  const unknown = cardContext(runId, suffix, "terms-unknown");

  try {
    for (const [context, termsStatus] of [[restricted, "restricted"], [unknown, "unknown"]]) {
      const { bundle } = await publishCard(m, context);
      assert.equal(bundle.source.visibility, "public", "allowed at the first fetch");

      const recheck = await publishCard(m, context, {
        termsStatus,
        approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
        retrievedAt: new Date(NOW.getTime() + 2 * 86_400_000),
      });
      assert.equal(recheck.bundle.source.visibility, "run_private",
        `a later registry statement of ${termsStatus} reaches the published row`);
      assert.equal(recheck.bundle.provenance.publication.ruleId, "terms_not_allowed");

      const events = await m.db.select().from(m.sourceEventsTable)
        .where(and(
          eq(m.sourceEventsTable.sourceId, bundle.source.id),
          eq(m.sourceEventsTable.eventType, "publication_revoked"),
        ));
      assert.equal(events.length, 1, "the takedown is audited as a revocation");
      assert.equal(events[0].details.initiatedBy, m.PUBLICATION_POLICY_INITIATOR,
        "attributed to the policy, because no operator pressed anything");
      assert.equal(events[0].details.termsStatus, termsStatus);
      assert.equal(events[0].details.ruleId, "terms_not_allowed");
      assert.equal(events[0].details.publicationAction, "revoked");
      assert.ok(events[0].details.reason.includes("taken back down"), "the reason says it was a demotion");

      assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false,
        "and the card is gone from every read path");
    }
  } finally {
    await cleanup(m, {
      opportunityIds: [...restricted.opportunityIds, ...unknown.opportunityIds],
      runIds: [runId], userIds: [ownerId, strangerId],
      documentUrls: [restricted.url, unknown.url],
    });
  }
});

test("T5. a caller narrowing a source is not a policy fact and never revokes a published one", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "narrow", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "restricted-by-caller");

  try {
    const { bundle } = await publishCard(m, context);
    const recheck = await publishCard(m, context, {
      provenanceExtra: { visibility: "run_private" },
      retrievedAt: new Date(NOW.getTime() + 2 * 86_400_000),
    });
    assert.equal(recheck.bundle.source.visibility, "public",
      "the caller asked this fetch to stay run-scoped, not that the card be withdrawn");
    assert.equal(recheck.bundle.provenance.publication.ruleId, "restricted_by_caller");
    assert.equal((await publicationEvents(m, bundle.source.id)).length, 1, "and nothing was revoked");
    assert.equal((await m.loadPublicationLock(m.db, bundle.source.id)).revoked, false);
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId], userIds: [ownerId], documentUrls: [context.url],
    });
  }
});

test("T6. with no operator approval nothing is published, whatever the page proves about itself", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "notruster", suffix);
  const strangerId = await seedUser(m, "notrusterother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "no-allowlist");

  try {
    const { bundle } = await publishCard(m, context, { approvedPublishers: "" });
    assert.equal(bundle.source.visibility, "run_private", "a self-declaring page is not a verified publisher");
    assert.equal(bundle.provenance.publication.ruleId, "publisher_not_trusted");
    assert.equal(bundle.provenance.publication.publisherTrustRule, "allowlist_not_configured");
    assert.equal(bundle.provenance.publication.publisherTrustState, "unknown");
    assert.equal(bundle.source.authority, "unknown",
      "a page that only vouches for itself never reaches an official tier once its host is unapproved");
    assert.equal(bundle.source.sourceRole, "discovery", "and it is not recorded as an official source either");
    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false);
    assert.equal((await publicationEvents(m, bundle.source.id)).length, 0, "a non-decision writes no audit row");
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId],
      userIds: [ownerId, strangerId], documentUrls: [context.url],
    });
  }
});

test("T7. an approval covers exactly the host it names, and a page outside it stays closed", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "otherruster", suffix);
  const strangerId = await seedUser(m, "otherrusterother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const otherHost = { ...cardContext(runId, suffix, "other-host"), url: `https://unapproved.example/${suffix}/program` };
  const subdomain = { ...cardContext(runId, suffix, "sub-host"), url: `https://program.example.org/${suffix}/program` };

  try {
    for (const context of [otherHost, subdomain]) {
      const { bundle } = await publishCard(m, context);
      assert.equal(bundle.source.visibility, "run_private", `${new URL(context.url).hostname} was never approved`);
      assert.equal(bundle.provenance.publication.ruleId, "publisher_not_trusted");
      assert.equal(bundle.provenance.publication.publisherTrustRule, "no_approved_publisher_record",
        "an exact-host record: no suffix or prefix match, and no wildcard was invented");
      assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false,
        "so nothing about it enters the shared catalog");
    }
  } finally {
    await cleanup(m, {
      opportunityIds: [...otherHost.opportunityIds, ...subdomain.opportunityIds],
      runIds: [runId], userIds: [ownerId, strangerId],
      documentUrls: [otherHost.url, subdomain.url],
    });
  }
});

test("T8. an approval bound to one organizer does not vouch for another publisher or an anonymous page", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "organizertrust", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const mismatch = cardContext(runId, suffix, "copycat-publisher");
  const anonymous = cardContext(runId, suffix, "anonymous-page");

  try {
    const copycat = await publishCard(m, mismatch, {
      html: declaringPageHtml({
        url: mismatch.url, publisher: "Copycat Council", publishedAt: DECLARED_PUBLISHED_AT,
        title: mismatch.title, text: mismatch.text,
      }),
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL_FOR_ORGANIZER,
    });
    assert.equal(copycat.bundle.source.visibility, "run_private",
      "the host was verified for another organisation, so the binding fails");
    assert.equal(copycat.bundle.provenance.publication.ruleId, "publisher_not_trusted");
    assert.equal(copycat.bundle.provenance.publication.publisherTrustRule, "approved_publisher_organizer_mismatch");
    assert.equal(copycat.bundle.provenance.publication.publisherTrustState, "ambiguous");

    const silent = await publishCard(m, anonymous, {
      html: silentPageHtml({ title: anonymous.title, text: anonymous.text }),
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL_FOR_ORGANIZER,
    });
    assert.equal(silent.bundle.source.visibility, "run_private",
      "a page that names no publisher cannot claim an organizer-bound approval");
    assert.equal(silent.bundle.provenance.publication.publisherTrustRule, "approved_publisher_organizer_undeclared");

    const matched = await publishCard(m, mismatch, {
      retrievedAt: new Date(NOW.getTime() + 2 * 86_400_000),
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL_FOR_ORGANIZER,
    });
    assert.equal(matched.bundle.source.visibility, "public",
      "the same host with its verified organizer passes");
    assert.equal(matched.bundle.provenance.publication.publisherTrustRule, "approved_publisher_domain");
    assert.equal(matched.bundle.provenance.publication.publisherTrustState, "verified");
  } finally {
    await cleanup(m, {
      opportunityIds: [...mismatch.opportunityIds, ...anonymous.opportunityIds],
      runIds: [runId], userIds: [ownerId], documentUrls: [mismatch.url, anonymous.url],
    });
  }
});

test("T9. an approved publisher never lowers the authority bar", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "trustnotauthority", suffix);
  const strangerId = await seedUser(m, "trustnotauthorityother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const silent = cardContext(runId, suffix, "approved-but-silent");
  const undated = cardContext(runId, suffix, "approved-but-undated");

  try {
    const silentCard = await publishCard(m, silent, {
      html: silentPageHtml({ title: silent.title, text: silent.text }),
      publishedAt: null,
    });
    assert.equal(silentCard.bundle.source.visibility, "run_private", "trust is not ownership");
    assert.equal(silentCard.bundle.provenance.publication.ruleId, "authority_not_official");
    assert.equal(silentCard.bundle.provenance.publication.publisherTrustRule, "approved_publisher_domain");
    assert.equal(silentCard.bundle.source.authority, "unknown");

    const undatedCard = await publishCard(m, undated, { publishedAt: null });
    assert.equal(undatedCard.bundle.source.visibility, "run_private", "nor is it a publication date");
    assert.equal(undatedCard.bundle.provenance.publication.ruleId, "authority_not_official");
    assert.equal(await m.isOpportunityVisible(strangerId, undatedCard.bundle.opportunity.id), false);
  } finally {
    await cleanup(m, {
      opportunityIds: [...silent.opportunityIds, ...undated.opportunityIds],
      runIds: [runId], userIds: [ownerId, strangerId], documentUrls: [silent.url, undated.url],
    });
  }
});

test("T10. an approval that arrives later publishes on the next check, in the spelling the operator typed", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "lateapproval", suffix);
  const strangerId = await seedUser(m, "lateapprovalother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "approval-arrived-later");

  try {
    const held = await publishCard(m, context, { approvedPublishers: "" });
    assert.equal(held.bundle.source.visibility, "run_private");
    assert.equal(await m.isOpportunityVisible(strangerId, held.bundle.opportunity.id), false);

    const published = await publishCard(m, context, {
      approvedPublishers: "www.example.org",
      retrievedAt: new Date(NOW.getTime() + 2 * 86_400_000),
    });
    assert.equal(published.bundle.source.visibility, "public",
      "a normalised approval (www, case) covers the host it names");
    assert.equal(published.bundle.provenance.publication.publisherTrustRule, "approved_publisher_domain");
    assert.equal(await m.isOpportunityVisible(strangerId, published.bundle.opportunity.id), true);
    const events = await visibilityEvents(m, held.bundle.source.id);
    assert.equal(events.length, 1, "the grant is the only extra audit row");
    assert.equal(events[0].details.publisherTrust, "approved_publisher_domain");
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId],
      userIds: [ownerId, strangerId], documentUrls: [context.url],
    });
  }
});

function PUBLISHER_HOST_UPPER() {
  return "example.org";
}

test("T11. a revocation recorded in the legacy vocabulary still holds a published source down", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "legacylock", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "legacy-revocation");
  const legacyEventId = randomUUID();

  try {
    const { bundle } = await publishCard(m, context);
    await m.db.insert(m.sourceEventsTable).values({
      id: legacyEventId,
      sourceId: bundle.source.id,
      documentId: bundle.document.id,
      eventType: "visibility_changed",
      details: {
        publicationAction: "revoked",
        initiatedBy: "operator:legacy_import",
        reason: "Revoked before the dedicated event type existed.",
        visibilityBefore: "public",
        visibilityAfter: "run_private",
      },
      occurredAt: new Date("2026-11-19T09:00:00Z"),
    });

    const lock = await m.loadPublicationLock(m.db, bundle.source.id);
    assert.equal(lock.revoked, true, "the legacy payload is read as the action it records");
    assert.equal(lock.event.initiatedBy, "operator:legacy_import");
    assert.equal(lock.event.eventId, legacyEventId);

    const recheck = await publishCard(m, context, { retrievedAt: new Date(NOW.getTime() + 2 * 86_400_000) });
    assert.equal(recheck.bundle.source.visibility, "run_private",
      "and the next check takes the published row down instead of ignoring it");
    assert.equal(recheck.bundle.provenance.publication.ruleId, "revocation_in_force");
    const events = await m.db.select().from(m.sourceEventsTable)
      .where(and(
        eq(m.sourceEventsTable.sourceId, bundle.source.id),
        eq(m.sourceEventsTable.eventType, "publication_revoked"),
      ));
    assert.equal(events.length, 1, "the policy demotion is audited once");
    assert.equal(events[0].details.linkedRevocationEventId, legacyEventId,
      "and names the record it is acting on, so the trail stays connected");
    assert.equal(events[0].details.initiatedBy, m.PUBLICATION_POLICY_INITIATOR);
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId], userIds: [ownerId], documentUrls: [context.url],
    });
  }
});

test("T12. a private source inside a published card is never readable, route check or none", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const publicOwner = await seedUser(m, "mixedpublic", suffix);
  const privateOwner = await seedUser(m, "mixedprivate", suffix);
  const strangerId = await seedUser(m, "mixedother", suffix);
  const publicRun = await makeRun(m, publicOwner, "climate fellowship");
  const privateRun = await makeRun(m, privateOwner, "climate fellowship");
  const url = `https://example.org/${suffix}/mixed-card`;
  const privateUrl = `https://example.org/${suffix}/mixed-card-private`;
  const title = `Mixed Climate Fellowship ${suffix}`;
  const secret = `SECRET_PRIVATE_PAGE_${suffix}`;
  const opportunityIds = [];

  try {
    const publishedCard = await ingest(m, publicRun, {
      url, title, suffix,
      text: programText(title, suffix),
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
      reusePolicy: "excerpt",
    });
    opportunityIds.push(publishedCard.bundle.opportunity.id);
    assert.equal(publishedCard.bundle.source.visibility, "public");

    // Identity resolution deliberately keeps two URLs on separate cards, so the
    // mixed card is seeded: one published source and one held in another user's
    // run, which is the shape a re-fetch of a published card produces.
    const privateText = `${programText(title, suffix)} Only ${secret} holders may apply. PRIVATE_VALUE_ONLY_${suffix}`;
    const privateRecord = await m.recordDocument(m.db, {
      canonicalUrl: privateUrl, title, domain: new URL(privateUrl).hostname,
      retrievedAt: NOW, textContent: privateText, cycleState: "current",
    });
    const privateSourceId = randomUUID();
    await m.db.insert(m.opportunitySourcesTable).values({
      id: privateSourceId,
      opportunityId: publishedCard.bundle.opportunity.id,
      url: privateUrl,
      title,
      domain: new URL(privateUrl).hostname,
      sourceType: "opportunity",
      sourceRole: "discovery",
      documentId: privateRecord.document.id,
      authority: "unknown",
      visibility: "run_private",
      reusePolicy: "excerpt",
      independenceStatus: "independent",
      independenceGroup: `domain:${new URL(privateUrl).hostname}`,
      retrievedAt: NOW,
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      lastConfirmedAt: NOW,
      isActive: true,
    });
    await m.db.insert(m.factClaimsTable).values({
      id: randomUUID(),
      opportunityId: publishedCard.bundle.opportunity.id,
      sourceId: privateSourceId,
      documentId: privateRecord.document.id,
      factKey: "description",
      originalValue: privateText,
      valueText: privateText,
      normalizedValue: privateText,
      quote: privateText.slice(0, 300),
      confidence: "0.700",
      claimStatus: "stated",
      extractionMethod: "deterministic_rule",
      extractorVersion: "test-1",
      observedAt: NOW,
      extractedAt: NOW,
      lastConfirmedAt: NOW,
    });
    await m.db.insert(m.researchRunOpportunitiesTable).values({
      id: randomUUID(),
      runId: privateRun,
      opportunityId: publishedCard.bundle.opportunity.id,
      sourceId: privateSourceId,
      documentId: privateRecord.document.id,
      discoveryUrl: privateUrl,
      sourceKey: "tavily",
    });
    const privateCard = { bundle: { source: { id: privateSourceId, url: privateUrl } } };

    const row = await opportunityRow(m, publishedCard.bundle.opportunity.id);
    const provenanceReady = await m.provenanceSchemaReady(m.db);
    const hardeningReady = await m.provenanceHardeningReady(m.db);

    const strangerSources = await m.loadAccessibleSources(row.id, strangerId, provenanceReady);
    assert.deepEqual(strangerSources.map((source) => source.id), [publishedCard.bundle.source.id],
      "SQL hands out only the published source");
    const strangerEvidence = await m.projectOpportunityEvidence({
      opportunityId: row.id, userId: strangerId, provenanceReady, hardeningReady,
      referencedEvidenceIds: new Set(),
    });
    assert.equal(strangerEvidence.evidence.every((item) => item.sourceUrl !== privateCard.bundle.source.url), true,
      "and no evidence is projected from the hidden one");

    const strangerDetail = await m.getOpportunityDetail(strangerId, row);
    assert.ok(strangerDetail, "the card itself is public, so a direct call still answers");
    assert.deepEqual(strangerDetail.sources.map((source) => source.id), [publishedCard.bundle.source.id]);
    const privateOwnerDetail = await m.getOpportunityDetail(privateOwner, row);
    assert.equal(privateOwnerDetail.sources.some((source) => source.url === privateCard.bundle.source.url), true,
      "its own run's reader still gets it");
    assert.equal(privateOwnerDetail.description, title,
      "a run owner without source-specific prose falls back to the title, not another source's shared description");
    const privateQuote = `${secret} VERBATIM_SUPPORT_QUOTE`;
    await m.db.insert(m.evidenceRecordsTable).values({
      id: randomUUID(), opportunityId: row.id, sourceId: privateSourceId, field: "description",
      value: privateText, quote: privateQuote, sourceUrl: privateUrl, sourceTitle: title,
      sourceType: "opportunity", retrievedAt: NOW, confidence: "0.700", evidenceStatus: "source_supported",
    });
    const ownerWithProse = await m.getOpportunityDetail(privateOwner, row);
    assert.equal(ownerWithProse.description, privateText,
      "the run owner reads only their own source-specific prose");
    await m.db.update(m.factClaimsTable).set({ quote: privateQuote })
      .where(and(eq(m.factClaimsTable.opportunityId, row.id), eq(m.factClaimsTable.sourceId, privateSourceId)));
    await m.db.update(m.opportunitySourcesTable).set({ reusePolicy: "quote_only" })
      .where(eq(m.opportunitySourcesTable.id, privateSourceId));
    const ownerEvidence = await m.projectOpportunityEvidence({
      opportunityId: row.id, userId: privateOwner, provenanceReady, hardeningReady,
      referencedEvidenceIds: new Set(),
    });
    const quoteEvidence = ownerEvidence.evidence.find((item) => item.sourceUrl === privateUrl && item.field === "description");
    assert.equal(quoteEvidence?.value, privateQuote,
      "quote_only sources expose only the verbatim quote, never the wider claim value");
    assert.equal(ownerEvidence.evidence.filter((item) => item.sourceUrl === privateUrl).some((item) => item.value === privateText), false,
      "the full private text is not projected");
    const quoteOnlyValueSearch = await m.listOpportunityViews(privateOwner, {
      limit: 100, q: `PRIVATE_VALUE_ONLY_${suffix}`,
    });
    assert.equal(quoteOnlyValueSearch.some((card) => card.id === row.id), false,
      "quote_only evidence is not searchable through its unquoted value");
    const quoteOnlyQuoteSearch = await m.listOpportunityViews(privateOwner, {
      limit: 100, q: "VERBATIM_SUPPORT_QUOTE",
    });
    assert.equal(quoteOnlyQuoteSearch.some((card) => card.id === row.id), true,
      "the verbatim quote remains searchable");
    await m.db.update(m.factClaimsTable).set({ quote: null, locator: "test:no-quote" })
      .where(and(eq(m.factClaimsTable.opportunityId, row.id), eq(m.factClaimsTable.sourceId, privateSourceId)));
    await m.db.update(m.evidenceRecordsTable).set({ quote: null })
      .where(eq(m.evidenceRecordsTable.sourceId, privateSourceId));
    const noQuoteEvidence = await m.projectOpportunityEvidence({
      opportunityId: row.id, userId: privateOwner, provenanceReady, hardeningReady,
      referencedEvidenceIds: new Set(),
    });
    assert.equal(noQuoteEvidence.evidence.some((item) => item.sourceUrl === privateUrl && item.field === "description"), false,
      "a quote_only claim with no quote is omitted rather than exposing its full value");

    const content = await m.loadCardContentAccess([row.id], strangerId);
    assert.equal(content.get(row.id).tier, "full", "the published excerpt source grants prose");
    assert.equal(content.get(row.id).text.includes(secret), false,
      "and the prose is that source's own text, not the shared row's");

    await m.db.update(m.opportunitiesTable).set({ description: privateText })
      .where(eq(m.opportunitiesTable.id, row.id));
    const cards = await m.listOpportunityViews(strangerId, { limit: 100 });
    const searchable = await m.listOpportunityViews(strangerId, { limit: 100, q: secret });
    const sourceOnlySearch = await m.listOpportunityViews(strangerId, {
      limit: 100,
      q: programText(title, suffix).slice(0, 40),
    });
    const serialized = JSON.stringify({ cards, searchable, sourceOnlySearch, detail: strangerDetail });
    for (const forbidden of [secret, privateCard.bundle.source.url, `PRIVATE_QUERY_${suffix}`, `PROVIDER_SNIPPET_${suffix}`]) {
      assert.equal(serialized.includes(forbidden), false, `${forbidden} is not disclosed`);
    }
    assert.equal(searchable.length, 0, "hidden prose is not even matchable");
    assert.equal(sourceOnlySearch.some((card) => card.id === row.id), true,
      "entitled source prose remains searchable even when it differs from the shared description");
    assert.equal(cards.find((card) => card.id === row.id).description, content.get(row.id).text,
      "the card serves the readable excerpt and nothing else");

    const revocation = await m.revokeSourcePublication(m.db, {
      sourceId: publishedCard.bundle.source.id,
      initiatedBy: OPERATOR,
      reason: "Removing the only published source from a card that still holds private ones.",
    });
    assert.equal(revocation.changed, true);
    assert.equal(await m.isOpportunityVisible(strangerId, row.id), false,
      "with the published source revoked the whole card leaves the catalog");
    assert.equal(await m.getOpportunityDetail(strangerId, row), null);
    assert.equal(await m.countOpportunityViews(strangerId, { limit: 100, q: title }), 0,
      "and it is not counted for a stranger");
  } finally {
    await cleanup(m, {
      opportunityIds, runIds: [publicRun, privateRun],
      userIds: [publicOwner, privateOwner, strangerId], documentUrls: [url, privateUrl],
    });
  }
});

test("T13. the terms sweep finds a registry objection a published card outlived, and applies it only when asked", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "termsweep", suffix);
  const strangerId = await seedUser(m, "termsweepother", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const url = `https://example.org/${suffix}/terms-sweep`;
  const title = `Terms Sweep Climate Fellowship ${suffix}`;
  const context = { runId, url, title, suffix, text: programText(title, suffix), opportunityIds: [] };

  try {
    assert.equal(m.isIngestionAllowed(m.getSourceDefinition("ssp")), false,
      "SSP stays disabled and serves only as an offline restricted-registry fixture");
    // The registry allowed this provider when the page was fetched, so the card
    // was published honestly. Nothing about that grant was wrong at the time.
    const { bundle } = await ingest(m, runId, {
      url, title, suffix,
      text: context.text,
      sourceKey: "ssp",
      publishedAt: DECLARED_PUBLISHED_AT,
      termsStatus: "allowed",
      approvedPublishers: FIXTURE_PUBLISHER_APPROVAL,
    });
    context.opportunityIds.push(bundle.opportunity.id);
    assert.equal(bundle.source.visibility, "public");
    const before = await historyCounts(m, bundle, runId);

    const dry = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [bundle.source.id], env: {},
    });
    const item = dry.items.find((candidate) => candidate.sourceId === bundle.source.id);
    assert.ok(item, "the published source is scanned");
    assert.equal(dry.applied, false, "and the analysis writes nothing unless asked");
    assert.equal(item.sourceKey, "ssp", "the provider is read back from its own discovery event");
    assert.equal(item.termsStatusNow, "restricted", "which is how the registry states its terms today");
    assert.equal(item.termsStatusRecorded, "allowed", "while the audit trail still says what it rested on");
    assert.equal(item.demotes, true);
    assert.equal(item.decision.ruleId, "terms_not_allowed");
    const unchanged = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.id, bundle.source.id));
    assert.equal(unchanged[0].visibility, "public", "a dry run leaves the row published");
    assert.equal((await publicationEvents(m, bundle.source.id)).length, 1,
      "and records no revocation against it");

    const applied = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [bundle.source.id], apply: true, env: {},
    });
    assert.equal(applied.applied, true);
    assert.equal(applied.demoted.some((row) => row.sourceId === bundle.source.id), true);
    const after = await m.db.select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.id, bundle.source.id));
    assert.equal(after[0].visibility, "run_private", "the applied sweep takes it down");
    const events = await m.db.select().from(m.sourceEventsTable).where(and(
      eq(m.sourceEventsTable.sourceId, bundle.source.id),
      eq(m.sourceEventsTable.eventType, "publication_revoked"),
    ));
    assert.equal(events.length, 1, "audited as one revocation");
    assert.equal(events[0].details.initiatedBy, m.PUBLICATION_POLICY_INITIATOR);
    assert.equal(events[0].details.termsStatus, null,
      "the audit shape is the operator's revocation record, with the finding in its reason");
    assert.equal(events[0].details.reason.includes(m.TERMS_REEVALUATION_POLICY_VERSION), true);
    assert.equal(await m.isOpportunityVisible(strangerId, bundle.opportunity.id), false,
      "and the card leaves the shared catalog");
    assert.deepEqual(await historyCounts(m, bundle, runId), before, "with every history row intact");

    const second = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [bundle.source.id], apply: true, env: {},
    });
    assert.equal(second.demoted.some((row) => row.sourceId === bundle.source.id), false,
      "a source already taken down is not scanned again, so no second event exists");
    assert.equal(await m.getOpportunityDetail(strangerId, await opportunityRow(m, bundle.opportunity.id)), null);
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId],
      userIds: [ownerId, strangerId], documentUrls: [url],
    });
  }
});

test("T14. the sweep withdraws a removed approval and never demotes on an unstated fact", { skip }, async () => {
  const m = await loadModules();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "trustsweep", suffix);
  const runId = await makeRun(m, ownerId, "climate fellowship");
  const context = cardContext(runId, suffix, "trust-sweep");
  const host = new URL(context.url).hostname;
  const orphanUrl = `https://${host}/${suffix}/orphan`;

  try {
    const published = await publishCard(m, context);
    const visibilityOf = async (sourceId) => (await m.db
      .select().from(m.opportunitySourcesTable)
      .where(eq(m.opportunitySourcesTable.id, sourceId)))[0].visibility;

    // A second published source with no discovery event at all: the registry
    // states nothing about a provider it cannot name, which is not an objection.
    const orphanDocument = await m.recordDocument(m.db, {
      canonicalUrl: orphanUrl, title: context.title, domain: host,
      retrievedAt: NOW, textContent: context.text, publishedAt: DECLARED_PUBLISHED_AT,
      cycleState: "current",
    });
    const orphanSourceId = randomUUID();
    await m.db.insert(m.opportunitySourcesTable).values({
      id: orphanSourceId,
      opportunityId: published.bundle.opportunity.id,
      url: orphanUrl,
      title: context.title,
      domain: host,
      sourceType: "opportunity",
      sourceRole: "supporting",
      documentId: orphanDocument.document.id,
      authority: "official_primary",
      visibility: "public",
      reusePolicy: "excerpt",
      retrievedAt: NOW, firstSeenAt: NOW, lastSeenAt: NOW, lastConfirmedAt: NOW, isActive: true,
    });

    const withApproval = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [published.bundle.source.id, orphanSourceId],
      env: { APPROVED_PUBLISHER_DOMAINS: host },
    });
    const orphan = withApproval.items.find((item) => item.sourceId === orphanSourceId);
    assert.equal(orphan.sourceKey, null, "the orphan has no provider to re-read");
    assert.equal(orphan.termsStatusNow, null);
    assert.equal(orphan.demotes, false, "so the sweep holds it rather than inventing an objection");
    assert.equal(orphan.decision.ruleId, "terms_not_allowed", "and records why it cannot call it a grant");
    assert.equal(withApproval.items.find((item) => item.sourceId === published.bundle.source.id).demotes, false,
      "the healthily published source is left alone");
    assert.equal(await visibilityOf(orphanSourceId), "public", "holding means writing nothing");

    const withdrawn = await m.reevaluatePublishedSourcePolicies(m.db, {
      sourceIds: [published.bundle.source.id, orphanSourceId],
      env: {}, apply: true, initiatedBy: "operator:trust_sweep",
    });
    assert.equal(withdrawn.items.find((item) => item.sourceId === published.bundle.source.id).decision.ruleId,
      "publisher_not_trusted", "an approval the operator removed reaches every published row on that host");
    assert.equal(await visibilityOf(published.bundle.source.id), "run_private");
    assert.equal(await visibilityOf(orphanSourceId), "run_private");
    for (const sourceId of [published.bundle.source.id, orphanSourceId]) {
      const events = await m.db.select().from(m.sourceEventsTable).where(and(
        eq(m.sourceEventsTable.sourceId, sourceId),
        eq(m.sourceEventsTable.eventType, "publication_revoked"),
      ));
      assert.equal(events.length, 1, `${sourceId} carries exactly one revocation`);
      assert.equal(events[0].details.initiatedBy, "operator:trust_sweep",
        "named as the one who removed the approval");
      assert.equal(events[0].details.ruleId, "publisher_not_trusted");
    }
  } finally {
    await cleanup(m, {
      opportunityIds: context.opportunityIds, runIds: [runId], userIds: [ownerId],
      documentUrls: [context.url, orphanUrl],
    });
  }
});
