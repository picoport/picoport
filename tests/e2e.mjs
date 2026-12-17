import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sandbox, secureOrigin, until } from "./fixture.mjs";

const basic = (password) =>
  "Basic " + Buffer.from("picoport:" + password).toString("base64");
const posix = { skip: process.platform === "win32" && "Signaux POSIX requis" };

describe("Picoport · binaire Rust et relais Cloudflare local", async () => {
  const {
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
  } = await sandbox({ after });
  const offline = (name) =>
    until(async () => (await visit(name)).status === 404);

  test("les lectures interrompues libèrent l’origine et les canaux du relais", async (t) => {
    let active = 0;
    const chunk = Buffer.alloc(65536, 7);
    const media = createServer((req, res) => {
      if (req.url !== "/movie") return res.writeHead(204).end();
      active++;
      res.writeHead(206, { "content-type": "video/mp4" });
      const interval = setInterval(() => {
        if (!res.writableNeedDrain) res.write(chunk);
      }, 10);
      res.once("close", () => {
        active--;
        clearInterval(interval);
      });
    });
    media.listen(0, "127.0.0.1");
    await once(media, "listening");
    t.after(() => {
      media.closeAllConnections();
      media.close();
    });
    const live = await start(t, alice, media.address().port, [
      "--connections",
      "2",
    ]);
    const { host, port } = new URL(live.url);
    const stats = () => api("sessions/" + live.name + "/metrics", alice);
    const open = async () => {
      const req = get({
        host: "127.0.0.1",
        port,
        path: "/movie",
        headers: { host, range: "bytes=0-" },
        signal: AbortSignal.timeout(6000),
      });
      const [res] = await once(req, "response");
      assert.equal(res.statusCode, 206);
      await once(res, "data");
      res.pause();
      return res;
    };
    for (let i = 0; i < 3; i++) {
      const readers = await Promise.all(Array.from({ length: 4 }, open));
      assert.equal(active, 4);
      assert.equal((await stats()).bulk, 4);
      for (const stream of readers) stream.destroy();
      await until(
        async () => active === 0 && (await stats()).active === 0,
        2500,
      );
    }
    assert.equal((await visit(live.name, "/empty")).status, 204);
    assert.equal((await stats()).cancelled, 12);
  });

  test("plusieurs canaux, un propriétaire, une URL et un arrêt commun", async (t) => {
    const pass = randomBytes(10).toString("hex");
    const live = await start(
      t,
      alice,
      main,
      ["--connections", "2", "--password"],
      { password: pass },
    );
    const path = "sessions/" + live.name + "/metrics";
    assert.equal((await api(path, paul)).status, 404);
    assert.equal((await api(path, "0".repeat(64))).status, 401);
    assert.equal((await visit(live.name)).status, 401);
    const replies = await Promise.all(
      Array.from({ length: 12 }, () =>
        visit(live.name, "/preview", {
          headers: {
            authorization: basic(pass),
            "x-picoport-peer": "untrusted",
            "x-picoport-join": "hidden",
          },
        }),
      ),
    );
    for (const response of replies) {
      assert.equal(response.status, 200);
      assert.doesNotMatch(
        response.data.toString(),
        /untrusted|hidden|x-picoport-peer/,
      );
    }
    const metrics = JSON.parse(await run(t, alice, "stats", live.name));
    assert.equal(metrics.channels, 2);
    assert.equal(metrics.capacity, 64);
    assert.equal(metrics.completed, replies.length);
    assert.equal(metrics.active, 0);
    assert.ok(metrics.bytes > 0);
    assert.ok(Object.values(metrics).every(Number.isFinite));
    assert.equal((await api("sessions", alice)).sessions.length, 1);
    await run(t, alice, "stop", live.name);
    await live.exit();
    await offline(live.name);
    assert.equal((await api(path, alice)).status, 404);
  });

  test("l'expiration du premier canal termine aussi les canaux secondaires", async (t) => {
    const live = await start(t, alice, main, [
      "--connections",
      "3",
      "--ttl",
      "2s",
      "--name",
      "test-ttl",
    ]);
    assert.equal((await api("sessions/test-ttl/metrics", alice)).channels, 3);
    await live.exit(4500);
    await offline(live.name);
  });

  test("authentification, profil isolé et suppression du jeton", async (t) => {
    const bad = "0".repeat(64);
    assert.equal((await api("me", bad)).status, 401);
    const failure = await invoke(t, bad, ["login"]).exit();
    assert.notEqual(failure.code, 0);
    assert.ok(!(failure.stderr + failure.stdout).includes(bad));
    await run(t, alice, "login");
    if (process.platform !== "win32") {
      assert.equal(
        (await stat(join(config, "credentials.json"))).mode & 0o077,
        0,
      );
    }
    assert.equal(await run(t, null, "whoami"), "alice");
    assert.equal(await run(t, paul, "whoami"), "paul");
    await run(t, null, "logout");
    assert.notEqual((await invoke(t, null, ["whoami"]).exit()).code, 0);
  });

  test("HTTP, en-têtes répétés, redirections et requêtes simultanées", async (t) => {
    const picoport = await start(t, alice, main, [
      "--name",
      "player",
      "--inspect",
    ]);
    assert.equal(picoport.name, "player");
    const path = "/api/hello%20world?secret=hidden-value&x=3&x=4";
    const page = await visit("player", path, {
      method: "PATCH",
      headers: {
        "x-example": "hello",
        authorization: "Bearer visitor-value",
        "x-forwarded-host": "discard-me",
        "x-picoport-password-sha256": "discard-me",
        "x-picoport-connect": "discard-me",
        "x-xpo-connect": "discard-me",
        "x-xpo-password-sha256": "discard-me",
      },
    });
    assert.equal(page.status, 200);
    assert.equal(page.headers["x-origin"], "main");
    assert.match(page.headers["cache-control"], /no-store/i);
    const data = JSON.parse(page.data);
    assert.equal(data.method, "PATCH");
    assert.equal(data.url, path);
    assert.equal(data.headers["x-example"], "hello");
    assert.equal(data.headers["x-forwarded-host"], new URL(picoport.url).host);
    assert.equal(data.headers["x-picoport-password-sha256"], undefined);
    assert.equal(data.headers["x-picoport-connect"], undefined);
    assert.equal(data.headers["x-xpo-connect"], undefined);
    assert.equal(data.headers["x-xpo-password-sha256"], undefined);
    assert.equal(data.headers.authorization, "Bearer visitor-value");
    assert.ok(!page.data.includes(alice));

    const redirect = await visit("player", "/redirect");
    assert.equal(redirect.status, 307);
    assert.equal(redirect.headers.location, "/target");
    assert.equal(
      (await visit("player", "/", { method: "HEAD" })).data.length,
      0,
    );
    assert.equal((await visit("player", "/empty")).status, 204);
    const cookies = await visit("player", "/cookies");
    assert.deepEqual(cookies.headers["set-cookie"], [
      "a=1; Path=/",
      "b=2; Path=/",
    ]);
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const body = randomBytes(130_000 + i * 8192);
        const reply = await visit("player", "/echo", { method: "POST", body });
        assert.equal(reply.status, 200);
        assert.ok(
          reply.data.equals(body),
          "Réponse binaire altérée pour la requête " + i,
        );
      }),
    );

    await until(() => picoport.output.stderr.includes("PATCH"));
    assert.doesNotMatch(picoport.output.stderr, /hidden-value|visitor-value/);
    assert.ok(!picoport.output.stderr.includes(alice));
  });

  test("une réponse 206 lente reste complète sans bloquer les autres échanges", async (t) => {
    const tunnel = await start(t, alice, main, []);
    const { host, port } = new URL(tunnel.url);
    const response = await new Promise((resolve, reject) => {
      get(
        `http://127.0.0.1:${port}/movie`,
        {
          headers: { host, range: "bytes=0-16777215" },
          signal: AbortSignal.timeout(20000),
        },
        resolve,
      ).on("error", reject);
    });
    t.after(() => response.destroy());
    assert.equal(response.statusCode, 206);
    assert.equal(
      response.headers["content-range"],
      "bytes 0-16777215/33554432",
    );
    // Let the reader stall long enough to fill several windows.
    await sleep(600);
    assert.equal((await visit(tunnel.name, "/empty")).status, 204);
    let bytes = 0;
    for await (const chunk of response) {
      assert.ok(chunk.equals(Buffer.alloc(chunk.length, 0x7b)));
      bytes += chunk.length;
      await sleep(4);
    }
    assert.equal(bytes, 16 * 1024 ** 2);
  });

  test("limites HTTP, erreurs d’origine et absence de repli HTTPS vers HTTP", async (t) => {
    const { name } = await start(t, alice, main, []);
    // Chunked upload exercises the stream limit, not a preflight Content-Length check.
    const large = await visit(name, "/echo", {
      method: "POST",
      body: Buffer.alloc(8 * 1024 ** 2 + 1),
      headers: { "transfer-encoding": "chunked" },
    });
    assert.equal(large.status, 413);
    assert.equal((await visit(name, "/unavailable")).status, 502);
    assert.equal((await visit(name)).status, 200);
    const tls = await start(t, alice, main, [], { scheme: "https" });
    assert.equal((await visit(tls.name)).status, 502);
  });

  test("HTTPS et WSS acceptent seulement une origine de confiance", async (t) => {
    const tls = await secureOrigin(t);
    if (!tls) return;
    const untrusted = await start(t, paul, tls.port, [], { scheme: "https" });
    assert.equal((await visit(untrusted.name)).status, 502);
    const trusted = await start(t, paul, tls.port, [], {
      scheme: "https",
      ca: tls.ca,
    });
    const response = await visit(trusted.name);
    assert.equal(response.status, 200);
    assert.equal(response.headers["x-origin"], "secure");
    const ws = await socket(t, trusted.name);
    const reply = once(ws, "message", { signal: AbortSignal.timeout(5_000) });
    ws.send("secure");
    assert.equal((await reply)[0].toString(), "secure");
  });

  test("WebSocket applicatif, sous-protocole, texte et binaire", async (t) => {
    const { name } = await start(t, paul, main, []);
    const ws = await socket(t, name);
    assert.equal(ws.protocol, "picoport.echo");
    for (const payload of ["Picoport · été", randomBytes(96_000)]) {
      const reply = once(ws, "message", { signal: AbortSignal.timeout(5_000) });
      ws.send(payload);
      const [data, binary] = await reply;
      assert.equal(binary, Buffer.isBuffer(payload));
      assert.ok(data.equals(Buffer.from(payload)));
    }
    assert.equal((await visit(name)).status, 200);
    const closed = once(ws, "close", { signal: AbortSignal.timeout(5_000) });
    await run(t, paul, "stop", name);
    await closed;
    await offline(name);
  });

  test("mot de passe visiteur distinct du jeton du poste", async (t) => {
    const password = "demo-secret-" + randomBytes(12).toString("hex");
    const picoport = await start(t, paul, other, ["--password", "--inspect"], {
      password,
    });
    const challenge = await visit(picoport.name);
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers["www-authenticate"], /Basic/i);
    const auth = (key) =>
      visit(picoport.name, "/", { headers: { authorization: basic(key) } });
    assert.equal((await auth("wrong")).status, 401);
    const response = await auth(password);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.data).headers.authorization, undefined);
    assert.ok(!picoport.diagnostics().includes(password));
  });

  test("compatibilité de la commande et des variables XPO avec Picoport", async (t) => {
    const password = "compat:" + randomBytes(12).toString("hex");
    const client = await start(
      t,
      alice,
      main,
      ["--name", "compat", "--password"],
      { password, legacy: true },
    );
    const get = (username) =>
      visit("compat", "/", {
        headers: {
          authorization:
            "Basic " +
            Buffer.from(username + ":" + password).toString("base64"),
        },
      });
    assert.equal((await get("anonymous")).status, 401);
    assert.equal((await get("xpo")).status, 200);
    assert.equal((await get("picoport")).status, 200);
    assert.ok((await run(t, alice, "list")).includes(client.url));
    await run(t, alice, "stop", "compat");
    await client.exit();
    await offline("compat");
  });

  test("réservations, collisions, liste et arrêt sur plusieurs postes", async (t) => {
    const first = await start(t, alice, main, ["--name", "alpha"]);
    const second = await start(t, alice, other, ["--name", "beta"]);
    const third = await start(t, paul, other, ["--name", "gamma"]);
    const collision = async (key, status) => {
      const result = await invoke(t, key, [
        "http",
        String(other),
        "--name",
        "alpha",
      ]).exit();
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, new RegExp(String(status)));
    };
    await collision(alice, 409);
    const listing = await run(t, alice, "list");
    assert.ok(listing.includes(first.url) && listing.includes(second.url));
    assert.ok(!listing.includes(third.url));
    assert.deepEqual(
      (await api("sessions", paul)).sessions.map((s) => s.name),
      ["gamma"],
    );
    assert.equal((await api("sessions/alpha", paul, "DELETE")).stopped, 0);
    assert.equal((await visit("alpha")).headers["x-origin"], "main");
    assert.equal((await visit("beta")).headers["x-origin"], "other");
    await run(t, alice, "stop", "alpha");
    await first.exit();
    await offline("alpha");
    await collision(paul, 403);
    const replacement = await start(t, alice, other, ["--name", "alpha"]);
    assert.equal(replacement.url, first.url);
    assert.equal((await visit("alpha")).headers["x-origin"], "other");
    await run(t, alice, "stop", "--all");
    await Promise.all([replacement.exit(), second.exit()]);
    await Promise.all([offline("alpha"), offline("beta")]);
    assert.equal((await visit("gamma")).status, 200);
  });

  test(
    "Ctrl+C et kill brutal coupent le tunnel, origine toujours joignable",
    posix,
    async (t) => {
      for (const signal of ["SIGINT", "SIGKILL"]) {
        const picoport = await start(t, alice, main, ["--name", "interrupt"]);
        assert.equal((await visit(picoport.name)).status, 200);
        picoport.signal(signal);
        await picoport.exit();
        await offline(picoport.name);
        const local = await fetch("http://127.0.0.1:" + main);
        assert.equal(local.headers.get("x-origin"), "main");
        await local.body.cancel();
      }
    },
  );

  test("deux postes démarrent simultanément, un seul gagne", async (t) => {
    const jobs = [main, other].map((port) =>
      invoke(t, alice, ["http", String(port), "--name", "race"]),
    );
    await until(() =>
      jobs.some((j) => j.output.stdout.includes("picoport-race.")),
    );
    const winner = jobs.findIndex((j) =>
      j.output.stdout.includes("picoport-race."),
    );
    const loser = await jobs[1 - winner].exit();
    assert.match(loser.stderr, /409/);
    const response = await visit("race");
    assert.equal(response.headers["x-origin"], winner === 0 ? "main" : "other");
    await run(t, alice, "stop", "race");
    await jobs[winner].exit();
  });

  test(
    "une ancienne déconnexion ne coupe pas la session suivante",
    posix,
    async (t) => {
      const old = await start(t, alice, main, ["--name", "renew"]);
      old.signal("SIGSTOP");
      try {
        await run(t, alice, "stop", "renew");
        const next = await start(t, alice, other, ["--name", "renew"]);
        assert.equal(next.url, old.url);
      } finally {
        old.signal("SIGCONT");
      }
      await old.exit();
      assert.equal((await visit("renew")).headers["x-origin"], "other");
      assert.ok(
        (await api("sessions", alice)).sessions.some((s) => s.name === "renew"),
      );
    },
  );

  test("expiration du tunnel à la durée demandée", async (t) => {
    const picoport = await start(t, alice, main, ["--ttl", "2s"]);
    assert.equal((await visit(picoport.name)).status, 200);
    await picoport.exit(4_000);
    await offline(picoport.name);
    const replay = await invoke(t, alice, [
      "http",
      String(main),
      "--name",
      picoport.name,
    ]).exit();
    assert.match(replay.stderr, /403/);
  });

  test(
    "suspension, expiration du bail et absence de reprise implicite",
    posix,
    async (t) => {
      const responsive = await start(t, alice, other, ["--name", "online"]);
      const picoport = await start(t, alice, main, ["--name", "suspended"]);
      picoport.signal("SIGSTOP");
      try {
        await sleep(16_000);
        assert.equal((await visit(picoport.name)).status, 404);
        assert.ok(
          !(await api("sessions", alice)).sessions.some(
            (s) => s.name === picoport.name,
          ),
        );
      } finally {
        picoport.signal("SIGCONT");
      }
      await picoport.exit();
      await offline(picoport.name);
      assert.equal((await visit(responsive.name)).status, 200);
    },
  );
});
