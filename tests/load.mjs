// Local-only streaming benchmark. See --help for the workload and pass criteria.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { sandbox } from "./fixture.mjs";

const { values } = parseArgs({
  options: {
    connections: { type: "string", default: "1" },
    viewers: { type: "string", default: "1,4,6,8,9" },
    seconds: { type: "string", default: "10" },
    "uplink-mbps": { type: "string", default: "0" },
    "rtt-ms": { type: "string", default: "0" },
    burst: { type: "boolean" },
    "stagger-ms": { type: "string", default: "0" },
    "distinct-peers": { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(`node tests/load.mjs --connections 1 --viewers 1,4,6,8,9 --seconds 10 > run.json

Starts a local Wrangler relay, a single CLI tunnel and a synthetic HTTP origin.
Use PICOPORT_TEST_BIN_DIR to select the directory of the CLI build.
--connections N     1..8 CLI WebSockets (default 1)
--viewers A,B,...   increasing stages of 1..72 viewers on the same tunnel
--seconds S         3..120 seconds of playback per viewer (default 10)
--uplink-mbps M     shared CLI upload budget, 1..2000 Mbit/s (0 = unlimited)
--rtt-ms R          extra CLI-to-relay round trip, 0..500 ms (default 0)
--burst             launch 6 short assets per viewer at startup instead of
                    6 for the stage. Periodic probes remain enabled.
--stagger-ms MS     0..1000 ms between viewer starts (default 0). Total
                    ramp time must fit in half the playback duration.
--distinct-peers    send a different TEST-NET address hint per viewer to
                    the local relay. A proxy may overwrite this header.

Each viewer receives four paced ranges totalling 15.5 Mbit/s. A healthy
stage needs every byte correct, first media bytes within 2 s, no underrun
with a 1 s buffer, short HTTP probes within 1 s, and zero active streams
on recovery within 2 s. A failed stage is recorded in the JSON report.
Progress goes to stderr. Throughput includes ramp-up and ramp-down.
overlapSeconds is the scheduled time with all viewers present.
actualOverlapSeconds measures the common data interval of all media.`);
  process.exit(0);
}

function bounded(value, name, max, min = 1) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < min || n > max)
    throw Error(`Expected ${name} between ${min} and ${max}`);
  return n;
}
const connections = bounded(values.connections, "connections", 8);
const seconds = bounded(values.seconds, "seconds", 120, 3);
const uplinkMbps = bounded(values["uplink-mbps"], "uplink-mbps", 2000, 0);
const rttMs = bounded(values["rtt-ms"], "rtt-ms", 500, 0);
const staggerMs = bounded(values["stagger-ms"], "stagger-ms", 1000, 0);
const burst = !!values.burst;
const distinctPeers = !!values["distinct-peers"];
const levels = values.viewers.split(",").map((n) => bounded(n, "viewers", 72));
if (levels.some((v, i) => i && v <= levels[i - 1]))
  throw Error("Use increasing, distinct viewer counts.");
if ((levels.at(-1) - 1) * staggerMs > seconds * 500)
  throw Error("Total ramp time must fit in half the playback duration.");
const rates = [2.96, 3.62, 5.76, 3.16].map((mbps) =>
  Math.round((mbps * 1e6) / 8),
);
if (process.platform !== "win32") {
  const fds = Number(execFileSync("/bin/sh", ["-c", "ulimit -n"]));
  // The driver and origin each need one socket per request.
  if (fds < levels.at(-1) * (rates.length + (burst ? 6 : 0)) * 2 + 64)
    throw Error("Insufficient file descriptors. Try ulimit -n 2048.");
}
const limits = {
  firstByteMs: 2000,
  bufferMs: 1000,
  probeMs: 1000,
  recoveryMs: 2000,
};
const now = () => performance.now();
const round = (n) => Number(n.toFixed(3));
const list = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const histogram = (values) => {
  const bins = Object.create(null);
  for (const key of values) bins[key] = (bins[key] ?? 0) + 1;
  return bins;
};
function p95(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length
    ? round(sorted[Math.ceil(sorted.length * 0.95) - 1])
    : null;
}

// A deterministic virtual file. Offsets distinguish streams. No stage-sized
// payloads are allocated and the sink checks every byte without retaining it.
const data = Buffer.allocUnsafe(4 * 1024 * 1024);
for (let i = 0, seed = 7; i < data.length; i += 4) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  data.writeUInt32LE(seed, i);
}
function slice(start, length) {
  const offset = start % data.length;
  return data.subarray(offset, offset + length);
}
function range(id) {
  const rate = rates[id % rates.length];
  const offset = id * 12347;
  const length = seconds * rate;
  const span = offset + "-" + (offset + length - 1);
  return {
    rate,
    offset,
    length,
    request: "bytes=" + span,
    response: "bytes " + span + "/268435456",
  };
}
function peerHeaders(viewer) {
  return distinctPeers ? { "cf-connecting-ip": "192.0.2." + (viewer + 1) } : {};
}

