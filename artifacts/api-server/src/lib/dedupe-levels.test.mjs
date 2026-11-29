import assert from "node:assert/strict";
import test from "node:test";
import { duplicateLevel, evaluateDuplicate } from "./dedupe.ts";

const base = {
  title: "Global Climate Fellowship 2027",
  organizerName: "Climate Institute",
  officialUrl: "https://climate.example/fellowship",
};

test("the same URL seen through two sources is an exact duplicate", () => {
  const foundBySecondSource = { ...base, officialUrl: "https://climate.example/fellowship?utm_source=catalog" };
  assert.equal(evaluateDuplicate(foundBySecondSource, base).decision, "same");
  assert.equal(duplicateLevel(foundBySecondSource, base), "exact_duplicate");
});

test("the same URL with a conflicting title is only a probable duplicate", () => {
  const conflicted = { ...base, title: "Summer Research School" };
  assert.equal(evaluateDuplicate(conflicted, base).decision, "possible_duplicate");
  assert.equal(duplicateLevel(conflicted, base), "probable_duplicate");
});

test("the same title from different organizers is never merged", () => {
  const otherOrganizer = { ...base, organizerName: "Another Institute", officialUrl: "https://another.example/fellowship" };
  assert.equal(evaluateDuplicate(otherOrganizer, base).decision, "possible_duplicate");
  assert.equal(duplicateLevel(otherOrganizer, base), "possible_duplicate");
});

test("the same program in different years is possible, not exact", () => {
  const nextEdition = {
    title: "Global Climate Fellowship 2028",
    organizerName: "Climate Institute",
    officialUrl: "https://climate.example/fellowship-2028",
  };
  assert.equal(evaluateDuplicate(nextEdition, base).decision, "possible_duplicate");
  assert.equal(duplicateLevel(nextEdition, base), "possible_duplicate");
  assert.equal(duplicateLevel({ ...base, officialUrl: "https://climate.example/2026" }, base), "probable_duplicate");
});

test("different programs from the same organizer stay distinct", () => {
  const oceanGrant = {
    title: "Ocean Research Grant",
    organizerName: "Climate Institute",
    officialUrl: "https://climate.example/ocean-grant",
  };
  assert.equal(evaluateDuplicate(oceanGrant, base).decision, "distinct");
  assert.equal(duplicateLevel(oceanGrant, base), "distinct");
});

test("similar names with different programs and organizers stay distinct", () => {
  const similar = {
    title: "Global Climate Fellowship",
    organizerName: "Another Institute",
    officialUrl: "https://another.example/fellowship",
  };
  assert.equal(evaluateDuplicate(similar, base).decision, "distinct");
  assert.equal(duplicateLevel(similar, base), "distinct");
});

test("tracking parameters alone never create a new opportunity", () => {
  for (const url of [
    "https://climate.example/fellowship?utm_source=news",
    "https://climate.example/fellowship?fbclid=123",
    "https://climate.example/fellowship/?gclid=abc#apply",
  ]) {
    assert.equal(evaluateDuplicate({ ...base, officialUrl: url }, base).decision, "same", url);
    assert.equal(duplicateLevel({ ...base, officialUrl: url }, base), "exact_duplicate", url);
  }
});
