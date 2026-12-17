import { Bridge } from "./bridge.ts";
import { error } from "./config.ts";

const PER_CHANNEL = 32;
const RESERVED = 4;
const WAIT_LIMIT = 64;
const WAIT_MS = 750;
const KiB = 1024;

type VisitorRequest = {
  req: Request;
  visitor: string;
  bulk: boolean;
};
type Queued = VisitorRequest & {
  resolve: (res: Response | Promise<Response>) => void;
  cleanup: () => void;
};

// Deficit round robin. Each active visitor gets the same byte allowance
// per round. Carry oversized grants forward while that visitor is backlogged.
// A reader can have at most one pending grant. No data buffers live here.
export class CreditQueue {
  private turns = new Map<
    string,
    { grants: (() => number)[]; credit: number }
  >();
  private timer?: ReturnType<typeof setTimeout>;

  add(key: string, grant: () => number) {
    const turn = this.turns.get(key);
    if (turn) turn.grants.push(grant);
    else this.turns.set(key, { grants: [grant], credit: 0 });
    this.schedule();
  }

  private schedule() {
    if (this.timer === undefined && this.turns.size)
      this.timer = setTimeout(() => this.flush(), 0);
  }

  flush() {
    this.stopTimer();
    for (const [key, turn] of this.turns) {
      turn.credit += 128 * KiB;
      while (turn.credit > 0 && turn.grants.length)
        turn.credit -= turn.grants.shift()!();
      if (!turn.grants.length) this.turns.delete(key);
    }
    this.schedule();
  }

  private stopTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  close() {
    this.stopTimer();
    this.turns.clear();
  }
}

// One pool per live tunnel. A request never migrates between channels or
// gets replayed. Only idempotent reads without request bodies may wait.
export class Pool {
  private channels = new Map<Bridge, () => boolean>();
  private retry?: ReturnType<typeof setTimeout>;
  private waiting = new Set<Queued>();
  private peers = new Map<string, number>();
  private credits = new CreditQueue();
  private bulk = 0;
  private closed = false;
  private draining = false;
  private origin: string;
  private password: boolean;
  private connections: number;
  private counters = {
    admitted: 0,
    queued: 0,
    rejected: 0,
    cancelled: 0,
    stalled: 0,
    timedOut: 0,
    failed: 0,
    completed: 0,
    bytes: 0,
    peak: 0,
    peakPeers: 0,
  };

  constructor(origin: string, password: boolean, connections: number) {
    this.origin = origin;
    this.password = password;
    this.connections = connections;
  }

  attach(socket: WebSocket, flow: boolean, live: () => boolean = () => true) {
    if (this.closed || this.channels.size >= this.connections)
      throw new Error("Cannot attach channel");
    const bridge = new Bridge(socket, flow, {
      onRelease: (visitor, bulk, reason) => {
        if (bulk) this.bulk--;
        const remaining = this.count(visitor) - 1;
        if (remaining > 0) this.peers.set(visitor, remaining);
        else this.peers.delete(visitor);
        switch (reason) {
          case "normal":
            this.counters.completed++;
            break;
          case "stalled":
            this.counters.stalled++;
            break;
          case "cancel":
            this.counters.cancelled++;
            break;
          case "timeout":
            this.counters.timedOut++;
            break;
          default:
            this.counters.failed++;
        }
        if (this.waiting.size) this.drain();
      },
      onProgress: (_, bytes) => {
        this.counters.bytes += bytes;
      },
    });
    this.channels.set(bridge, live);
    // The caller must send ready before any queued requests on this lane.
    return bridge;
  }

  detach(bridge: Bridge) {
    if (this.channels.delete(bridge)) bridge.disconnect();
  }

  close() {
    this.closed = true;
    this.credits.close();
    if (this.retry !== undefined) clearTimeout(this.retry);
    for (const q of this.waiting) {
      q.cleanup();
      q.resolve(error(502, "Tunnel closed"));
    }
    for (const channel of this.channels.keys()) this.detach(channel);
  }

  private get capacity() {
    return PER_CHANNEL * this.channels.size;
  }
  private get active() {
    let n = 0;
    for (const c of this.channels.keys()) n += c.size;
    return n;
  }

  snapshot() {
    return {
      ...this.counters,
      active: this.active,
      bulk: this.bulk,
      waiting: this.waiting.size,
      channels: this.channels.size,
      capacity: this.capacity,
      reserved: RESERVED,
    };
  }

  private count(key: string) {
    return this.peers.get(key) ?? 0;
  }