function mediaServer() {
  const stats = { active: 0, peak: 0, closed: 0 };
  const server = createServer((req, res) => {
    if (req.url === "/asset") return res.end(data.subarray(0, 16384));
    const match = /^\/movie\/(\d+)$/.exec(req.url);
    if (!match) return res.writeHead(404).end();
    const media = range(Number(match[1]));
    if (req.headers.range !== media.request) return res.writeHead(416).end();
    res.writeHead(206, {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": media.length,
      "Content-Range": media.response,
    });
    stats.peak = Math.max(stats.peak, ++stats.active);
    const start = now();
    let sent = 0;
    // Pace the origin so even a fast loopback reader occupies a slot for
    // the whole playback interval. Respect TCP backpressure on a slow relay.
    function send() {
      const due = Math.min(
        media.length,
        Math.ceil(((now() - start + 80) * media.rate) / 1000),
      );
      while (sent < due && !res.writableNeedDrain && !res.destroyed) {
        const chunk = slice(media.offset + sent, Math.min(65536, due - sent));
        sent += chunk.length;
        res.write(chunk);
      }
      if (sent === media.length) {
        clearInterval(clock);
        res.end();
      }
    }
    const clock = setInterval(send, 80);
    res.once("close", () => {
      clearInterval(clock);
      stats.active--;
      stats.closed++;
    });
    send();
  });
  return { server, stats };
}

async function stream({ port, host }, id) {
  const media = range(id);
  const started = now();
  let first,
    last,
    status,
    bytes = 0,
    deficit = 0;
  function result(fault) {
    const elapsed = now() - started;
    const played = bytes / media.rate;
    return {
      status: status ?? "noResponse",
      fault,
      bytes,
      played,
      firstByteMs: first === undefined ? null : first - started,
      first,
      last,
      deficit,
      // Retries or partial downloads must not score like completed playback.
      rateRatio: Math.min(1, played / Math.max(seconds, elapsed / 1000)),
    };
  }
  try {
    // Keep an error handler after headers for late aborts and socket resets.
    const res = await new Promise((resolve, reject) =>
      get(
        {
          host: "127.0.0.1",
          port,
          path: "/movie/" + id,
          headers: {
            host,
            range: media.request,
            ...peerHeaders(Math.floor(id / rates.length)),
          },
          signal: AbortSignal.timeout(
            seconds * 1000 + limits.firstByteMs + limits.bufferMs + 1000,
          ),
        },
        resolve,
      ).on("error", reject),
    );
    status = res.statusCode;
    if (status !== 206 || res.headers["content-range"] !== media.response) {
      res.destroy();
      return result(status !== 206 ? "http" : "range");
    }
    for await (const chunk of res) {
      const t = now();
      first ??= t;
      last = t;
      // Before this chunk arrived, was there enough to play from the buffer?
      deficit = Math.max(
        deficit,
        t - first - (bytes * 1000) / media.rate - limits.bufferMs,
      );
      for (let i = 0; i < chunk.length;) {
        const expected = slice(media.offset + bytes, chunk.length - i);
        if (!expected.equals(chunk.subarray(i, i + expected.length)))
          return result("data");
        bytes += expected.length;
        i += expected.length;
      }
    }
    if (bytes !== media.length) return result("length");
    if (first - started > limits.firstByteMs) return result("startup");
    return result(deficit > 0 ? "underrun" : null);
  } catch (e) {
    return result(e.code ?? "network");
  }
}

