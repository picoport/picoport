import { error } from "./config.ts";
import { requestHeaders, responseHeaders } from "./headers.ts";

const MiB = 1024 * 1024;
export const MAX_BODY = 8 * MiB;
const CHUNK = 64 * 1024;
const MAX_QUEUE = 4 * MiB;
const MAX_CONNECTIONS = 32;
// Bound each HTTP stream independently, including bytes still on the wire.
const WINDOW = MiB;
const STALLED_MS = 120_000;

type Reason =
  "normal" | "cancel" | "timeout" | "stalled" | "error" | "disconnect";

type Hooks = {
  onRelease?: (visitor: string, bulk: boolean, reason: Reason) => void;
  onProgress?: (visitor: string, bytes: number) => void;
};

type Admission = {
  visitor: string;
  bulk: boolean;
  window: number;
  scheduleCredit?: (grant: () => number) => void;
};

type Exchange = {
  reply: (res: Response) => void;
  method: string;
  upgrade: boolean;
  timer: ReturnType<typeof setTimeout>;
  body?: ReadableStreamDefaultController<Uint8Array>;
  admission?: Admission;
  cleanup?: () => void;
  blocked?: { since: number; free: number };
  refill: number;
  credit?: number;
  socket?: WebSocket;
  protocols?: string[];
};

// A reader may drain less than one refill and then disappear. In that case
// the queue has a little space but the CLI cannot send even one more byte.
// Only an actual change in available space restarts the stall clock.
function observeQueue(item: Exchange, now?: number) {
  const free = item.body?.desiredSize;
  if (
    free == null ||
    (free > 0 && (item.credit !== 0 || free >= item.refill))
  ) {
    item.blocked = undefined;
  } else if (item.blocked?.free !== free) {
    item.blocked = { since: now ?? Date.now(), free };
  }
}

export function packet(id: number, bytes: Uint8Array) {
  const frame = new Uint8Array(bytes.byteLength + 4);
  new DataView(frame.buffer).setUint32(0, id);
  frame.set(bytes, 4);
  return frame;
}

// One bridge belongs to exactly one CLI WebSocket. IDs never cross sessions.
export class Bridge {
  private channel: WebSocket;
  private next = 0;
  private pending = new Map<number, Exchange>();
  private flowControl: boolean;
  private hooks: Hooks;
  private closed = false;
  constructor(channel: WebSocket, flowControl = false, hooks: Hooks = {}) {
    this.channel = channel;
    this.flowControl = flowControl;
    this.hooks = hooks;
  }

  get size() {
    return this.pending.size;
  }

  get available() {
    return (
      !this.closed &&
      (this.channel.readyState === undefined ||
        this.channel.readyState === WebSocket.OPEN) &&
      this.size < MAX_CONNECTIONS &&
      (this.channel.bufferedAmount ?? 0) <= MAX_QUEUE
    );
  }

  private send(message: object) {
    this.channel.send(JSON.stringify(message));
  }

  private release(admission: Admission | undefined, reason: Reason) {
    if (admission)
      this.hooks.onRelease?.(admission.visitor, admission.bulk, reason);
  }

  private remove(id: number, reason: Reason, notify?: "cancel" | "ws_close") {
    const item = this.pending.get(id);
    if (item) {
      this.pending.delete(id);
      clearTimeout(item.timer);
      item.cleanup?.();
      // The pool may admit another exchange immediately. Retire this ID at
      // the CLI first so the two ends agree on the available capacity.
      if (notify) {
        try {
          this.send({ type: notify, id });
        } catch {
          // A closing control socket will discard its in-flight jobs.
        }
      }
      this.release(item.admission, reason);
    }
    return item;
  }

  private fail(
    id: number,
    response = error(502, "Origin unavailable"),
    cancel = false,
    reason: Reason = "error",
  ) {
    const item = this.remove(id, reason, cancel ? "cancel" : undefined);
    if (!item) return;
    item.reply(response);
    item.body?.error(new Error("Tunnel interrupted"));
    item.socket?.close(1011, "Tunnel interrupted");
  }

  disconnect() {
    this.closed = true;
    for (const id of this.pending.keys())
      this.fail(id, undefined, false, "disconnect");
  }

  // Sweep from the tunnel heartbeat. An idle origin (e.g. SSE) has an empty
  // queue and must not expire just because it has been quiet for a while.
  reap(now: number) {
    for (const [id, item] of this.pending) {
      if (!item.blocked) continue;
      observeQueue(item, now);
      if (item.blocked && now - item.blocked.since >= STALLED_MS)
        this.fail(id, undefined, true, "stalled");
    }
  }