  private available(bulk: boolean) {
    if (bulk && this.bulk >= this.capacity - RESERVED) return;
    let best: Bridge | undefined;
    for (const [channel, live] of this.channels) {
      if (live() && channel.available && (!best || channel.size < best.size))
        best = channel;
    }
    return best;
  }

  private reject() {
    this.counters.rejected++;
    return error(503, "Tunnel busy", { "retry-after": "1" });
  }

  private start(job: VisitorRequest, channel: Bridge) {
    const { req, visitor, bulk } = job;
    const active = this.active;
    const peers = this.peers;
    const own = this.count(visitor);
    this.counters.admitted++;
    this.counters.peak = Math.max(this.counters.peak, active + 1);
    peers.set(visitor, own + 1);
    this.counters.peakPeers = Math.max(this.counters.peakPeers, peers.size);
    if (bulk) this.bulk++;
    // At most 32 MiB of negotiated credit, even when adding lanes during
    // service. New streams use less memory under pressure. Never shrink a
    // window already advertised to the client.
    const max = Math.floor(16 / this.connections);
    const pressure =
      active >= this.capacity * 0.75 || (peers.size > 1 && own >= 4);
    const window = Math.max(1, pressure ? Math.floor(max / 2) : max) * 64 * KiB;
    return channel.forward(req, this.origin, this.password, {
      visitor,
      bulk,
      window,
      scheduleCredit: (grant) => {
        if (peers.size <= 1) grant();
        else this.credits.add(visitor, grant);
      },
    });
  }

  // A socket's bufferedAmount can fall without an exchange ending. Retry
  // only when capacity exists and that is the reason for the wait.
  private retryWhenWritable() {
    if (
      this.closed ||
      this.retry !== undefined ||
      !this.waiting.size ||
      this.active >= this.capacity
    )
      return;
    if (
      ![...this.waiting].some(
        (q) => !q.bulk || this.bulk < this.capacity - RESERVED,
      )
    )
      return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.drain();
    }, 25);
  }

  private drain() {
    if (this.draining || this.closed) return;
    this.draining = true;
    try {
      while (this.waiting.size) {
        let next: Queued | undefined;
        for (const q of this.waiting) {
          if (q.bulk && this.bulk >= this.capacity - RESERVED) continue;
          // Prefer the least represented visitor. Ties preserve arrival order.
          if (!next || this.count(q.visitor) < this.count(next.visitor))
            next = q;
        }
        if (!next) return;
        const channel = this.available(next.bulk);
        if (!channel) return;
        next.cleanup();
        next.resolve(this.start(next, channel));
      }
    } finally {
      this.draining = false;
      this.retryWhenWritable();
    }
  }

  tick(now: number) {
    for (const channel of this.channels.keys()) channel.reap(now);
    this.credits.flush();
    this.drain();
  }

  async forward(req: Request) {
    if (this.closed) return error(502, "Tunnel closed");
    const read =
      !req.headers.has("upgrade") &&
      !req.body &&
      (req.method === "GET" || req.method === "HEAD");
    const bulk =
      read &&
      req.method === "GET" &&
      (req.headers.has("range") ||
        ["video", "audio"].includes(req.headers.get("sec-fetch-dest") ?? ""));
    // The edge overwrites the key. It is never forwarded to the origin,
    // persisted, returned in statistics or used as an access control.
    const visitor = req.headers.get("x-picoport-peer") ?? "";
    const job = { req, visitor, bulk };
    if (this.waiting.size) this.drain();
    const channel = this.available(bulk);
    if (channel) return this.start(job, channel);
    if (!read || this.waiting.size >= WAIT_LIMIT - (bulk ? RESERVED : 0))
      return this.reject();
    if (req.signal.aborted) {
      this.counters.cancelled++;
      return error(499, "Visitor disconnected");
    }
    this.counters.queued++;
    return new Promise<Response>((resolve) => {
      const abort = () => {
        if (!this.waiting.has(item)) return;
        item.cleanup();
        this.counters.cancelled++;
        resolve(error(499, "Visitor disconnected"));
      };
      const timer = setTimeout(() => {
        if (!this.waiting.has(item)) return;
        item.cleanup();
        resolve(this.reject());
      }, WAIT_MS);
      const item: Queued = {
        ...job,
        resolve,
        cleanup: () => {
          this.waiting.delete(item);
          clearTimeout(timer);
          req.signal.removeEventListener("abort", abort);
        },
      };
      this.waiting.add(item);
      this.retryWhenWritable();
      req.signal.addEventListener("abort", abort, { once: true });
    });
  }
}
