import test from "node:test";
import assert from "node:assert/strict";
import { Pool, CreditQueue } from "../src/pool.ts";

const origin = "https://public.test";
function setup(t, count = 1) {
  const pool = new Pool(origin, false, count);
  t.after(() => pool.close());
  const lanes = Array.from({ length: count }, () => {
    const requests = [];
    const bridge = pool.attach(
      {
        bufferedAmount: 0,
        send(raw) {
          const frame = JSON.parse(raw);
          if (frame.type === "request") requests.push(frame);
        },
      },
      true,
    );
    const finish = (id) =>
      bridge.receive(
        JSON.stringify({ type: "response", id, headers: [], status: 204 }),
      );
    return { requests, bridge, finish };
  });
  const send = (path, peer = "shared", bulk = true, opts = {}) =>
    pool.forward(
      new Request(origin + "/" + path, {
        headers: {
          "x-picoport-peer": peer,
          ...(bulk ? { range: "bytes=0-" } : {}),
        },
        ...opts,
      }),
    );
  return { pool, lanes, send };
}

test("media overload preserves reserved slots and admits the least represented peer first", async (t) => {
  const {
    pool,
    lanes: [a],
    send,
  } = setup(t);
  const active = Array.from({ length: 28 }, (_, i) => send("a" + i));
  const waiting = send("late");
  const other = send("other", "independent");
  assert.equal(pool.snapshot().waiting, 2);
  const assets = Array.from({ length: 4 }, () =>
    send("asset", "reader", false),
  );
  assert.equal(a.requests.length, 32);
  assert.equal(a.requests[28].path, "/asset");
  assert.equal(a.requests[0].window, 1024 * 1024);
  assert.equal(a.requests[27].window, 512 * 1024);
  a.finish(1);
  assert.equal(a.requests.at(-1).path, "/other");
  a.finish(2);
  assert.equal(a.requests.at(-1).path, "/late");
  for (let i = 3; i <= 34; i++) a.finish(i);
  assert.ok(
    (await Promise.all([...active, ...assets, waiting, other])).every(
      (r) => r.status === 204,
    ),
  );
  assert.equal(pool.snapshot().active, 0);
  assert.equal(pool.snapshot().completed, 34);
  assert.equal(pool.snapshot().queued, 2);
  assert.doesNotMatch(
    JSON.stringify(pool.snapshot()),
    /shared|reader|independent/,
  );
});

test("bounded queue, no replay of writes, abort, timeout and tunnel shutdown", async (t) => {
  const {
    pool,
    lanes: [a],
    send,
  } = setup(t);
  const active = Array.from({ length: 32 }, () => send("active", "a", false));
  const ac = new AbortController();
  const aborted = send("cancel", "a", true, { signal: ac.signal });
  ac.abort();
  assert.equal((await aborted).status, 499);
  assert.equal(pool.snapshot().waiting, 0);
  assert.equal(
    (await send("post", "a", false, { method: "POST" })).status,
    503,
  );
  const pending = Array.from({ length: 60 }, () => send("queued"));
  assert.equal((await send("extra")).status, 503);
  const last = Array.from({ length: 4 }, () => send("short", "b", false));
  assert.equal(pool.snapshot().waiting, 64);
  assert.equal((await send("overflow", "b", false)).status, 503);
  const expired = await pending[0];
  assert.equal(expired.status, 503);
  assert.equal(expired.headers.get("retry-after"), "1");
  pool.close();
  assert.equal(pool.snapshot().waiting, 0);
  assert.equal(pool.snapshot().active, 0);
  assert.equal(a.requests.length, 32);
  assert.ok((await Promise.all(active)).every((r) => r.status === 502));
  assert.ok(
    (await Promise.all([...pending, ...last])).every((r) =>
      [502, 503].includes(r.status),
    ),
  );
});

test("per-channel IDs, bounded windows and removal of a secondary", async (t) => {
  const { pool, lanes, send } = setup(t, 8);
  const all = Array.from({ length: 256 }, (_, i) =>
    send(String(i), "a", i < 252),
  );
  assert.equal(pool.snapshot().capacity, 256);
  assert.equal(pool.snapshot().peak, 256);
  const total = lanes
    .flatMap((l) => l.requests)
    .reduce((n, r) => n + r.window, 0);
  assert.ok(total <= 32 * 1024 ** 2);
  for (const l of lanes) {
    assert.equal(l.requests.length, 32);
    assert.equal(l.requests[0].id, 1);
    assert.equal(l.requests[0].window, 128 * 1024);
    assert.equal(l.requests[31].window, 64 * 1024);
  }
  const removed = lanes.pop();
  pool.detach(removed.bridge);
  assert.equal(pool.snapshot().capacity, 224);
  for (const l of lanes) for (const r of l.requests) l.finish(r.id);
  const replies = await Promise.all(all);
  assert.equal(replies.filter((r) => r.status === 502).length, 32);
  assert.equal(replies.filter((r) => r.status === 204).length, 224);
  assert.equal(pool.snapshot().bulk, 0);
  assert.equal(pool.snapshot().active, 0);
});

test("grant turns rotate between visitors and shutdown discards unissued credit", () => {
  const q = new CreditQueue(),
    seen = [];
  for (const peer of ["a", "a", "a", "b", "b", "c"])
    q.add(peer, () => {
      seen.push(peer);
      return 128 * 1024;
    });
  q.flush();
  q.flush();
  q.flush();
  assert.deepEqual(seen, ["a", "b", "c", "a", "b", "a"]);
  q.add("a", () => assert.fail("grant after shutdown"));
  q.close();
  q.flush();
});

test("reads waiting on the socket buffer wake without a completed exchange", async (t) => {
  const pool = new Pool(origin, false, 1);
  t.after(() => pool.close());
  const socket = {
    bufferedAmount: 5 * 1024 * 1024,
    send(text) {
      const frame = JSON.parse(text);
      if (frame.type === "end")
        queueMicrotask(() =>
          lane.receive(
            JSON.stringify({
              type: "response",
              id: frame.id,
              status: 204,
              headers: [],
            }),
          ),
        );
    },
  };
  const lane = pool.attach(socket, true);
  const pending = pool.forward(new Request(origin));
  assert.equal(pool.snapshot().waiting, 1);
  socket.bufferedAmount = 0;
  assert.equal((await pending).status, 204);
  assert.equal(pool.snapshot().rejected, 0);
  assert.equal(pool.snapshot().active, 0);
});

test("a large grant counts against the visitor's next round", () => {
  const q = new CreditQueue(),
    seen = [];
  for (const [key, bytes] of [
    ["a", 256],
    ["a", 64],
    ["b", 64],
    ["b", 64],
    ["b", 64],
  ])
    q.add(key, () => {
      seen.push(key);
      return bytes * 1024;
    });
  q.flush();
  assert.deepEqual(seen, ["a", "b", "b"]);
  q.flush();
  assert.deepEqual(seen, ["a", "b", "b", "b"]);
  q.flush();
  assert.deepEqual(seen, ["a", "b", "b", "b", "a"]);
  q.close();
});
