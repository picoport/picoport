import { DurableObject } from "cloudflare:workers";
import { Bridge, MAX_BODY } from "./bridge.ts";
import {
  allowed,
  type Bindings,
  type Connection,
  type Env,
  error,
  identity,
  local,
  ok,
  parseOptions,
  settings,
  validName,
} from "./config.ts";
import { type Binding, provision, release } from "./domains.ts";

const INTERNAL = "x-picoport-connect";
const LEASE = 15000;
const REAP = 60000;

type Session = Connection & {
  id: string;
  started: number;
  lastPing: number;
  socket: WebSocket;
  bridge: Bridge;
  timer?: ReturnType<typeof setTimeout>;
};

type Pointer = { name: string; id: string };

// The directory is an index, never an authority. Verify the session ID in
// the name's Durable Object before listing, stopping or pruning a session.
export class Directory extends DurableObject<Bindings> {
  track({ name, id }: Pointer) {
    this.ctx.storage.kv.put(name, id);
  }
  forget({ name, id }: Pointer) {
    const kv = this.ctx.storage.kv;
    if (kv.get<string>(name) === id) kv.delete(name);
  }
  entries(): Pointer[] {
    return Array.from(this.ctx.storage.kv.list<string>(), ([name, id]) => ({
      name,
      id,
    }));
  }
}

export class Tunnel extends DurableObject<Bindings> {
  private session?: Session;
  private connecting = false;

  async fetch(req: Request): Promise<Response> {
    const control = req.headers.get(INTERNAL);
    if (control) {
      return this.attachClient(
        JSON.parse(control),
        req.headers.get("x-picoport-flow-control") === "1",
      );
    }
    const s = this.live();
    if (!s || this.connecting) return error(404, "Offline");
    if (
      s.password &&
      !(await allowed(req.headers.get("authorization"), s.password))
    ) {
      return error(401, "Password required", {
        "www-authenticate": 'Basic realm="Picoport", charset="UTF-8"',
      });
    }
    if (s !== this.live()) return error(404, "Offline");
    return s.bridge.forward(req, s.url, !!s.password);
  }

  inspect(user: string, id: string) {
    const s = this.live();
    if (!s || s.user !== user || s.id !== id) return null;
    return { name: s.name, url: s.url, started: s.started };
  }

  stop(user: string, id?: string) {
    const s = this.live();
    if (!s || s.user !== user || (id && s.id !== id)) return false;
    this.close(s, "Stopped");
    return true;
  }

  private live() {
    const s = this.session;
    if (
      s &&
      (Date.now() >= this.deadline(s) || s.socket.readyState !== WebSocket.OPEN)
    ) {
      this.close(s, "Expired");
    }
    return this.session;
  }

  private deadline(s: Session) {
    return Math.min(
      s.lastPing + LEASE,
      s.ttl ? s.started + s.ttl * 1000 : Infinity,
    );
  }

  private watch(s: Session) {
    s.timer = setTimeout(
      () => {
        if (s === this.live()) this.watch(s);
      },
      Math.max(1, this.deadline(s) - Date.now()),
    );
  }

  private close(s: Session, reason: string, code = 1000) {
    if (s !== this.session) return;
    this.session = undefined;
    if (s.timer !== undefined) clearTimeout(s.timer);
    s.bridge.disconnect();
    s.socket.close(code, reason);
    this.ctx.waitUntil(
      this.env.DIRECTORY.getByName(s.user).forget({ name: s.name, id: s.id }),
    );
    if (s.temporary && this.ctx.storage.kv.get("binding")) {
      this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + 1000));
    }
  }

  private async attachClient(config: Connection, flowControl: boolean) {
    const { user, name, url, temporary } = config;
    const kv = this.ctx.storage.kv;
    const owner = kv.get<string>("owner");
    if ((owner && owner !== user) || kv.get("temporary"))
      return error(403, "Name reserved");
    if (this.connecting || this.live())
      return error(409, "Name already active");
    // Reserve the critical section before any asynchronous provisioning.
    this.connecting = true;
    try {
      if (!owner) {
        const binding = await provision(settings(this.env), config);
        if (binding) kv.put("binding", binding);
        kv.put("owner", user);
        if (temporary) {
          kv.put("temporary", true);
          if (binding) await this.ctx.storage.setAlarm(Date.now() + REAP);
        }
      }
      const id = crypto.randomUUID();
      const [client, socket] = Object.values(new WebSocketPair()) as [
        WebSocket,
        WebSocket,
      ];
      socket.binaryType = "arraybuffer";
      socket.accept();
      const s: Session = {
        ...config,
        id,
        socket,
        bridge: new Bridge(socket, flowControl),
        started: Date.now(),
        lastPing: Date.now(),
      };
      this.session = s;
      socket.addEventListener("close", () => this.close(s, "Disconnected"));
      socket.addEventListener("error", () =>
        this.close(s, "Connection error", 1011),
      );
      socket.addEventListener("message", ({ data }) => {
        if (s !== this.live()) return;
        try {
          if (s.bridge.receive(data) === "ping") s.lastPing = Date.now();
        } catch {
          this.close(s, "Invalid frame", 1002);
        }
      });
      this.watch(s);
      await this.env.DIRECTORY.getByName(user).track({ id, name });
      if (s !== this.live()) return error(503, "Connection expired");
      socket.send(JSON.stringify({ type: "ready", name, url }));
      return new Response(null, { status: 101, webSocket: client });
    } catch (e) {
      if (this.session) this.close(this.session, "Setup failed", 1011);
      console.warn(
        "Unable to activate Picoport name",
        e instanceof Error ? e.message : "unknown error",
      );
      return error(503, "Cannot activate name. Check domain provisioning.");
    } finally {
      this.connecting = false;
    }
  }

  // Persist the cleanup alarm across abrupt Worker restarts. A named domain
  // stays attached to its owner. An automatic one is never handed out twice.
  async alarm() {
    const kv = this.ctx.storage.kv;
    const binding = kv.get<Binding>("binding");
    if (!kv.get("temporary") || !binding) return;
    if (this.live() || this.connecting) {
      await this.ctx.storage.setAlarm(Date.now() + REAP);
      return;
    }
    await release(settings(this.env), binding);
    kv.delete("binding");
  }
}

