import { error } from "./config.ts";
import { requestHeaders, responseHeaders } from "./headers.ts";

const MiB = 1024 * 1024;
export const MAX_BODY = 8 * MiB;
const CHUNK = 64 * 1024;
const MAX_QUEUE = 4 * MiB;
const MAX_CONNECTIONS = 32;
// Bound each HTTP stream independently, including bytes still on the wire.
const WINDOW = MiB;
const REFILL = WINDOW / 4;

type Exchange = {
  reply: (res: Response) => void;
  method: string;
  upgrade: boolean;
  timer: ReturnType<typeof setTimeout>;
  body?: ReadableStreamDefaultController<Uint8Array>;
  credit?: number;
  socket?: WebSocket;
  protocols?: string[];
};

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
  constructor(channel: WebSocket, flowControl = false) {
    this.channel = channel;
    this.flowControl = flowControl;
  }

  private send(message: object) {
    this.channel.send(JSON.stringify(message));
  }

  private remove(id: number) {
    const item = this.pending.get(id);
    if (item) {
      this.pending.delete(id);
      clearTimeout(item.timer);
    }
    return item;
  }

  private fail(
    id: number,
    response = error(502, "Origin unavailable"),
    cancel = false,
  ) {
    const item = this.remove(id);
    if (!item) return;
    if (cancel) this.send({ type: "cancel", id });
    item.reply(response);
    item.body?.error(new Error("Tunnel interrupted"));
    item.socket?.close(1011, "Tunnel interrupted");
  }

  disconnect() {
    for (const id of this.pending.keys()) this.fail(id);
  }

  async forward(req: Request, origin: string, password: boolean) {
    const url = new URL(req.url);
    const path = url.pathname + url.search;
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (req.headers.has("upgrade") && !upgrade)
      return error(400, "Invalid upgrade");
    if (Number(req.headers.get("content-length")) > MAX_BODY)
      return error(413, "Request too large");
    if (
      this.pending.size >= MAX_CONNECTIONS ||
      this.channel.bufferedAmount > MAX_QUEUE
    ) {
      return error(503, "Tunnel busy");
    }
    do {
      this.next = (this.next + 1) >>> 0;
    } while (!this.next || this.pending.has(this.next));
    const id = this.next;
    const headers = requestHeaders(req, new URL(origin), password);
    const window = this.flowControl && !upgrade ? WINDOW : undefined;
    const response = new Promise<Response>((reply) => {
      const timer = setTimeout(
        () => this.fail(id, error(504, "Origin timed out"), true),
        30000,
      );
      this.pending.set(id, {
        reply,
        timer,
        method: req.method,
        upgrade,
        credit: window,
        protocols: req.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .map((p) => p.trim()),
      });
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
        const body = empty
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  item.body = controller;
                },
                pull: (controller) => {
                  if (
                    item.credit === undefined ||
                    this.pending.get(id) !== item
                  )
                    return;
                  // desiredSize excludes queued bytes. Also reserve the space
                  // already granted to the CLI, including frames in transit.
                  const bytes = (controller.desiredSize ?? 0) - item.credit;
                  if (bytes >= REFILL) {
                    item.credit += bytes;
                    this.send({ type: "credit", id, bytes });
                  }
                },
                cancel: () => {
                  if (this.remove(id)) this.send({ type: "cancel", id });
                },
              },
              {
                highWaterMark: this.flowControl ? WINDOW : MAX_QUEUE,
                size: (chunk) => chunk.byteLength,
              },
            );
        item.reply(
          new Response(body, { status, headers, encodeBody: "manual" }),
        );
        if (empty) this.remove(id);
        break;
      }
      case "end":
        if (!item.body) throw new Error("Response missing");
        this.remove(id);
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
        else this.remove(id)?.socket?.close(1000);
        break;
      default:
        throw new Error("Unknown message");
    }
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
      if (!this.pending.has(id)) return;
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
      if (this.remove(id)) this.send({ type: "ws_close", id });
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
