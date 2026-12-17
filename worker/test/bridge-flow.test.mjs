import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Bridge, MAX_BODY, packet } from "../src/bridge.ts";

const origin = "https://tunnel.test";
const chunk = 64 * 1024;
const admission = { visitor: "one", bulk: true, window: chunk };

function relay(t, flowControl = true) {
  const sent = [],
    releases = [],
    progress = [];
  const socket = {
    bufferedAmount: 0,
    send(data) {
      sent.push(JSON.parse(data));
    },
  };
  const bridge = new Bridge(socket, flowControl, {
    onRelease: (...args) => releases.push(args),
    onProgress: (...args) => progress.push(args),
  });
  t.after(() => bridge.disconnect());
  const request = (init = {}, slot = admission) =>
    bridge.forward(new Request(origin, init), origin, false, slot);
  const headers = (id = 1, status = 206) =>
    bridge.receive(
      JSON.stringify({ type: "response", id, status, headers: [] }),
    );
  const send = (id, length = chunk) =>
    bridge.receive(packet(id, new Uint8Array(length)).buffer);
  return { bridge, sent, socket, releases, progress, request, headers, send };
}

test("rejected reservations release exactly once and never reach the CLI", async (t) => {
  const { bridge, sent, socket, releases, request } = relay(t);
  assert.equal((await request({ signal: AbortSignal.abort() })).status, 499);
  assert.equal((await request({ headers: { upgrade: "other" } })).status, 400);
  const oversized = { headers: { "content-length": String(MAX_BODY + 1) } };
  assert.equal((await request(oversized)).status, 413);
  socket.bufferedAmount = 5 * 1024 * 1024;
  assert.equal(bridge.available, false);
  assert.equal((await request()).status, 503);
  socket.bufferedAmount = 0;
  assert.equal(bridge.available, true);
  assert.equal(bridge.size, 0);
  assert.deepEqual(sent, []);
  assert.deepEqual(
    releases.map((r) => r[2]),
    ["cancel", "error", "error", "error"],
  );
});

test("client departure cancels GET and HEAD before headers and GET during streaming", async (t) => {
  const { bridge, request, sent, releases, headers, send } = relay(t);
  for (const method of ["GET", "HEAD"]) {
    const ctrl = new AbortController();
    const result = request({ method, signal: ctrl.signal });
    ctrl.abort();
    assert.equal((await result).status, 499);
    assert.equal(bridge.size, 0);
  }
  const ctrl = new AbortController();
  const result = request({ signal: ctrl.signal });
  headers(3);
  const reader = (await result).body.getReader();
  const reading = reader.read();
  ctrl.abort();
  await assert.rejects(reading, /interrupted/);
  send(3);
  bridge.receive('{"type":"end","id":3}');
  assert.deepEqual(
    sent.filter((m) => m.type === "cancel").map((m) => m.id),
    [1, 2, 3],
  );
  assert.deepEqual(
    releases,
    Array.from({ length: 3 }, () => ["one", true, "cancel"]),
  );
  assert.equal(bridge.size, 0);
});

test("completion and timeout remove abort listeners, even on a late abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, sent, releases, headers } = relay(t);
  for (const id of [1, 2]) {
    const ctrl = new AbortController();
    const req = new Request(origin, { signal: ctrl.signal });
    const before = getEventListeners(req.signal, "abort").length;
    const result = bridge.forward(req, origin, false, admission);
    assert.equal(getEventListeners(req.signal, "abort").length, before + 1);
    if (id === 1) headers(id, 204);
    else t.mock.timers.tick(30_000);
    assert.equal((await result).status, id === 1 ? 204 : 504);
    assert.equal(getEventListeners(req.signal, "abort").length, before);
    ctrl.abort();
  }
  assert.deepEqual(
    sent.filter((m) => m.type === "cancel"),
    [{ type: "cancel", id: 2 }],
  );
  assert.deepEqual(
    releases.map((r) => r[2]),
    ["normal", "timeout"],
  );
});

test("signals on writes and upgrades do not cancel the accepted exchange", async (t) => {
  const { bridge, sent, releases, request, headers } = relay(t);
  const ctrl = new AbortController();
  const write = request({ method: "POST", signal: ctrl.signal });
  const upgrade = request({
    headers: { upgrade: "websocket" },
    signal: ctrl.signal,
  });
  ctrl.abort();
  assert.equal(bridge.size, 2);
  headers(1, 204);
  bridge.receive('{"type":"error","id":2}');
  assert.equal((await write).status, 204);
  assert.equal((await upgrade).status, 502);
  assert.deepEqual(
    sent.map((m) => m.type),
    ["request", "end", "ws_open"],
  );
  assert.deepEqual(
    releases.map((r) => r[2]),
    ["normal", "error"],
  );
  assert.equal(bridge.size, 0);
});

