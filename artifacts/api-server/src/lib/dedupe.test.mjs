import assert from "node:assert/strict";
import test from "node:test";
import { evaluateDuplicate, normalizeIdentity } from "./dedupe.ts";

test("identical opportunities are safe to link when title, organizer, and URL match", () => {
  const result = evaluateDuplicate(
    { title: "Global Climate Fellowship 2027", organizerName: "Climate Institute", officialUrl: "https://climate.example/fellowship?utm_source=news" },
    { title: "global climate fellowship 2027", organizerName: "Climate Institute", officialUrl: "https://climate.example/fellowship" },
  );
  assert.equal(result.decision, "same");
});

test("same title and organizer on a different URL stays a possible duplicate, not an automatic merge", () => {
  const result = evaluateDuplicate(
    { title: "Summer Research School", organizerName: "Example University", officialUrl: "https://example.edu/summer-2027" },
    { title: "Summer Research School", organizerName: "Example University", officialUrl: "https://example.edu/summer-2026" },
  );
  assert.equal(result.decision, "possible_duplicate");
});

test("different editions with a year in the title are not merged automatically", () => {
  const result = evaluateDuplicate(
    { title: "Youth Innovation Prize 2026", organizerName: "Foundation A", officialUrl: "https://a.example/prize/2026" },
    { title: "Youth Innovation Prize 2027", organizerName: "Foundation A", officialUrl: "https://a.example/prize/2027" },
  );
  assert.equal(result.decision, "possible_duplicate");
});

test("same title from a different organizer is not merged", () => {
  const result = evaluateDuplicate(
    { title: "Future Leaders Program", organizerName: "Organization B", officialUrl: "https://b.example/leaders" },
    { title: "Future Leaders Program", organizerName: "Organization A", officialUrl: "https://a.example/leaders" },
  );
  assert.equal(result.decision, "possible_duplicate");
  assert.ok(result.reasons.some((reason) => reason.includes("different organizer")));
});

test("unrelated opportunities are distinct", () => {
  const result = evaluateDuplicate(
    { title: "Machine Learning Research Internship", organizerName: "Lab One", officialUrl: "https://lab-one.example/intern" },
    { title: "Community Health Volunteer Program", organizerName: "Clinic Two", officialUrl: "https://clinic-two.example/volunteer" },
  );
  assert.equal(result.decision, "distinct");
});

test("identity normalization removes punctuation, accents, and case without inventing meaning", () => {
  assert.equal(normalizeIdentity("  École & Société — 2027 "), "ecole and societe 2027");
});
