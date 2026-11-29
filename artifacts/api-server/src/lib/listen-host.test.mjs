import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { listenHost } from "./listen-host.ts";

function boundAddress(host) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => res.end("ok"));
    server.once("error", reject);
    const finish = () => {
      const address = server.address();
      server.close(() => resolve(address));
    };
    if (host === undefined) server.listen(0, finish);
    else server.listen(0, host, finish);
  });
}

test("only an exact production NODE_ENV keeps the platform default bind", () => {
  assert.equal(listenHost("production"), undefined);
});

test("every other environment is restricted to loopback, including unknown values", () => {
  for (const nodeEnv of ["development", "test", "staging", "", "PRODUCTION", "Production", undefined]) {
    assert.equal(listenHost(nodeEnv), "127.0.0.1", `${String(nodeEnv)} must not bind every interface`);
  }
});

test("a development server really listens on loopback only", async () => {
  const address = await boundAddress(listenHost("development"));
  assert.equal(address.address, "127.0.0.1");
  assert.equal(address.family, "IPv4");
});

test("a production server binds exactly what the platform default binds", async () => {
  const chosen = await boundAddress(listenHost("production"));
  const platformDefault = await boundAddress(undefined);
  assert.equal(chosen.address, platformDefault.address);
  assert.equal(chosen.family, platformDefault.family);
  assert.notEqual(chosen.address, "127.0.0.1");
});