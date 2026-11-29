import assert from "node:assert/strict";
import test from "node:test";
import { getClerkProxyHost } from "./clerkProxyMiddleware.ts";

function withTrustProxy(value, run) {
  const previous = process.env.TRUST_PROXY;
  if (value === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous;
  }
}

test("ignores spoofed X-Forwarded-Host when no proxy is trusted", () => {
  withTrustProxy(undefined, () => {
    assert.equal(
      getClerkProxyHost({ headers: { host: "app.example.com", "x-forwarded-host": "evil.example.com" } }),
      "app.example.com",
    );
  });
});

test("uses the first X-Forwarded-Host only when TRUST_PROXY is enabled", () => {
  withTrustProxy("1", () => {
    assert.equal(
      getClerkProxyHost({ headers: { host: "internal:8080", "x-forwarded-host": "app.example.com, proxy.internal" } }),
      "app.example.com",
    );
  });
});

test("accepts array-valued X-Forwarded-Host behind a trusted proxy", () => {
  withTrustProxy("true", () => {
    assert.equal(
      getClerkProxyHost({ headers: { host: "internal:8080", "x-forwarded-host": ["app.example.com", "proxy.internal"] } }),
      "app.example.com",
    );
  });
});

test("falls back to Host when a trusted proxy sends no forwarded host", () => {
  withTrustProxy("1", () => {
    assert.equal(
      getClerkProxyHost({ headers: { host: "app.example.com" } }),
      "app.example.com",
    );
  });
});
