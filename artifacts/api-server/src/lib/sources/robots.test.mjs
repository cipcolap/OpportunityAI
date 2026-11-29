import assert from "node:assert/strict";
import test from "node:test";
import { SourcePageError } from "../research-source.ts";
import {
  assertSourceRobotsAllowed,
  fetchRobotsTxt,
  robotsAllows,
} from "./robots.ts";
import { SourceAdapterError } from "./types.ts";

test("specific user-agent rules take precedence over wildcard rules", () => {
  const robots = [
    "User-agent: *",
    "Disallow: /",
    "",
    "User-agent: OpportunityAI",
    "Allow: /programs/",
    "Disallow: /programs/private",
  ].join("\n");

  assert.equal(robotsAllows(robots, "/programs/fellowship"), true);
  assert.equal(robotsAllows(robots, "/programs/private/1"), false);
  assert.equal(robotsAllows(robots, "/other"), true);
  assert.equal(robotsAllows(robots, "/other", "Other research bot"), false);
});

test("the longest matching allow or disallow pattern wins", () => {
  const robots = [
    "User-agent: *",
    "Disallow: /programs",
    "Allow: /programs/",
    "Disallow: /programs/public/",
    "Allow: /programs/public/fellowship",
  ].join("\n");

  assert.equal(robotsAllows(robots, "/programs"), false);
  assert.equal(robotsAllows(robots, "/programs/archive"), true);
  assert.equal(robotsAllows(robots, "/programs/public/archive"), false);
  assert.equal(robotsAllows(robots, "/programs/public/fellowship"), true);
});

test("wildcards, end anchors, empty disallows, and missing rules are respected", () => {
  const robots = [
    "User-agent: *",
    "Disallow:",
    "Disallow: /*.pdf$",
    "Disallow: /private/*/notes$",
  ].join("\n");

  assert.equal(robotsAllows(robots, "/open"), true);
  assert.equal(robotsAllows(robots, "/files/handbook.pdf"), false);
  assert.equal(robotsAllows(robots, "/files/handbook.pdf?download=1"), true);
  assert.equal(robotsAllows(robots, "/private/2026/notes"), false);
  assert.equal(robotsAllows(robots, "/private/2026/notes/extra"), true);
  assert.equal(robotsAllows("", "/open"), true);
});

test("equal-specificity rules allow access when any matching rule allows it", () => {
  const robots = [
    "User-agent: *",
    "Disallow: /program",
    "Allow: /program",
    "Disallow: /programs",
  ].join("\n");

  assert.equal(robotsAllows(robots, "/program"), true);
  assert.equal(robotsAllows(robots, "/programs/one"), false);
});

test("robots.txt 404 and 410 responses allow retrieval", async () => {
  for (const status of [404, 410]) {
    const result = await fetchRobotsTxt("https://example.org/program", {
      fetchPage: async () => {
        throw new SourcePageError(`HTTP ${status}`, status);
      },
    });
    assert.deepEqual(result, {
      text: "",
      finalUrl: "https://example.org/robots.txt",
    });
  }
});

test("robots.txt uses bounded plain-text retrieval options", async () => {
  let requestedUrl = "";
  let receivedOptions;
  const result = await fetchRobotsTxt("https://example.org/program", {
    timeoutMs: 1234,
    fetchPage: async (url, options) => {
      requestedUrl = url;
      receivedOptions = options;
      return {
        finalUrl: "https://example.org/robots.txt",
        title: "Robots",
        domain: "example.org",
        retrievedAt: new Date(),
        textContent: "User-agent: *\nDisallow: /private\n",
        links: [],
      };
    },
  });

  assert.equal(requestedUrl, "https://example.org/robots.txt");
  assert.equal(receivedOptions.maxBytes, 100_000);
  assert.equal(receivedOptions.timeoutMs, 1234);
  assert.equal(receivedOptions.minTextLength, 0);
  assert.deepEqual(receivedOptions.allowedContentTypes, ["text/plain"]);
  assert.equal(result.text, "User-agent: *\nDisallow: /private\n");
});

test("robots.txt redirects must remain on the source origin", async () => {
  await assert.rejects(
    () => fetchRobotsTxt("https://example.org/program", {
      fetchPage: async () => ({
        finalUrl: "https://other.example/robots.txt",
        title: "Robots",
        domain: "other.example",
        retrievedAt: new Date(),
        textContent: "",
        links: [],
      }),
    }),
    (error) => error instanceof SourcePageError && error.status === 302,
  );

  await assert.rejects(
    () => assertSourceRobotsAllowed(
      "https://example.org/program",
      async () => ({
        text: "User-agent: *\nAllow: /",
        finalUrl: "https://other.example/robots.txt",
      }),
    ),
    (error) => error instanceof SourceAdapterError && error.code === "blocked",
  );
});

test("robots checks enforce the full path and query and fail closed on transport errors", async () => {
  let requestedUrl = "";
  await assert.rejects(
    () => assertSourceRobotsAllowed(
      "https://example.org/private/program?mode=restricted",
      async (url) => {
        requestedUrl = url;
        return {
          text: "User-agent: *\nDisallow: /*mode=restricted\n",
          finalUrl: url,
        };
      },
    ),
    (error) => error instanceof SourceAdapterError
      && error.code === "terms_restricted"
      && error.retryable === false,
  );
  assert.equal(requestedUrl, "https://example.org/robots.txt");

  await assert.rejects(
    () => fetchRobotsTxt("https://example.org/program", {
      fetchPage: async () => {
        throw new SourcePageError("Source host could not be resolved.");
      },
    }),
    (error) => error instanceof SourcePageError
      && /could not be resolved/.test(error.message),
  );
});
