import assert from "node:assert/strict";
import test from "node:test";
import {
  assignIndependence,
  corroborationCountsByClaim,
  countsTowardCorroboration,
  distinctIndependenceGroups,
  normalizePublisherName,
  publisherKey,
  registrableDomain,
} from "./independence.ts";

const ORG = "domain:example.org";
const NET = "domain:example.net";
const COM = "domain:example.com";

function own(hostname) {
  return publisherKey({ hostname }).key;
}

function asSource(assignment) {
  return { independenceStatus: assignment.status, independenceGroup: assignment.group };
}

test("registrable domain groups subdomains but not different organizations", () => {
  assert.equal(registrableDomain("www.example.org"), "example.org");
  assert.equal(registrableDomain("programmes.example.org"), "example.org");
  assert.equal(registrableDomain("example.ac.uk"), "example.ac.uk");
  assert.equal(registrableDomain("department.example.ac.uk"), "example.ac.uk");
  assert.equal(registrableDomain("other.org"), "other.org");
  assert.equal(normalizePublisherName("  Example   Foundation "), "example foundation");
  assert.equal(normalizePublisherName("R&D Council"), "r and d council");
});

test("publisher metadata outranks the registrable domain", () => {
  const fromMetadata = publisherKey({ hostname: "news.example.org", publisherName: "Example Foundation" });
  assert.equal(fromMetadata.key, "publisher:example foundation");
  assert.equal(fromMetadata.basis, "publisher_metadata");

  const fromDomain = publisherKey({ hostname: "news.example.org" });
  assert.equal(fromDomain.key, ORG);
  assert.equal(fromDomain.basis, "registrable_domain");
});

test("a missing publisher identity fails closed and never counts", () => {
  const assignment = assignIndependence({ ownPublisherKey: null });
  assert.equal(assignment.status, "unknown");
  assert.equal(assignment.group, null);
  assert.equal(assignment.basis, null);
  assert.equal(countsTowardCorroboration(assignment), false);
  assert.equal(distinctIndependenceGroups([asSource(assignment)]).length, 0);
});

test("two subdomains of one publisher are one independence group", () => {
  const first = assignIndependence({ ownPublisherKey: own("www.example.org") });
  const second = assignIndependence({ ownPublisherKey: own("programmes.example.org") });
  assert.equal(first.status, "independent");
  assert.equal(second.status, "independent");
  assert.equal(first.group, second.group);
  assert.equal(distinctIndependenceGroups([asSource(first), asSource(second)]).length, 1);
});

test("a declared origin makes the copy syndicated and inherits its group", () => {
  const assignment = assignIndependence({
    ownPublisherKey: own("aggregator.example.net"),
    declaredOriginKey: ORG,
  });
  assert.equal(assignment.status, "syndicated_copy");
  assert.equal(assignment.group, ORG);
  assert.equal(assignment.basis, "canonical_origin");
  assert.equal(countsTowardCorroboration(assignment), false);
});

test("declaring itself as the origin keeps the page independent", () => {
  const assignment = assignIndependence({
    ownPublisherKey: ORG,
    ownPublisherBasis: "registrable_domain",
    declaredOriginKey: ORG,
  });
  assert.equal(assignment.status, "independent");
  assert.equal(assignment.group, ORG);
});

test("a single-publisher copy cluster stays independent", () => {
  const assignment = assignIndependence({
    ownPublisherKey: ORG,
    copyCluster: { publisherKeys: [ORG], declaredOriginKeys: [] },
  });
  assert.equal(assignment.status, "independent");
  assert.equal(assignment.group, ORG);
  assert.equal(assignment.basis, "copy_cluster");
});

test("a multi-publisher cluster with no declared origin fails closed for everyone", () => {
  const cluster = { publisherKeys: [ORG, NET], declaredOriginKeys: [] };
  const first = assignIndependence({ ownPublisherKey: ORG, copyCluster: cluster });
  const second = assignIndependence({ ownPublisherKey: NET, copyCluster: cluster });
  assert.equal(first.status, "unknown");
  assert.equal(second.status, "unknown");
  assert.equal(first.group, null);
  assert.equal(second.group, null);
  assert.deepEqual(distinctIndependenceGroups([asSource(first), asSource(second)]), []);
});

