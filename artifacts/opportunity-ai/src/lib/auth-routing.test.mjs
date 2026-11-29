import assert from "node:assert/strict";
import test from "node:test";
import { isAuthPath, safeReturnPath, stripBasePath } from "./auth-routing.ts";

const origin = "http://127.0.0.1:8088";

test("known application routes retain their query and hash", () => {
  assert.equal(safeReturnPath("/agent?run=123#events", origin, ""), "/agent?run=123#events");
  assert.equal(safeReturnPath("/opportunities/opp-1", origin, ""), "/opportunities/opp-1");
  assert.equal(safeReturnPath("/applications/plan-1/", origin, ""), "/applications/plan-1/");
  assert.equal(safeReturnPath("/", origin, ""), "/");
});

test("a configured base path is removed only at a path boundary", () => {
  assert.equal(stripBasePath("/workspace/agent", "/workspace"), "/agent");
  assert.equal(stripBasePath("/workspace", "/workspace"), "/");
  assert.equal(stripBasePath("/workspace-other/agent", "/workspace"), "/workspace-other/agent");
  assert.equal(safeReturnPath("/workspace/discover?field=biology", origin, "/workspace"), "/discover?field=biology");
});

test("the malformed agentundefined return path is rejected", () => {
  assert.equal(safeReturnPath("/agentundefined", origin, ""), null);
  assert.equal(safeReturnPath("/agentundefined?run=123", origin, ""), null);
});

test("unknown, authentication, and API routes cannot become return targets", () => {
  for (const value of ["/unknown", "/sign-in", "/sign-up/callback", "/api", "/api/profile", "/opportunities/", "/applications/"]) {
    assert.equal(safeReturnPath(value, origin, ""), null, value);
  }
});

test("external, protocol-relative, relative, and empty return targets are rejected", () => {
  for (const value of ["https://example.com/agent", "//example.com/agent", "agent", "", null, undefined]) {
    assert.equal(safeReturnPath(value, origin, ""), null, String(value));
  }
});

test("authentication paths honor the configured base path", () => {
  assert.equal(isAuthPath("/sign-in?redirect=%2Fagent", ""), true);
  assert.equal(isAuthPath("/workspace/sign-up#/callback", "/workspace"), true);
  assert.equal(isAuthPath("/workspace-other/sign-in", "/workspace"), false);
  assert.equal(isAuthPath("/agent", ""), false);
});
