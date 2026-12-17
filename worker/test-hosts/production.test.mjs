import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

// Use the deployable bundle with production routing. All outbound requests,
// including the Cloudflare Domains API, terminate in this test process.
for (const label of ["picoport", "xpo"])
  test(
    label +
      " exact public hosts, permanent ownership and temporary domain cleanup",
    { timeout: 15000 },
    async (t) => {
      const token = randomBytes(32).toString("base64url");
      const authorization = "Bearer " + token;
      const service = label + "-relay";
      const bindings = Object.fromEntries(
        Object.entries({
          DOMAIN: "example.org",
          SERVICE: service,
          HOSTS: "player",
          USERS: JSON.stringify({
            team: createHash("sha256").update(token).digest("hex"),
          }),
          ACCOUNT_ID: "account",
          ZONE_ID: "zone",
          DOMAIN_TOKEN: "mock",
        }).map(([key, value]) => [label.toUpperCase() + "_" + key, value]),
      );
      const attached = new Map();
      const calls = [];
      const result = (result) => Response.json({ success: true, result });
      const outboundService = async (request) => {
        const url = new URL(request.url);
        assert.equal(url.origin, "https://api.cloudflare.com");
        assert.equal(request.headers.get("authorization"), "Bearer mock");
        calls.push(request.method);
        if (url.pathname.endsWith("/dns_records")) return result([]);
        if (request.method === "PUT") {
          const domain = await request.json();
          const id = "test-" + attached.size;
          attached.set(id, { ...domain, id });
          return result(attached.get(id));
        }
        const id = url.pathname.split("/").at(-1);
        const domain = attached.get(id);
        if (request.method === "DELETE") attached.delete(id);
        return result(domain);
      };
      const mf = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          name: service,
          scriptPath: "dist/index.js",
          compatibilityDate: "2026-09-01",
          bindings,
          outboundService,
          durableObjects: {
            TUNNELS: { className: "Tunnel", useSQLite: true },
            DIRECTORY: { className: "Directory", useSQLite: true },
          },
        }),
      );
      t.after(() => mf.dispose());
      const control = "https://" + label + ".example.org";
      const open = async (name) => {
        const path = "/v1/connect" + (name ? "?name=" + name : "");
        const res = await mf.dispatchFetch(control + path, {
          headers: { authorization, upgrade: "websocket" },
        });
        assert.equal(res.status, 101);
        const ws = res.webSocket;
        const ready = new Promise((resolve) =>
          ws.addEventListener("message", (e) => resolve(JSON.parse(e.data)), {
            once: true,
          }),
        );
        ws.accept();
        return { ws, ...(await ready) };
      };
      assert.equal(
        (
          await mf.dispatchFetch("http://" + label + ".example.org/v1/me", {
            headers: { authorization },
          })
        ).status,
        403,
      );
      assert.equal(
        (await mf.dispatchFetch("https://" + label + "-player.example.net/"))
          .status,
        404,
      );
      assert.equal((await mf.dispatchFetch(control + "/v1/me")).status, 401);
      const wrongLabel = label === "xpo" ? "picoport" : "xpo";
      assert.equal(
        (
          await mf.dispatchFetch(
            "https://" + wrongLabel + ".example.org/v1/me",
            { headers: { authorization } },
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await mf.dispatchFetch(control + "/v1/connect?name=invalid", {
            headers: {
              authorization,
              upgrade: "websocket",
              "x-picoport-password-sha256": "1".repeat(64),
              "x-xpo-password-sha256": "2".repeat(64),
            },
          })
        ).status,
        400,
      );
      const player = await open("player");
      assert.equal(player.url, "https://" + label + "-player.example.org");
      assert.deepEqual(calls, []);
      player.ws.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.type !== "request") return;
        assert.equal(message.path, "/v1/me");
        player.ws.send(
          JSON.stringify({
            type: "response",
            id: message.id,
            status: 204,
            headers: [],
          }),
        );
        player.ws.send(JSON.stringify({ type: "end", id: message.id }));
      });
      assert.equal((await mf.dispatchFetch(player.url + "/v1/me")).status, 204);
      player.ws.close();
      const demo = await open("demo");
      demo.ws.close();
      const generated = await open();
      assert.match(generated.name, /^[a-f0-9]{32}$/);
      assert.equal(
        generated.url,
        "https://" + label + "-" + generated.name + ".example.org",
      );
      assert.equal(attached.size, 2);
      generated.ws.close();
      for (let i = 0; i < 60 && attached.size > 1; i++) await sleep(100);
      assert.deepEqual(
        [...attached.values()].map((v) => v.hostname),
        [label + "-demo.example.org"],
      );
      const again = await open("demo");
      assert.equal(again.url, demo.url);
      again.ws.close();
      assert.deepEqual(calls, ["GET", "PUT", "GET", "PUT", "GET", "DELETE"]);
    },
  );
