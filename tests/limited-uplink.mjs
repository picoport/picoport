import { once } from "node:events";
import { connect, createServer } from "node:net";

const loopback = "127.0.0.1";
const MiB = 1024 * 1024;

// Packets share a propagation delay, not a per-chunk sleep. Several may be
// in flight at once. Stop reading on either queue bound and honor write HWM.
function direction(source, target, delay, highWater, resumeAt) {
  const queue = [];
  let buffered = 0;
  let ended = false;
  source.on("data", (chunk) => {
    queue.push({ chunk, due: performance.now() + delay });
    buffered += chunk.length;
    if (buffered >= highWater || queue.length >= 512) source.pause();
  });
  source.on("end", () => {
    ended = true;
    if (!buffered) target.end();
  });
  function ready(now) {
    return (
      queue.length &&
      queue[0].due <= now &&
      !target.destroyed &&
      !target.writableNeedDrain
    );
  }
  function send(now, limit) {
    let written = 0;
    while (written < limit && ready(now)) {
      const item = queue[0];
      const n = Math.min(item.chunk.length, limit - written);
      target.write(item.chunk.subarray(0, n));
      written += n;
      buffered -= n;
      if (n === item.chunk.length) queue.shift();
      else item.chunk = item.chunk.subarray(n);
    }
    if (!buffered && ended) target.end();
    if (
      !ended &&
      source.isPaused() &&
      buffered < resumeAt &&
      queue.length < 256
    )
      source.resume();
    return written;
  }
  return { ready, send };
}

// Test-only TCP link between the CLI and the local Worker. The virtual link
// charges actual WebSocket bytes, including handshakes and control frames.
// A zero bitrate means unlimited bandwidth (delay-only experiment).
export async function limitedUplink(t, targetPort, mbps = 0, rttMs = 0) {
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535)
    throw Error("Invalid loopback target port");
  if (
    !Number.isFinite(mbps) ||
    mbps < 0 ||
    mbps > 10000 ||
    !Number.isFinite(rttMs) ||
    rttMs < 0 ||
    rttMs > 2000
  )
    throw Error("Expected 0..10000 Mbit/s and 0..2000 ms RTT");
  const rate = mbps * 125; // decimal Mbit/s to bytes per millisecond
  const delay = rttMs / 2;
  const highWater = rate
    ? Math.max(256 * 1024, Math.min(8 * MiB, rate * (delay + 20)))
    : 8 * MiB;
  // Resume early enough to keep one propagation delay's worth of data in
  // flight while the next TCP reads arrive. Avoid a stop-and-wait bottleneck.
  const resumeAt = rate
    ? Math.max(highWater / 2, highWater - rate * 10)
    : 4 * MiB;
  const links = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const worker = connect({
      host: loopback,
      port: targetPort,
      allowHalfOpen: true,
    });
    const link = {
      up: direction(client, worker, delay, highWater, resumeAt),
      down: direction(worker, client, delay, 8 * MiB, 4 * MiB),
      close() {
        links.delete(link);
        client.destroy();
        worker.destroy();
      },
    };
    links.add(link);
    for (const socket of [client, worker]) {
      socket.setNoDelay(true);
      socket.on("error", link.close);
      socket.on("close", () => {
        if (!socket.readableEnded || (client.destroyed && worker.destroyed))
          link.close();
      });
    }
  });
  server.maxConnections = 16;
  server.listen(0, loopback);
  await once(server, "listening");

  let last = performance.now();
  let budget = 0;
  let turn = 0;
  // A single bucket across all channels. At most ten milliseconds of unused
  // capacity can carry over. Redistribute unused shares among backlogged lanes.
  const timer = setInterval(() => {
    const now = performance.now();
    budget = rate
      ? Math.min(Math.max(1, rate * 10), budget + (now - last) * rate)
      : Infinity;
    last = now;
    let active = [];
    for (const { up, down } of links) {
      if (down.ready(now)) down.send(now, Infinity);
      if (up.ready(now)) active.push(up);
    }
    // Rotate any leftover bytes too, even below one byte per lane per tick.
    if (active.length > 1)
      active.push(...active.splice(0, turn % active.length));
    while (budget >= 1 && active.length) {
      const share = Math.max(1, Math.floor(budget / active.length));
      for (const up of active) {
        if (budget < 1) break;
        budget -= up.send(now, share);
        turn++;
      }
      active = active.filter((up) => up.ready(now));
    }
  }, 1);
  t.after(async () => {
    clearInterval(timer);
    for (const link of links) link.close();
    await new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}
