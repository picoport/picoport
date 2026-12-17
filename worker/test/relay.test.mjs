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

function tunnel(flowControl = false) {
  const sent = [];
  const bridge = new Bridge(
    {
      send: (data) => sent.push(JSON.parse(data)),
      bufferedAmount: 0,
    },
    flowControl,
  );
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

test("HTTP credit reflects bytes read, independently for each visitor", async () => {
  const { bridge, sent, get, headers } = tunnel(true);
  const first = get(),
    second = get();
  const { window } = sent[0];
  assert.equal(window, 1024 * 1024);
  headers(1);
  headers(2);
  const slow = (await first).body.getReader();
  const chunk = new Uint8Array(64 * 1024);
  const credits = () => sent.filter((m) => m.type === "credit");

  for (let i = 0; i < window / chunk.length; ++i)
    bridge.receive(packet(1, chunk).buffer);
  bridge.receive(packet(2, new TextEncoder().encode("ok")).buffer);
  bridge.receive('{"type":"end","id":2}');
  assert.equal(await (await second).text(), "ok");
  assert.deepEqual(credits(), []);
  for (let i = 0; i < 4; ++i) await slow.read();
  assert.deepEqual(credits(), [{ type: "credit", id: 1, bytes: window / 4 }]);
  // More data in flight must not trigger a second grant for the same space.
  for (let i = 0; i < 4; ++i) bridge.receive(packet(1, chunk).buffer);
  await Promise.resolve();
  assert.equal(credits().length, 1);
  await slow.cancel();
  assert.deepEqual(sent.at(-1), { type: "cancel", id: 1 });
  bridge.receive(packet(1, chunk).buffer);
  assert.equal(credits().length, 1);
});

test("bound the window even when a client ignores it", async () => {
  const { bridge, sent, get, headers } = tunnel(true);
  const response = get();
  headers(1);
  const chunk = new Uint8Array(64 * 1024);
  for (let i = 0; i <= sent[0].window / chunk.length; ++i)
    bridge.receive(packet(1, chunk).buffer);
  assert.deepEqual(sent.at(-1), { type: "cancel", id: 1 });
  await assert.rejects((await response).arrayBuffer(), /interrupted/);
});

test("v1 clients never receive window or credit frames", async () => {
  const { bridge, sent, get, headers } = tunnel();
  const response = get();
  assert.equal("window" in sent[0], false);
  headers(1);
  const reader = (await response).body.getReader();
  for (let i = 0; i < 80; i++) {
    bridge.receive(packet(1, new Uint8Array(64 * 1024)).buffer);
    await reader.read();
  }
  bridge.receive('{"type":"end","id":1}');
  assert.deepEqual(
    sent.map((m) => m.type),
    ["request", "end"],
  );
});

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

test("a client credit timeout frees its slot without disturbing other readers", async () => {
  const { bridge, get, headers, sent } = tunnel(true);
  const stalled = get();
  headers(1);
  const body = (await stalled).body;
  const chunk = new Uint8Array(64 * 1024);
  for (let i = 0; i < sent[0].window / chunk.length; i++)
    bridge.receive(packet(1, chunk).buffer);
  const pending = Array.from({ length: 31 }, get);
  assert.equal((await get()).status, 503);
  bridge.receive('{"type":"error","id":1,"message":"origin unavailable"}');
  await assert.rejects(new Response(body).arrayBuffer(), /interrupted/);
  const next = get();
  assert.equal(sent.at(-1).id, 33);
  headers(33);
  bridge.receive('{"type":"end","id":33}');
  assert.equal((await next).status, 200);
  headers(2);
  bridge.receive(packet(2, new TextEncoder().encode("ok")).buffer);
  bridge.receive('{"type":"end","id":2}');
  assert.equal(await (await pending[0]).text(), "ok");
  bridge.disconnect();
  await Promise.all(pending);
});
