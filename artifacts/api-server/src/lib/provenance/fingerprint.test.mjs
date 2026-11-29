import assert from "node:assert/strict";
import test from "node:test";
import {
  FINGERPRINT_VERSION,
  MAX_SIMHASH_DISTANCE,
  contentHash,
  copyClusterIdForHash,
  hammingDistance,
  isNearDuplicate,
  jaccardSimilarity,
  normalizeDocumentText,
  shingles,
  simhash64,
  tokenize,
} from "./fingerprint.ts";

test("content identity ignores case, whitespace, and invisible characters", () => {
  const left = "The  Fellowship\n\topens applications.";
  const right = "the fellowship opens applications.";
  assert.equal(normalizeDocumentText(left), "the fellowship opens applications.");
  assert.equal(contentHash(left), contentHash(right));
  assert.equal(simhash64(left), simhash64(right));
});

test("content identity changes when wording changes", () => {
  assert.notEqual(
    contentHash("Applications close on 31 October 2026."),
    contentHash("Applications close on 30 November 2026."),
  );
});

test("shingles and Jaccard similarity stay deterministic", () => {
  const text = "a funded climate fellowship for graduate students in europe";
  assert.deepEqual([...shingles(text, 3)], [...shingles(text, 3)]);
  assert.equal(jaccardSimilarity(text, text), 1);
  assert.ok(jaccardSimilarity(text, "an unrelated sports news article about football") < 0.2);
  assert.deepEqual(tokenize("Funded, funded! FELLOWSHIP"), ["funded", "funded", "fellowship"]);
});

test("near duplicates compare by simhash distance", () => {
  const original = "Applications for the 2026 climate fellowship close on 31 October 2026 and are free to submit.";
  const copy = "Applications for the 2026 climate fellowship close on 31 October 2026 and are free to submit!";
  assert.ok(hammingDistance(simhash64(original), simhash64(copy)) <= MAX_SIMHASH_DISTANCE);
  assert.equal(isNearDuplicate(
    { fingerprint: simhash64(original) },
    { fingerprint: simhash64(copy) },
  ), true);
  assert.equal(isNearDuplicate(
    { fingerprint: simhash64(original) },
    { fingerprint: simhash64("A completely different article about marine biology laboratories.") },
  ), false);
});

test("missing fingerprints or texts never produce a false duplicate", () => {
  assert.equal(isNearDuplicate({ fingerprint: null }, { fingerprint: null }), false);
  assert.equal(isNearDuplicate({ fingerprint: null }, { fingerprint: simhash64("text") }), false);
  assert.equal(isNearDuplicate({ fingerprint: null, text: "" }, { fingerprint: null, text: "x" }), false);
});

test("hamming distance rejects malformed fingerprints", () => {
  assert.throws(() => hammingDistance("not-a-hash", simhash64("text")), /hexadecimal/);
  assert.throws(() => hammingDistance("0000000000000001", "123"), /hexadecimal/);
});

test("copy cluster ids are stable and versioned", () => {
  const hash = contentHash("same document");
  assert.equal(copyClusterIdForHash(hash), copyClusterIdForHash(hash));
  assert.match(copyClusterIdForHash(hash), /^cc_[0-9a-f]{24}$/);
  assert.notEqual(copyClusterIdForHash(hash), copyClusterIdForHash(contentHash("other document")));
  assert.equal(FINGERPRINT_VERSION, "fingerprint-1");
});
