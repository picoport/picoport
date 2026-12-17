// One-time administration of an existing Picoport relay. No Cloudflare credentials
// are included in the repository or delivered to Picoport client machines.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const defaultConfig = new URL("../wrangler.jsonc", import.meta.url);
const localCf = fileURLToPath(new URL("../.cf-bin", import.meta.url));

function deployment({ name: service, vars }) {
  const prefix = "PICOPORT_DOMAIN" in vars ? "PICOPORT" : "XPO";
  const domain = vars[prefix + "_DOMAIN"];
  if (
    !service ||
    service !== vars[prefix + "_SERVICE"] ||
    !domain ||
    !/^[a-z0-9.-]+$/.test(domain)
  )
    throw new Error("Vérifier la zone et le nom du Worker.");
  return {
    service,
    domain,
    prefix,
    host: prefix.toLowerCase() + "." + domain,
    label: "Picoport domains " + domain,
    secret: prefix + "_DOMAIN_TOKEN",
  };
}

function cloudflareCli(env, spawn) {
  return function cf(args, interactive = false) {
    const cmd = existsSync(localCf) ? [process.execPath, localCf] : ["cf"];
    const run = spawn(
      cmd[0],
      [...cmd.slice(1), ...args, ...(interactive ? [] : ["--quiet"])],
      {
        env,
        cwd: env.HOME,
        timeout: interactive ? 400000 : 45000,
        encoding: "utf8",
        stdio: interactive ? "inherit" : "pipe",
      },
    );
    // API response bodies, stderr and command arguments may contain credentials.
    if (run.status !== 0) {
      if (
        args.slice(0, 3).join(" ") === "accounts tokens create" &&
        /\[9109\]|403 Forbidden/.test(run.stderr ?? "")
      )
        throw new Error(
          "Création du jeton refusée. Relancer et activer « Account API Token Provisioning » dans « Sensitive scopes » avant de cliquer sur « Authorize ». Vérifier aussi le rôle du compte.",
        );
      throw new Error(
        "Échec de cf " +
          args.slice(0, 3).join(" ") +
          (run.error?.code === "ENOENT" ? " (Cloudflare CLI cf absent)" : ""),
      );
    }
    if (!interactive) {
      try {
        return JSON.parse(run.stdout);
      } catch {
        throw new Error("Réponse Cloudflare illisible.");
      }
    }
  };
}

function policies(account, zone) {
  // IDs from the Cloudflare permission group API. No permission to write DNS,
  // create tokens or act on other accounts is delegated to the relay.
  return [
    {
      effect: "allow",
      resources: { ["com.cloudflare.api.account." + account]: "*" },
      permission_groups: [
        { id: "e086da7e2179491d91ee5f35b3ca210a" }, // Workers Scripts Write
      ],
    },
    {
      effect: "allow",
      resources: { ["com.cloudflare.api.account.zone." + zone]: "*" },
      permission_groups: [
        { id: "28f4b596e7d643029c524985477ae49a" }, // Workers Routes Write
        { id: "82e64a83756745bbbb1c9c2701bf816b" }, // DNS Read
      ],
    },
  ];
}

