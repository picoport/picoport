import { type Connection, type Env, local } from "./config.ts";

export type Binding = { id: string; hostname: string };
type Domain = Binding & {
  service: string;
  zone_id: string;
  environment: string;
};
type CloudflareResult<T> = { success: boolean; result: T };

async function request(
  env: Env,
  path: string,
  method = "GET",
  data?: object,
): Promise<Response> {
  const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
    method,
    headers: {
      Authorization: "Bearer " + env.PICOPORT_DOMAIN_TOKEN,
      "Content-Type": "application/json",
    },
    body: data && JSON.stringify(data),
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  return response;
}

async function unpack<T>(response: Response): Promise<T> {
  if (!response.ok)
    throw new Error(
      "Cloudflare API rejected domain operation (" + response.status + ")",
    );
  const result = await response.json<CloudflareResult<T>>();
  if (!result.success)
    throw new Error("Cloudflare API domain operation failed");
  return result.result;
}

async function api<T>(
  env: Env,
  path: string,
  method = "GET",
  data?: object,
): Promise<T> {
  return unpack<T>(await request(env, path, method, data));
}

const domains = (env: Env) =>
  "/accounts/" + env.PICOPORT_ACCOUNT_ID + "/workers/domains";
const owned = (env: Env, entry: Domain, host: string) =>
  entry.hostname === host &&
  entry.service === env.PICOPORT_SERVICE &&
  entry.zone_id === env.PICOPORT_ZONE_ID &&
  entry.environment === "production";

// Fail closed. Never take over an existing record, even on the first reservation.
export async function provision(
  env: Env,
  config: Connection,
): Promise<Binding | null> {
  if (local(env)) return null;
  const hostname = new URL(config.url).hostname;
  if (
    env.PICOPORT_HOSTS?.split(",")
      .map((n) => n.trim())
      .includes(config.name)
  )
    return null;
  if (
    !env.PICOPORT_ACCOUNT_ID ||
    !env.PICOPORT_ZONE_ID ||
    !env.PICOPORT_DOMAIN_TOKEN
  ) {
    throw new Error("No domain provisioning configured for this name");
  }
  const dns = await api<unknown[]>(
    env,
    "/zones/" +
      env.PICOPORT_ZONE_ID +
      "/dns_records?name.exact=" +
      encodeURIComponent(hostname),
  );
  if (dns.length !== 0) throw new Error("DNS name unavailable");
  const result = await api<Domain>(env, domains(env), "PUT", {
    zone_id: env.PICOPORT_ZONE_ID,
    hostname,
    service: env.PICOPORT_SERVICE,
    environment: "production",
    override_existing_origin: false,
  });
  if (!owned(env, result, hostname) || !result.id)
    throw new Error("Unexpected domain binding");
  return { id: result.id, hostname };
}

// Only ephemeral bindings recorded by this object can ever reach this function.
export async function release(env: Env, binding: Binding) {
  if (local(env) || !env.PICOPORT_DOMAIN_TOKEN)
    throw new Error("Domain cleanup unavailable");
  const path = domains(env) + "/" + encodeURIComponent(binding.id);
  const lookup = await request(env, path);
  // Cleanup alarms may be delivered again after a successful detach.
  if (lookup.status === 404) return;
  const current = await unpack<Domain>(lookup);
  if (current.id !== binding.id || !owned(env, current, binding.hostname))
    return;
  const removed = await request(env, path, "DELETE");
  // Cloudflare can return an empty 204 instead of a JSON success envelope.
  if (removed.status !== 204 && removed.status !== 404) await unpack(removed);
}