async function sessions(env: Env, user: string, stop: boolean) {
  const directory = env.DIRECTORY.getByName(user);
  const items = await directory.entries();
  const results = await Promise.all(
    items.map(async (p) => {
      const tunnel = env.TUNNELS.getByName(p.name);
      const result = stop
        ? await tunnel.stop(user, p.id)
        : await tunnel.inspect(user, p.id);
      if (!result) await directory.forget(p);
      return result;
    }),
  );
  const active = results.filter(Boolean);
  return ok(stop ? { stopped: active.length } : { sessions: active });
}

async function route(req: Request, bindings: Bindings) {
  const env = settings(bindings);
  const label = "PICOPORT_DOMAIN" in bindings ? "picoport" : "xpo";
  const prefix = label + "-";
  const url = new URL(req.url);
  const { pathname, hostname } = url;
  const dev = local(env);
  const domain = dev ? "localhost" : env.PICOPORT_DOMAIN;
  const control = dev
    ? ["127.0.0.1", "localhost", "[::1]"].includes(hostname)
    : hostname === label + "." + domain;
  if (!dev && url.protocol !== "https:") return error(403, "HTTPS required");

  if (!control) {
    const suffix = "." + domain;
    const name = hostname.slice(prefix.length, -suffix.length);
    if (
      !hostname.startsWith(prefix) ||
      !hostname.endsWith(suffix) ||
      !validName(name)
    ) {
      return error(404, "Unknown host");
    }
    if (Number(req.headers.get("content-length")) > MAX_BODY)
      return error(413, "Request too large");
    // Never let a visitor invoke the private upgrade path.
    const visitor = new Request(req);
    visitor.headers.delete(INTERNAL);
    visitor.headers.delete("x-xpo-connect");
    return env.TUNNELS.getByName(name).fetch(visitor);
  }

  const user = await identity(req.headers.get("authorization"), env);
  if (!user) return error(401, "Invalid credentials");
  if (pathname === "/v1/me" && req.method === "GET") return ok({ user });
  if (pathname === "/v1/sessions" && ["GET", "DELETE"].includes(req.method)) {
    return sessions(env, user, req.method === "DELETE");
  }
  if (req.method === "DELETE" && pathname.startsWith("/v1/sessions/")) {
    const name = pathname.slice("/v1/sessions/".length);
    if (!validName(name)) return error(400, "Invalid name");
    return ok({
      stopped: Number(await env.TUNNELS.getByName(name).stop(user)),
    });
  }
  if (pathname === "/v1/connect" && req.method === "GET") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return error(426, "WebSocket required");
    const current = req.headers.get("x-picoport-password-sha256");
    const previous = req.headers.get("x-xpo-password-sha256");
    if (current !== null && previous !== null && current !== previous)
      return error(400, "Conflicting visitor passwords");
    const options = parseOptions(url, current ?? previous);
    if (!options) return error(400, "Invalid tunnel options");
    const { name } = options;
    const origin = dev
      ? "http://" +
        prefix +
        name +
        ".localhost" +
        (url.port ? ":" + url.port : "")
      : "https://" + prefix + name + "." + domain;
    const config: Connection = { ...options, user, url: origin };
    const connect = new Request(req);
    connect.headers.delete("authorization");
    connect.headers.delete("x-xpo-connect");
    connect.headers.set(INTERNAL, JSON.stringify(config));
    return env.TUNNELS.getByName(name).fetch(connect);
  }
  return error(404, "Unknown endpoint");
}

export default {
  async fetch(req, env) {
    try {
      return await route(req, env);
    } catch {
      return error(503, "Relay unavailable");
    }
  },
} satisfies ExportedHandler<Bindings>;