async function setup({ env, cf, dry, request, log, config }) {
  const { service, domain, prefix, host, label, secret } = deployment(config);
  log("Relais", service, "— zone", domain);
  log(
    "Le jeton dédié autorise l’édition des Workers du compte, les routes Workers et la lecture DNS de cette zone.",
  );
  if (!dry) {
    log(
      "Dans Cloudflare, activer « Account API Token Provisioning » dans « Sensitive scopes » avant de cliquer sur « Authorize ». Cette permission sert uniquement pendant la configuration.",
    );
    cf(
      [
        "auth",
        "login",
        "--device",
        "--no-use-keyring",
        "--scopes",
        "user:read",
        "account:read",
        "zone:read",
        "workers:read",
        "workers-scripts.write",
        "workers-routes.write",
        "dns.read",
        "account_api_tokens:create",
      ],
      true,
    );
  }
  const zones = dry
    ? [
        {
          id: "1".repeat(32),
          account: { id: "2".repeat(32) },
          name: domain,
          status: "active",
        },
      ]
    : cf(["zones", "list", "--name", domain]);
  if (
    zones.length !== 1 ||
    zones[0].name !== domain ||
    zones[0].status !== "active"
  )
    throw new Error("Zone active introuvable.");
  const {
    id: zone,
    account: { id: account },
  } = zones[0];
  if (![zone, account].every((id) => /^[a-f0-9]{32}$/.test(id)))
    throw new Error("Identifiants non valides.");
  env.CLOUDFLARE_ACCOUNT_ID = account;
  const list = () =>
    cf(["workers", "secrets", "list", "--worker", service]).map((s) => s.name);
  if (!dry) {
    const keys = list();
    if (keys.includes(secret))
      throw new Error("Un jeton est déjà configuré. Aucun remplacement.");
    if (
      !["USERS", "ACCOUNT_ID", "ZONE_ID"].every((k) =>
        keys.includes(prefix + "_" + k),
      )
    )
      throw new Error(
        "Configurer d’abord le compte, la zone et les utilisateurs du relais.",
      );
  }
  const issued = cf([
    "accounts",
    "tokens",
    "create",
    "--name",
    label,
    "--policies",
    JSON.stringify(policies(account, zone)),
    ...(dry ? ["--dry-run"] : []),
  ]);
  if (dry) {
    if (issued.method !== "POST" || issued.body.policies.length !== 2)
      throw new Error("Simulation incorrecte");
    log("Requête de création validée à blanc. Aucun changement.");
    return;
  }
  try {
    if (!issued.value || issued.status !== "active")
      throw new Error("Jeton non disponible.");
    const api = async (route, payload) => {
      const response = await request(
        "https://api.cloudflare.com/client/v4" + route,
        {
          method: payload ? "PUT" : "GET",
          headers: {
            Authorization: "Bearer " + issued.value,
            "Content-Type": "application/json",
          },
          body: payload ? JSON.stringify(payload) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        },
      );
      if (!response.ok)
        throw new Error("Cloudflare a répondu " + response.status);
      const data = await response.json();
      if (!data.success) throw new Error("Requête Cloudflare refusée.");
      return data.result;
    };
    const records = await api(
      "/zones/" + zone + "/dns_records?name.exact=" + host,
    );
    const endpoint = "/accounts/" + account + "/workers";
    const bound = await api(
      endpoint + "/domains?zone_id=" + zone + "&hostname=" + host,
    );
    if (
      !records.some((r) => r.name === host) ||
      !bound.some(
        (r) =>
          r.hostname === host && r.service === service && r.zone_id === zone,
      )
    )
      throw new Error("Hôte de contrôle incohérent.");
    if (list().includes(secret))
      throw new Error("Un autre administrateur a déjà configuré ce relais.");
    await api(
      endpoint + "/scripts/" + encodeURIComponent(service) + "/secrets",
      { name: secret, type: "secret_text", text: issued.value },
    );
    if (!list().includes(secret))
      throw new Error("Installation du secret à vérifier.");
    log(
      "Jeton installé sur",
      service,
      "pour",
      domain + ". Vérifier les deux modes avec picoport http.",
    );
  } catch (error) {
    log(
      "Contrôler le jeton de compte « " +
        label +
        " » et le révoquer s’il est inutilisé.",
    );
    throw error;
  }
}
export async function activate({
  dry = false,
  config = JSON.parse(readFileSync(defaultConfig, "utf8")),
  spawn = spawnSync,
  request = fetch,
  log = console.log,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "picoport-setup-"));
  const env = {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"),
    PATH: process.env.PATH,
    TMPDIR: tmpdir(),
    LANG: "en_US.UTF-8",
    TERM: process.env.TERM,
    CF_TELEMETRY_DISABLED: "1",
    WRANGLER_SEND_METRICS: "false",
  };

  try {
    await setup({
      env,
      cf: cloudflareCli(env, spawn),
      dry,
      request,
      log,
      config,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    if (
      process.argv.length > 3 ||
      (process.argv[2] && process.argv[2] !== "--dry-run")
    )
      throw new Error("Usage: enable-domains [--dry-run]");
    const dry = process.argv[2] === "--dry-run";

    const file = process.env.PICOPORT_WRANGLER_CONFIG ?? defaultConfig;
    const config = JSON.parse(readFileSync(file, "utf8"));
    if (!dry && deployment(config).domain === "example.com")
      throw new Error(
        "Remplacer example.com par votre zone dans la configuration Wrangler avant l’activation.",
      );
    await activate({ dry, config });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
