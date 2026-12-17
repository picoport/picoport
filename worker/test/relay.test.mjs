import test from "node:test";
import assert from "node:assert/strict";
import { parseOptions, validName } from "../src/config.ts";
import { requestHeaders, responseHeaders } from "../src/headers.ts";
import { Bridge, packet } from "../src/bridge.ts";

test("name, password and lifetime validation, including DNS boundaries", () => {
  for (const n of [
    "",
    "-abc",
    "alpha.",
    "a_b",
    "a.b",
    "Mixed",
    "x-",
    "a".repeat(41),
  ]) {
    assert.equal(validName(n), false, n);
  }
  for (const n of ["1", "abc", "foo-bar", "a".repeat(40)])
    assert.ok(validName(n));
  const options = (q, password = null) =>
    parseOptions(new URL("https://picoport.test/v1/connect?" + q), password);
  for (const query of [
    "ttl=0",
    "ttl=604801",
    "ttl=2.1",
    "ttl=",
    "name=",
    "name=%2F",
  ]) {
    assert.equal(options(query), undefined);
  }
  assert.equal(options("", "plain"), undefined);
  assert.equal(options("ttl=604800").ttl, 604800);
  const a = options("");
  assert.match(a.name, /^[a-f0-9]{32}$/);
  assert.notEqual(a.name, options("").name);
  assert.equal(a.temporary, true);
  assert.equal(options("name=demo").temporary, false);
});

test("forward only relevant headers and keep browser cookies on their host", () => {
  const request = new Request("https://example.test/", {
    headers: {
      "x-real-ip": "untrusted",
      "x-forwarded-host": "untrusted",
      "cf-key": "secret",
      "x-picoport-connect": "privileged",
      "x-xpo-connect": "privileged",
      Authorization: "Basic visitor",
      "X-Test": "retained",
      Connection: "x-hop",
      "X-Hop": "hidden",
    },
  });
  assert.deepEqual(
    Object.fromEntries(requestHeaders(request, new URL(request.url), true)),
    {
      "x-test": "retained",
      "x-forwarded-host": "example.test",
      "x-forwarded-proto": "https",
    },
  );
  const reply = responseHeaders([
    ["cache-control", "public"],
    ["set-cookie", "abc=d; Domain=.test; Secure; HttpOnly"],
    ["content-length", "123"],
    ["x-picoport-secret", "hidden"],
    ["x-xpo-secret", "hidden"],
    ["clear-site-data", "*"],
  ]);
  assert.equal(reply.get("set-cookie"), "abc=d; Secure; HttpOnly");
  assert.equal(reply.get("cache-control"), "private, no-store");
  for (const name of [
    "content-length",
    "x-picoport-secret",
    "x-xpo-secret",
    "clear-site-data",
  ])
    assert.ok(!reply.has(name));
});

function tunnel() {
  const sent = [];
  const bridge = new Bridge({
    send: (data) => sent.push(JSON.parse(data)),
    bufferedAmount: 0,
  });
  const get = () =>
    bridge.forward(
      new Request("https://public.test/page"),
      "https://public.test",
      false,
    );
  const headers = (id) =>
    bridge.receive(
      JSON.stringify({ id, type: "response", headers: [], status: 200 }),
    );
  return { bridge, sent, get, headers };
}

test("stream before end, cancel only the matching exchange and ignore late data", async () => {
  const { bridge, sent, get, headers } = tunnel();
  const first = get(),
    second = get();
  headers(2);
  headers(1);
  const reader = (await second).body.getReader();
  const frame = packet(2, new Uint8Array([0, 7, 255]));
  assert.deepEqual([...frame], [0, 0, 0, 2, 0, 7, 255]);
  bridge.receive(frame.buffer);
  assert.deepEqual([...(await reader.read()).value], [0, 7, 255]);
  await reader.cancel();
  assert.deepEqual(sent.at(-1), { type: "cancel", id: 2 });
  bridge.receive(frame.buffer);
  bridge.receive(packet(1, new TextEncoder().encode("first")).buffer);
  bridge.receive('{"type":"end","id":1}');
  assert.equal(await (await first).text(), "first");
  bridge.disconnect();
});

test("parallel request cap and disconnect unblock every pending exchange", async () => {
  const { bridge, get } = tunnel();
  const pending = Array.from({ length: 32 }, get);
  assert.equal((await get()).status, 503);
  bridge.disconnect();
  assert.ok((await Promise.all(pending)).every((r) => r.status === 502));
});