test("a full response may expire independently while an idle origin and a slow consumer survive", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const { bridge, sent, releases, request, headers, send } = relay(t);
  const [stuck, idle, slow] = [request(), request(), request()];
  for (const id of [1, 2, 3]) headers(id);
  const idleReader = (await idle).body.getReader();
  const slowReader = (await slow).body.getReader();
  send(1);
  send(3);
  now = 119_999;
  bridge.reap(now);
  assert.equal(bridge.size, 3);
  await slowReader.read();
  send(3);
  bridge.reap(120_000);
  assert.deepEqual(releases, [["one", true, "stalled"]]);
  assert.deepEqual(sent.at(-1), { type: "cancel", id: 1 });
  await assert.rejects((await stuck).arrayBuffer(), /interrupted/);
  assert.equal((await slowReader.read()).value.length, chunk);
  bridge.reap(1_000_000);
  send(2, 12);
  assert.equal((await idleReader.read()).value.length, 12);
  assert.equal(bridge.size, 2);
});

test("a partial drain resets the stall clock until the refill threshold is reached", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const { bridge, sent, releases, request, headers, send } = relay(t);
  const slots = [request(), request()];
  for (const id of [1, 2]) {
    headers(id);
    send(id, chunk / 8);
    send(id, chunk / 8);
    send(id, (3 * chunk) / 4);
  }
  const [partial, resumed] = (await Promise.all(slots)).map((r) =>
    r.body.getReader(),
  );
  now = 119_000;
  await partial.read();
  await resumed.read();
  await resumed.read();
  assert.deepEqual(
    sent.filter((m) => m.type === "credit"),
    [{ type: "credit", id: 2, bytes: chunk / 4 }],
  );
  bridge.reap(120_000);
  bridge.reap(238_999);
  assert.equal(bridge.size, 2);
  bridge.reap(239_000);
  assert.deepEqual(releases, [["one", true, "stalled"]]);
  assert.deepEqual(sent.at(-1), { type: "cancel", id: 1 });
  await assert.rejects(partial.read(), /interrupted/);
  bridge.reap(1_000_000);
  assert.equal((await resumed.read()).value.length, (3 * chunk) / 4);
  assert.equal(bridge.size, 1);
});

test("small windows coalesce deferred grants and invalidate them on cancellation", async (t) => {
  const { bridge, sent, releases, progress, request, headers, send } = relay(t);
  const grants = [];
  const result = request(
    {},
    { ...admission, scheduleCredit: (grant) => grants.push(grant) },
  );
  assert.equal(sent[0].window, chunk);
  headers();
  const reader = (await result).body.getReader();
  for (let i = 0; i < 4; i++) send(1, chunk / 4);
  await reader.read();
  assert.equal(grants.length, 1);
  await reader.read();
  await reader.read();
  assert.equal(grants.length, 1);
  assert.equal(sent.length, 2);
  grants[0]();
  assert.deepEqual(sent.at(-1), {
    type: "credit",
    id: 1,
    bytes: (3 * chunk) / 4,
  });
  await reader.read();
  assert.equal(grants.length, 2);
  grants[0](); // A stale callback must not spend the new reservation.
  await reader.cancel();
  grants[1]();
  assert.deepEqual(
    sent.map((m) => m.type),
    ["request", "end", "credit", "cancel"],
  );
  assert.deepEqual(
    progress,
    Array.from({ length: 4 }, () => ["one", chunk / 4]),
  );
  assert.deepEqual(releases, [["one", true, "cancel"]]);
  assert.equal(bridge.size, 0);
});

test("a deferred grant does not authorize any extra bytes until sent", async (t) => {
  const { sent, releases, request, headers, send } = relay(t);
  const grants = [];
  const result = request(
    {},
    { ...admission, scheduleCredit: (grant) => grants.push(grant) },
  );
  headers();
  const reader = (await result).body.getReader();
  send(1);
  await reader.read();
  send(1, 1);
  await assert.rejects(reader.read(), /interrupted/);
  grants[0]();
  assert.deepEqual(sent.at(-1), { type: "cancel", id: 1 });
  assert.deepEqual(releases, [["one", true, "error"]]);
});

test("a lane closing during a deferred grant does not interrupt the scheduler", async (t) => {
  const { bridge, releases, socket, request, headers, send } = relay(t);
  const grants = [];
  const result = request(
    {},
    { ...admission, scheduleCredit: (grant) => grants.push(grant) },
  );
  headers();
  const reader = (await result).body.getReader();
  send(1);
  await reader.read();
  socket.readyState = WebSocket.CLOSED;
  socket.send = () => {
    throw new Error("closed");
  };
  assert.equal(bridge.available, false);
  grants[0]();
  await assert.rejects(reader.read(), /interrupted/);
  assert.deepEqual(releases, [["one", true, "disconnect"]]);
  assert.equal(bridge.size, 0);
});

test("legacy streams keep the v1 buffer and release all slots on shutdown", async (t) => {
  const { bridge, sent, releases, request, headers, send } = relay(t, false);
  const all = Array.from({ length: 32 }, () => request());
  assert.equal("window" in sent[0], false);
  assert.equal(bridge.available, false);
  headers();
  send(1);
  send(1);
  bridge.reap(Date.now() + 120_001);
  assert.equal(bridge.size, 32);
  bridge.disconnect();
  assert.equal(bridge.size, 0);
  assert.equal(bridge.available, false);
  assert.equal(releases.length, 32);
  assert.ok(releases.every((r) => r[2] === "disconnect"));
  const [first, ...others] = await Promise.all(all);
  await assert.rejects(first.arrayBuffer(), /interrupted/);
  assert.ok(others.every((r) => r.status === 502));
});