  async forward(
    req: Request,
    origin: string,
    password: boolean,
    admission?: Admission,
  ) {
    // The caller has already reserved capacity, including for requests that
    // fail validation before receiving an exchange ID.
    const reject = (
      status: number,
      message: string,
      reason: Reason = "error",
    ) => {
      this.release(admission, reason);
      return error(status, message);
    };
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (req.headers.has("upgrade") && !upgrade)
      return reject(400, "Invalid upgrade");
    if (Number(req.headers.get("content-length")) > MAX_BODY)
      return reject(413, "Request too large");
    const signal =
      !upgrade && (req.method === "GET" || req.method === "HEAD")
        ? req.signal
        : undefined;
    if (signal?.aborted) return reject(499, "Visitor disconnected", "cancel");
    if (!this.available) return reject(503, "Tunnel busy");
    let url: URL;
    let headers: ReturnType<typeof requestHeaders>;
    try {
      url = new URL(req.url);
      headers = requestHeaders(req, new URL(origin), password);
    } catch {
      return reject(400, "Invalid request");
    }
    const path = url.pathname + url.search;
    do {
      this.next = (this.next + 1) >>> 0;
    } while (!this.next || this.pending.has(this.next));
    const id = this.next;
    const window =
      this.flowControl && !upgrade ? (admission?.window ?? WINDOW) : undefined;
    if (
      window !== undefined &&
      (!Number.isInteger(window) || window < CHUNK || window > WINDOW)
    )
      return reject(500, "Invalid response window");
    const response = new Promise<Response>((reply) => {
      const timer = setTimeout(
        () => this.fail(id, error(504, "Origin timed out"), true, "timeout"),
        30000,
      );
      const item: Exchange = {
        reply,
        timer,
        admission,
        method: req.method,
        upgrade,
        credit: window,
        refill: Math.ceil((window ?? MAX_QUEUE) / 4),
        protocols: req.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .map((p) => p.trim()),
      };
      this.pending.set(id, item);
      if (signal) {
        const abort = () => {
          if (this.pending.get(id) === item)
            this.fail(id, error(499, "Visitor disconnected"), true, "cancel");
        };
        signal.addEventListener("abort", abort, { once: true });
        item.cleanup = () => signal.removeEventListener("abort", abort);
      }
    });
    try {
      if (upgrade) {
        this.send({ type: "ws_open", id, path, headers });
      } else {
        this.send({
          type: "request",
          id,
          method: req.method,
          path,
          headers,
          window,
        });
        if (req.body) {
          let count = 0;
          for await (const bytes of req.body) {
            // Drain the remainder of an oversized chunked upload without
            // buffering it. The outer Worker may still be piping to this DO.
            if (count > MAX_BODY) continue;
            if (!this.pending.has(id)) break;
            count += bytes.byteLength;
            if (count > MAX_BODY) {
              this.fail(id, error(413, "Request too large"), true);
              continue;
            }
            for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
              if (this.channel.bufferedAmount > MAX_BODY)
                throw new Error("Overloaded");
              this.channel.send(
                packet(id, bytes.subarray(offset, offset + CHUNK)),
              );
            }
          }
        }
        if (this.pending.has(id)) this.send({ type: "end", id });
      }
    } catch {
      this.fail(id, error(502, "Upload interrupted"), true);
    }
    return response;
  }

  // Throws on invalid control frames. The enclosing Tunnel closes that client.
  receive(data: string | ArrayBuffer) {
    if (typeof data !== "string") {
      const id = new DataView(data).getUint32(0);
      const item = this.pending.get(id);
      if (!item) return;
      const bytes = new Uint8Array(data, 4);
      if (
        item.socket &&
        bytes.byteLength <= MiB &&
        item.socket.bufferedAmount <= MAX_QUEUE
      ) {
        item.socket.send(bytes);
      } else if (
        item.body &&
        bytes.byteLength <= CHUNK &&
        (item.credit === undefined || bytes.byteLength <= item.credit) &&
        (item.body.desiredSize ?? 0) > 0
      ) {
        if (item.credit !== undefined) item.credit -= bytes.byteLength;
        item.body.enqueue(bytes);
        observeQueue(item);
        if (item.admission)
          this.hooks.onProgress?.(item.admission.visitor, bytes.byteLength);
      } else {
        this.fail(id, error(502, "Invalid or overloaded stream"), true);
      }
      return;
    }
    const message = JSON.parse(data);
    const { type, id } = message;
    if (type === "ping") {
      this.send({ type: "pong" });
      return "ping";
    }
    const item = this.pending.get(id);
    if (!item) return;
    switch (type) {
      case "response": {
        if (item.upgrade || item.body) throw new Error("Unexpected response");
        clearTimeout(item.timer);
        const headers = responseHeaders(message.headers);
        const status = message.status;
        const empty =
          item.method === "HEAD" || [204, 205, 304].includes(status);
        const body = empty ? null : this.responseBody(id, item);
        item.reply(
          new Response(body, { status, headers, encodeBody: "manual" }),
        );
        if (empty) this.remove(id, "normal");
        break;
      }
      case "end":
        if (!item.body) throw new Error("Response missing");
        this.remove(id, "normal");
        item.body.close();
        break;
      case "error":
        this.fail(id);
        break;
      case "ws_ready":
        this.upgrade(id, item, message.protocol);
        break;
      case "ws_text":
        if (
          !item.socket ||
          typeof message.text !== "string" ||
          new TextEncoder().encode(message.text).length > MiB ||
          item.socket.bufferedAmount > MAX_QUEUE
        ) {
          this.fail(id, error(502, "Invalid WebSocket message"), true);
        } else item.socket.send(message.text);
        break;
      case "ws_close":
        if (!item.socket) this.fail(id);
        else this.remove(id, "normal")?.socket?.close(1000);
        break;
      default:
        throw new Error("Unknown message");
    }
  }

  private responseBody(id: number, item: Exchange) {
    const highWaterMark = item.credit ?? MAX_QUEUE;
    const refill = item.refill;
    let scheduled: (() => number) | undefined;
    // The outstanding allowance includes bytes in transit. Recompute the
    // room when a deferred grant runs, as the reader may have progressed.
    const room = () => (item.body?.desiredSize ?? 0) - (item.credit ?? 0);
    const grant = () => {
      if (item.credit === undefined || this.pending.get(id) !== item) return 0;
      const bytes = room();
      if (bytes >= refill) {
        item.credit += bytes;
        try {
          this.send({ type: "credit", id, bytes });
          return bytes;
        } catch {
          // A lane can close between scheduling and flushing the pool's round.
          // Leave the remaining grants on other lanes runnable.
          this.fail(id, undefined, false, "disconnect");
        }
      }
      return 0;
    };
    return new ReadableStream<Uint8Array>(
      {
        start(controller) {
          item.body = controller;
        },
        pull: () => {
          observeQueue(item);
          if (
            item.credit === undefined ||
            scheduled ||
            room() < refill ||
            this.pending.get(id) !== item
          )
            return;
          const schedule = item.admission?.scheduleCredit;
          if (!schedule) {
            grant();
            return;
          }
          const deferred = () => {
            if (scheduled !== deferred) return 0;
            scheduled = undefined;
            return grant();
          };
          scheduled = deferred;
          schedule(deferred);
        },
        cancel: () => {
          if (this.pending.get(id) === item)
            this.remove(id, "cancel", "cancel");
        },
      },
      {
        highWaterMark,
        size: (chunk) => chunk.byteLength,
      },
    );
  }

  private upgrade(id: number, item: Exchange, protocol: string | null) {
    if (
      !item.upgrade ||
      item.socket ||
      (protocol && !item.protocols?.includes(protocol))
    ) {
      throw new Error("Invalid WebSocket handshake");
    }
    const [visitor, socket] = Object.values(new WebSocketPair()) as [
      WebSocket,
      WebSocket,
    ];
    item.socket = socket;
    clearTimeout(item.timer);
    socket.binaryType = "arraybuffer";
    socket.accept();
    socket.addEventListener("message", ({ data }) => {
      if (this.pending.get(id) !== item) return;
      const size =
        typeof data === "string"
          ? new TextEncoder().encode(data).length
          : data.byteLength;
      if (size > MiB || this.channel.bufferedAmount > MAX_QUEUE) {
        this.fail(id, error(502, "WebSocket overloaded"), true);
      } else if (typeof data === "string")
        this.send({ type: "ws_text", id, text: data });
      else this.channel.send(packet(id, new Uint8Array(data)));
    });
    const close = () => {
      if (this.pending.get(id) === item) this.remove(id, "cancel", "ws_close");
    };
    socket.addEventListener("close", close);
    socket.addEventListener("error", close);
    const headers = new Headers();
    if (protocol) headers.set("sec-websocket-protocol", protocol);
    item.reply(
      new Response(null, { status: 101, webSocket: visitor, headers }),
    );
  }
}