async function stage(viewers, tunnel, visit, stats, metrics) {
  const before = await metrics();
  stats.peak = stats.closed = 0;
  const url = new URL(tunnel.url);
  const rampMs = staggerMs * (viewers - 1);
  async function probe(viewer = 0) {
    const start = now();
    try {
      const { status, data: received } = await visit(tunnel.name, "/asset", {
        headers: peerHeaders(viewer),
      });
      const ms = now() - start;
      return {
        status,
        ms,
        ok:
          status === 200 &&
          ms <= limits.probeMs &&
          received.equals(data.subarray(0, 16384)),
      };
    } catch (e) {
      return { status: e.code ?? "network", ms: now() - start, ok: false };
    }
  }
  // One periodic request during playback, plus either six assets at the
  // beginning of the stage or six at each viewer's arrival.
  const short = async () => {
    await sleep(350);
    const waiting = burst ? [] : list(6, (i) => probe(i % viewers));
    for (let i = 1; i < seconds; i++) {
      await sleep(1000);
      waiting.push(probe(i % viewers));
    }
    return Promise.all(waiting);
  };
  const start = now();
  const probes = short();
  const burstProbes = [];
  const groups = await Promise.all(
    list(viewers, async (viewer) => {
      if (staggerMs && viewer) await sleep(viewer * staggerMs);
      const movies = list(rates.length, (i) =>
        stream(url, viewer * rates.length + i),
      );
      if (burst) burstProbes.push(...list(6, () => probe(viewer)));
      return Promise.all(movies);
    }),
  );
  const streams = groups.flat();
  const elapsed = now() - start;
  const assets = (await probes).concat(await Promise.all(burstProbes));
  const end = now();
  let recovery, after;
  do {
    recovery = await probe();
    after = before && (await metrics());
    if (
      !stats.active &&
      recovery.ok &&
      (!before || (after?.active === 0 && after?.waiting === 0))
    )
      break;
    await sleep(50);
  } while (now() - end < limits.recoveryMs);
  const recoveryMs = now() - end;
  let running = true;
  try {
    tunnel.checkRunning();
  } catch {
    running = false;
  }
  const recovered =
    running &&
    !stats.active &&
    recovery.ok &&
    recoveryMs <= limits.recoveryMs &&
    (!before ||
      (after?.active === 0 &&
        after?.waiting === 0 &&
        after.channels === connections));
  const relay = after && {
    channels: after.channels,
    sessionPeakPeers: after.peakPeers,
    capacity: after.capacity,
    active: after.active,
    waiting: after.waiting,
    // Counts are cumulative in the relay, but per-stage in this report.
    ...Object.fromEntries(
      [
        "admitted",
        "queued",
        "rejected",
        "cancelled",
        "stalled",
        "timedOut",
        "failed",
        "completed",
        "bytes",
      ].map((key) => [key, after[key] - before[key]]),
    ),
  };
  // A viewer needs all four videos. Use the slowest stream, not the mean.
  const viewersData = groups.map((group) => {
    return {
      ok: group.every((s) => !s.fault),
      playedSeconds: round(Math.min(...group.map((s) => s.played))),
      rateRatio: round(Math.min(...group.map((s) => s.rateRatio))),
    };
  });
  const healthy = viewersData.filter((v) => v.ok).length;
  const ratios = viewersData.map((v) => v.rateRatio);
  const sum = ratios.reduce((a, b) => a + b, 0);
  const squares = ratios.reduce((a, b) => a + b ** 2, 0);
  const total = streams.reduce((a, b) => a + b.bytes, 0);
  const actualOverlapSeconds = streams.every((s) => s.bytes > 0)
    ? Math.max(
        0,
        Math.min(...streams.map((s) => s.last)) -
          Math.max(...streams.map((s) => s.first)),
      ) / 1000
    : 0;
  return {
    viewers,
    overlapSeconds: seconds - rampMs / 1000,
    actualOverlapSeconds: round(actualOverlapSeconds),
    healthy,
    passed:
      healthy === viewers &&
      actualOverlapSeconds > 0 &&
      assets.every((a) => a.ok) &&
      recovered,
    streams: streams.length,
    targetMbps: 15.5 * viewers,
    targetAverageMbps: round(
      (15.5 * viewers * seconds) / (seconds + rampMs / 1000),
    ),
    receivedMbps: round((total * 8) / elapsed / 1000),
    mediaStatus: histogram(streams.map((s) => s.status)),
    faults: histogram(streams.flatMap((s) => (s.fault ? [s.fault] : []))),
    firstByteP95Ms: p95(streams.map((s) => s.firstByteMs)),
    worstUnderrunMs: round(Math.max(...streams.map((s) => s.deficit))),
    jainFairness: squares ? round(sum ** 2 / (viewers * squares)) : null,
    probeStatus: histogram(assets.map((a) => a.status)),
    probeP95Ms: p95(assets.map((a) => a.ms)),
    failedProbes: assets.filter((a) => !a.ok).length,
    running,
    recovered,
    recoveryMs: round(recoveryMs),
    origin: { ...stats },
    relay,
    viewersData,
  };
}

const hooks = [];
const scope = {
  after(fn) {
    hooks.push(fn);
  },
};
let closing;
function cleanup() {
  return (closing ??= (async () => {
    while (hooks.length) await hooks.pop()();
  })());
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => cleanup().finally(() => process.exit(1)));

try {
  const { start, alice, visit, api } = await sandbox(scope, {
    uplinkMbps,
    rttMs,
  });
  const { server, stats } = mediaServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  scope.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const args = connections === 1 ? [] : ["--connections", String(connections)];
  const tunnel = await start(scope, alice, server.address().port, args);
  const metrics = async () => {
    const result = await api("sessions/" + tunnel.name + "/metrics", alice);
    if (result.status === 404) return null; // Previous relay, no metrics API
    if (result.status !== 200) throw Error("Cannot read local relay counters");
    return result;
  };
  const results = [];
  for (const n of levels) {
    const run = await stage(n, tunnel, visit, stats, metrics);
    results.push(run);
    console.error(
      `${n} viewers: ${run.passed ? "PASS" : "FAIL"} · ${run.healthy} healthy · ${run.receivedMbps} Mbit/s · probes ${run.failedProbes} failed · recovery ${run.recovered}`,
    );
    if (!run.recovered) break; // don't stack new stages on a stuck origin
  }
  console.log(
    JSON.stringify(
      {
        local: true,
        node: process.version,
        connections,
        uplinkMbps,
        rttMs,
        seconds,
        burst,
        staggerMs,
        distinctPeers,
        limits,
        ratesBytesPerSecond: rates,
        highestPassing: Math.max(
          0,
          ...results.filter((r) => r.passed).map((r) => r.viewers),
        ),
        results,
      },
      null,
      2,
    ),
  );
} finally {
  await cleanup();
}
