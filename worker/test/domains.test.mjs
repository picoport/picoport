import test from "node:test";
import assert from "node:assert/strict";
import { provision, release } from "../src/domains.ts";

const env = {
  PICOPORT_DOMAIN_TOKEN: "fake",
  PICOPORT_ACCOUNT_ID: "account",
  PICOPORT_ZONE_ID: "zone",
  PICOPORT_SERVICE: "picoport-relay",
};
const config = { name: "demo", url: "https://picoport-demo.example.org" };
const domain = {
  id: "binding",
  hostname: "picoport-demo.example.org",
  service: "picoport-relay",
  zone_id: "zone",
  environment: "production",
};
const result = (data) => Response.json({ success: true, result: data });

test("local and pre-attached routes require no privileges, other names fail closed", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", () =>
    assert.fail("unexpected Cloudflare call"),
  );
  assert.equal(await provision({ PICOPORT_LOCAL: "true" }, config), null);
  assert.equal(
    await provision({ PICOPORT_HOSTS: "player, demo" }, config),
    null,
  );
  await assert.rejects(provision({}, config));
  assert.equal(mock.mock.callCount(), 0);
});

test("never overwrite existing DNS or proceed after a failed check", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    result([{ type: "A" }]),
  );
  await assert.rejects(provision(env, config), /unavailable/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 403 }),
  );
  await assert.rejects(provision(env, config), /403/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("create an exact host, verify binding before cleanup and never delete another service", async (t) => {
  const calls = [];
  let active = domain;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, "https://api.cloudflare.com");
    assert.equal(init.redirect, "manual");
    calls.push(init.method);
    if (endpoint.pathname.endsWith("/dns_records")) {
      assert.equal(endpoint.searchParams.get("name.exact"), domain.hostname);
      return result([]);
    }
    if (init.method === "PUT") {
      const body = JSON.parse(init.body);
      assert.equal(body.override_existing_origin, false);
      assert.equal(body.hostname, domain.hostname);
      return result(domain);
    }
    assert.equal(
      endpoint.pathname,
      "/client/v4/accounts/account/workers/domains/binding",
    );
    return result(active);
  });
  const saved = await provision(env, config);
  assert.deepEqual(saved, { id: domain.id, hostname: domain.hostname });
  active = { ...domain, service: "someone-else" };
  await release(env, saved);
  assert.deepEqual(calls, ["GET", "PUT", "GET"]);
  active = domain;
  await release(env, saved);
  assert.deepEqual(calls, ["GET", "PUT", "GET", "GET", "DELETE"]);
});

test("accept empty detach responses and already detached bindings, but retry permission errors", async (t) => {
  const calls = [];
  const queue = [
    result(domain),
    new Response(null, { status: 204 }),
    new Response(null, { status: 404 }),
    result(domain),
    new Response(null, { status: 403 }),
  ];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    calls.push(init.method);
    return queue.shift();
  });
  const binding = { id: domain.id, hostname: domain.hostname };
  await release(env, binding);
  await release(env, binding);
  await assert.rejects(release(env, binding), /403/);
  assert.deepEqual(calls, ["GET", "DELETE", "GET", "GET", "DELETE"]);
});