test("the cluster origin resolves the whole cluster without lexicographic choice", () => {
  const cluster = { publisherKeys: [ORG, NET], declaredOriginKeys: [COM] };
  const originOwner = assignIndependence({ ownPublisherKey: COM, copyCluster: cluster });
  const other = assignIndependence({ ownPublisherKey: NET, copyCluster: cluster });
  assert.equal(originOwner.status, "independent");
  assert.equal(originOwner.group, COM);
  assert.equal(other.status, "syndicated_copy");
  assert.equal(other.group, COM);
  assert.deepEqual(distinctIndependenceGroups([asSource(originOwner), asSource(other)]), [COM]);
});

test("conflicting declared origins make every member unknown", () => {
  const cluster = { publisherKeys: [ORG, NET], declaredOriginKeys: [COM, "domain:other.io"] };
  const assignment = assignIndependence({ ownPublisherKey: ORG, copyCluster: cluster });
  assert.equal(assignment.status, "unknown");
  assert.equal(assignment.group, null);
  assert.equal(assignment.basis, "copy_cluster");
});

test("re-fetching a member with the same cluster data never changes its status", () => {
  const cluster = { publisherKeys: [ORG, NET], declaredOriginKeys: [COM] };
  const before = assignIndependence({ ownPublisherKey: NET, copyCluster: cluster });
  const after = assignIndependence({ ownPublisherKey: NET, copyCluster: cluster });
  assert.deepEqual(after, before);
});

test("distinct independence groups count only independent sources", () => {
  const independentA = assignIndependence({ ownPublisherKey: ORG });
  const independentB = assignIndependence({ ownPublisherKey: NET });
  const syndicated = assignIndependence({ ownPublisherKey: COM, declaredOriginKey: ORG });
  const unknown = assignIndependence({ ownPublisherKey: null });
  assert.deepEqual(
    distinctIndependenceGroups([
      asSource(independentA),
      asSource(independentB),
      asSource(syndicated),
      asSource(unknown),
    ]),
    [NET, ORG],
  );
});

test("a source never corroborates itself and copies add nothing", () => {
  const counts = corroborationCountsByClaim([
    { id: "c1", factKey: "deadline", valueHash: "h1", independenceStatus: "independent", independenceGroup: ORG },
    { id: "c2", factKey: "deadline", valueHash: "h1", independenceStatus: "independent", independenceGroup: ORG },
    { id: "c3", factKey: "deadline", valueHash: "h1", independenceStatus: "mirror", independenceGroup: ORG },
    { id: "c4", factKey: "deadline", valueHash: "h1", independenceStatus: "unknown", independenceGroup: null },
  ]);
  assert.equal(counts.get("c1"), 0);
  assert.equal(counts.get("c2"), 0);
  assert.equal(counts.get("c3"), 0);
  assert.equal(counts.get("c4"), 0);
});

test("each additional independent publisher group adds one corroboration", () => {
  const counts = corroborationCountsByClaim([
    { id: "a", factKey: "deadline", valueHash: "h1", independenceStatus: "independent", independenceGroup: ORG },
    { id: "b", factKey: "deadline", valueHash: "h1", independenceStatus: "independent", independenceGroup: NET },
    { id: "c", factKey: "deadline", valueHash: "h1", independenceStatus: "independent", independenceGroup: COM },
    // A different value for the same fact never corroborates.
    { id: "d", factKey: "deadline", valueHash: "h2", independenceStatus: "independent", independenceGroup: "domain:other.io" },
    // The same value under another fact key is a different group.
    { id: "e", factKey: "cost.amount", valueHash: "h1", independenceStatus: "independent", independenceGroup: NET },
  ]);
  assert.equal(counts.get("a"), 2);
  assert.equal(counts.get("b"), 2);
  assert.equal(counts.get("c"), 2);
  assert.equal(counts.get("d"), 0);
  assert.equal(counts.get("e"), 0);
});

test("a copy that is not itself independent reports no corroboration", () => {
  const counts = corroborationCountsByClaim([
    { id: "a", factKey: "deadline", valueHash: "h1", independenceStatus: "independent", independenceGroup: ORG },
    { id: "s", factKey: "deadline", valueHash: "h1", independenceStatus: "syndicated_copy", independenceGroup: ORG },
  ]);
  assert.equal(counts.get("a"), 0);
  assert.equal(counts.get("s"), 0);
});
