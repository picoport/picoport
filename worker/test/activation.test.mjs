import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { activate } from "../scripts/enable-domains.mjs";

const defaults = JSON.parse(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
);
const zone = "1".repeat(32),
  account = "2".repeat(32);

async function simulate({
  existing = false,
  mismatch = false,
  denied = false,
  legacy = false,
} = {}) {
  const config = legacy
    ? {
        name: "xpo-relay",
        vars: { XPO_SERVICE: "xpo-relay", XPO_DOMAIN: "legacy.example.org" },
      }
    : defaults;
  const prefix = legacy ? "XPO" : "PICOPORT";
  const domain = config.vars[prefix + "_DOMAIN"];
  const messages = [],
    changes = [];
  let issued = 0,
    installed = existing,
    temp,
    failure;
  const mocked = {
    config,
    log: (...args) => messages.push(args.join(" ")),
    spawn(cmd, argv, { env, cwd }) {
      temp = cwd;
      assert.equal(cwd, env.HOME);
      assert.ok(existsSync(cwd));
      assert.notEqual(cwd, process.env.HOME);
      assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
      const args = cmd === process.execPath ? argv.slice(1) : argv;
      assert.ok(!args.join(" ").includes("test-only-credential"));
      const operation = args.slice(0, 3).join(" ");
      let result;
      if (args[0] === "auth") {
        assert.ok(args.includes("account_api_tokens:create"));
        assert.ok(args.includes("workers-scripts.write"));
        assert.ok(args.includes("workers-routes.write"));
        assert.ok(args.includes("dns.read"));
        assert.ok(!args.includes("dns.write"));
        assert.ok(!args.includes("dns_records:edit"));
        assert.match(messages.join(" "), /Account API Token Provisioning/);
        return { status: 0 };
      }
      if (args[0] === "zones")
        result = [
          {
            id: zone,
            account: { id: account },
            name: domain,
            status: "active",
          },
        ];
      else if (operation === "workers secrets list")
        result = [
          "USERS",
          "HOSTS",
          "ZONE_ID",
          "ACCOUNT_ID",
          ...(installed ? ["DOMAIN_TOKEN"] : []),
        ].map((suffix) => ({ name: prefix + "_" + suffix }));
      else if (operation === "accounts tokens create") {
        if (denied)
          return {
            status: 1,
            stderr: "[9109] Unauthorized test-only-credential",
          };
        issued++;
        const policies = JSON.parse(args[args.indexOf("--policies") + 1]);
        assert.deepEqual(
          policies.map((p) => Object.keys(p.resources)),
          [
            ["com.cloudflare.api.account." + account],
            ["com.cloudflare.api.account.zone." + zone],
          ],
        );
        assert.deepEqual(
          policies.map((p) => p.permission_groups.length),
          [1, 2],
        );
        result = { status: "active", value: "test-only-credential" };
      } else throw Error(operation);
      return { status: 0, stdout: JSON.stringify(result) };
    },
    async request(url, init) {
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer test-only-credential");
      const hostname = prefix.toLowerCase() + "." + domain;
      if (init.method === "GET") assert.ok(url.includes(hostname));
      const result =
        init.method === "PUT"
          ? {}
          : url.includes("/dns_records?")
            ? [{ name: hostname }]
            : [
                {
                  hostname,
                  service: mismatch ? "someone-else" : config.name,
                  zone_id: zone,
                },
              ];
      if (init.method === "PUT") {
        assert.equal(
          url,
          "https://api.cloudflare.com/client/v4/accounts/" +
            account +
            "/workers/scripts/" +
            config.name +
            "/secrets",
        );
        changes.push(JSON.parse(init.body).name);
        installed = true;
      }
      return Response.json({ success: true, result });
    },
  };
  try {
    await activate(mocked);
  } catch (error) {
    failure = error.message;
  }
  assert.ok(!existsSync(temp));
  assert.ok(![...messages, failure].join(" ").includes("test-only-credential"));
  return { issued, changes, failure };
}

test("scoped activation installs only the domain secret and discards the temporary login", async () => {
  assert.deepEqual(await simulate(), {
    issued: 1,
    changes: ["PICOPORT_DOMAIN_TOKEN"],
    failure: undefined,
  });
});
test("an installed token is never silently replaced", async () => {
  assert.deepEqual(await simulate({ existing: true }), {
    issued: 0,
    changes: [],
    failure: "Un jeton est déjà configuré. Aucun remplacement.",
  });
});
test("missing provisioning consent gives actionable guidance without exposing stderr", async () => {
  const result = await simulate({ denied: true });
  assert.equal(result.issued, 0);
  assert.deepEqual(result.changes, []);
  assert.match(
    result.failure,
    /Account API Token Provisioning.*Sensitive scopes.*Authorize/,
  );
});
test("a control hostname pointing to another Worker blocks installation", async () => {
  assert.deepEqual(await simulate({ mismatch: true }), {
    issued: 1,
    changes: [],
    failure: "Hôte de contrôle incohérent.",
  });
});

test("a legacy deployment keeps its control host and secret namespace", async () => {
  assert.deepEqual(await simulate({ legacy: true }), {
    issued: 1,
    changes: ["XPO_DOMAIN_TOKEN"],
    failure: undefined,
  });
});
