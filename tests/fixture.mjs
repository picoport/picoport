import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../worker/", import.meta.url));
const require = createRequire(join(worker, "package.json"));
const { WebSocket, WebSocketServer } = require("ws");
const windows = process.platform === "win32";
const cli = (name) =>
  join(
    process.env.PICOPORT_TEST_BIN_DIR ??
      fileURLToPath(new URL("../cli/target/debug/", import.meta.url)),
    name + (windows ? ".exe" : ""),
  );
const loopback = "127.0.0.1";

export async function until(check, timeout = 5_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("Délai dépassé pour " + check);
    await sleep(75);
  }
}

function launch(t, executable, args, env) {
  const child = spawn(executable, args, {
    env,
    cwd: worker,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].setEncoding("utf8").on("data", (data) => {
      output[stream] += data;
    });
  }
  child.once("error", (error) => {
    output.stderr += error.message;
  });
  const done = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      resolve({ ...output, code, signal });
    }),
  );
  const diagnostics = () => args[0] + "\n" + output.stdout + output.stderr;
  const exit = async (ms = 5_000) => {
    let timer;
    try {
      return await Promise.race([
        done,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Processus bloqué : " + diagnostics())),
            ms,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid)
      return;
    child.kill("SIGTERM");
    try {
      await exit(2_000);
    } catch {
      child.kill("SIGKILL");
      await exit();
    }
  });

  return {
    output,
    exit,
    diagnostics,
    signal: (signal) => assert.ok(child.kill(signal), diagnostics()),
    checkRunning() {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        throw new Error("Arrêt inattendu : " + diagnostics());
      }
    },
  };
}

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// A real origin, independent of the Worker. Its response is never a Picoport control response.
async function origin(t, label, tls) {
  const server = tls ? createSecureServer(tls) : createServer();
  server.on("request", async (req, res) => {
    res.setHeader("X-Origin", label);
    res.setHeader("Cache-Control", "public, max-age=3600");
    if (req.url === "/redirect") {
      res.writeHead(307, { location: "/target" });
      return res.end();
    }
    if (req.url === "/echo") {
      try {
        return res.end(await buffer(req));
      } catch {
        return res.destroy();
      }
    }
    if (req.url === "/empty") {
      res.writeHead(204);
      return res.end();
    }
    if (req.url === "/cookies") {
      res.setHeader("Set-Cookie", [
        "a=1; Domain=localhost; Path=/",
        "b=2; Path=/",
      ]);
      return res.end();
    }
    if (req.url === "/unavailable") return req.socket.destroy();
    if (req.url === "/movie" && req.headers.range === "bytes=0-16777215") {
      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Content-Range": "bytes 0-16777215/33554432",
        "Content-Length": 16 * 1024 ** 2,
      });
      return res.end(Buffer.alloc(16 * 1024 ** 2, 0x7b));
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        url: req.url,
        method: req.method,
        headers: req.headers,
      }),
    );
  });
  const ws = new WebSocketServer({ server, path: "/socket" });
  ws.on("connection", (socket) => {
    socket.on("error", () => {});
    socket.on("message", (data, binary) => socket.send(data, { binary }));
  });
  t.after(async () => {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return listen(server);
}

// Short-lived test PKI. No changes to the host trust store or the runner's environment.
export async function secureOrigin(t) {
  const dir = await mkdtemp(join(tmpdir(), "picoport-tls-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const openssl = (...args) =>
    execFileSync("openssl", args, {
      cwd: dir,
      timeout: 15_000,
      stdio: "pipe",
    });
  try {
    openssl("version");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    t.skip("OpenSSL indisponible");
    return;
  }
  await writeFile(
    join(dir, "test.cnf"),
    [
      "[req]",
      "distinguished_name=dn",
      "[dn]",
      "[ca]",
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign",
      "[leaf]",
      "basicConstraints=critical,CA:FALSE",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=IP:127.0.0.1",
    ].join("\n"),
  );
  const req = [
    "req",
    "-new",
    "-nodes",
    "-newkey",
    "rsa:2048",
    "-config",
    "test.cnf",
  ];
  openssl(
    ...req,
    "-x509",
    "-extensions",
    "ca",
    "-days",
    "1",
    "-subj",
    "/CN=Picoport Temporary CA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  openssl(
    ...req,
    "-subj",
    "/CN=localhost",
    "-keyout",
    "leaf.key",
    "-out",
    "leaf.csr",
  );
  openssl(
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-days",
    "1",
    "-extfile",
    "test.cnf",
    "-extensions",
    "leaf",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "leaf.pem",
  );
  const port = await origin(t, "secure", {
    key: await readFile(join(dir, "leaf.key")),
    cert: await readFile(join(dir, "leaf.pem")),
  });
  return { port, ca: join(dir, "ca.pem") };
}

export async function sandbox(t, { uplinkMbps = 0, rttMs = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "picoport-e2e-"));
  const config = join(dir, "config");
  const envFile = join(dir, "empty.env");
  await writeFile(envFile, "");
  const token = () => randomBytes(32).toString("hex");
  const alice = token(),
    paul = token();
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const users = JSON.stringify({ alice: hash(alice), paul: hash(paul) });
  const main = await origin(t, "main");
  const other = await origin(t, "other");
  const port = await freePort();
  const server = "http://" + loopback + ":" + port;
  const controlPort =
    uplinkMbps || rttMs
      ? await (
          await import("./limited-uplink.mjs")
        ).limitedUplink(t, port, uplinkMbps, rttMs)
      : port;

  // Keep the developer's tokens, Worker persistence and Picoport profile outside this test.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:PICOPORT_|XPO_|CLOUDFLARE_|CF_|WRANGLER_)/i.test(key),
    ),
  );
  const relay = launch(
    t,
    process.execPath,
    [
      require.resolve("wrangler"),
      "dev",
      "--local",
      "--ip",
      loopback,
      "--port",
      String(port),
      "--inspector-port",
      "0",
      "--no-infer-origin-from-routes",
      "--env-file",
      envFile,
      "--persist-to",
      join(dir, "state"),
      "--var",
      "PICOPORT_LOCAL:true",
      "--var",
      "PICOPORT_USERS:" + users,
    ],
    { ...env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
  );
  t.after(async () => {
    if (process.env.PICOPORT_E2E_LOG ?? process.env.XPO_E2E_LOG)
      console.error(relay.diagnostics());
    await rm(dir, { force: true, recursive: true, maxRetries: 3 });
  });

  async function api(path, key, method = "GET") {
    const response = await fetch(server + "/v1/" + path, {
      method,
      signal: AbortSignal.timeout(3_000),
      headers: { authorization: "Bearer " + key },
      redirect: "manual",
    });
    return { status: response.status, ...(await response.json()) };
  }
  await until(async () => {
    relay.checkRunning();
    const result = await api("me", alice).catch((error) => {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    });
    if (!result) return false;
    assert.deepEqual(result, { status: 200, user: "alice" });
    return true;
  }, 30_000);

  function invoke(t, key, args, { password, ca, legacy = false } = {}) {
    const prefix = legacy ? "XPO" : "PICOPORT";
    return launch(t, cli(legacy ? "xpo" : "picoport"), args, {
      ...env,
      [prefix + "_SERVER"]: "http://" + loopback + ":" + controlPort,
      [prefix + "_CONFIG_DIR"]: config,
      ...(key && { [prefix + "_TOKEN"]: key }),
      ...(password && { [prefix + "_PASSWORD"]: password }),
      ...(ca && { SSL_CERT_FILE: ca }),
    });
  }
  async function run(t, key, ...args) {
    const result = await invoke(t, key, args).exit();
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  }
  async function start(t, key, source, args, options = {}) {
    const job = invoke(
      t,
      key,
      [options.scheme ?? "http", String(source), ...args],
      options,
    );
    const match = await until(() => {
      job.checkRunning();
      return job.output.stdout.match(
        /http:\/\/picoport-([a-z0-9-]+)\.localhost:(\d+)/,
      );
    });
    assert.ok([port, controlPort].includes(Number(match[2])));
    // Only the CLI's relay sockets cross the simulated home connection.
    const url = new URL(match[0]);
    url.port = String(port);
    return { ...job, url: url.origin, name: match[1] };
  }

  // Set the HTTP Host explicitly instead of relying on wildcard localhost resolution.
  const host = (name) => "picoport-" + name + ".localhost:" + port;
  function visit(
    name,
    path = "/",
    { method = "GET", body, headers = {} } = {},
  ) {
    return new Promise((resolve, reject) => {
      const req = request(
        server + path,
        {
          method,
          headers: { host: host(name), ...headers },
          signal: AbortSignal.timeout(6_000),
        },
        (res) => {
          buffer(res).then(
            (data) =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                data,
              }),
            reject,
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }
  async function socket(t, name) {
    const ws = new WebSocket(
      "ws://" + loopback + ":" + port + "/socket",
      ["picoport.echo"],
      {
        headers: { host: host(name) },
        handshakeTimeout: 5_000,
      },
    );
    t.after(() => ws.terminate());
    await once(ws, "open");
    return ws;
  }
  return {
    api,
    main,
    other,
    alice,
    paul,
    invoke,
    run,
    start,
    visit,
    socket,
    config,
  };
}
