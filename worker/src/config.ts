import type { Directory, Tunnel } from "./index.ts";

export interface Env {
  TUNNELS: DurableObjectNamespace<Tunnel>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  PICOPORT_DOMAIN: string;
  PICOPORT_USERS?: string;
  PICOPORT_LOCAL?: string;
  PICOPORT_HOSTS?: string;
  PICOPORT_SERVICE: string;
  PICOPORT_ACCOUNT_ID?: string;
  PICOPORT_ZONE_ID?: string;
  PICOPORT_DOMAIN_TOKEN?: string;
}

// Keep each deployment on one namespace. Never combine credentials, users
// or hosts from a previous Worker with a new deployment.
type LegacyEnv = Pick<Env, "TUNNELS" | "DIRECTORY"> & {
  XPO_DOMAIN: string;
  XPO_SERVICE: string;
  XPO_USERS?: string;
  XPO_LOCAL?: string;
  XPO_HOSTS?: string;
  XPO_ACCOUNT_ID?: string;
  XPO_ZONE_ID?: string;
  XPO_DOMAIN_TOKEN?: string;
};
export type Bindings = Env | LegacyEnv;

export function settings(raw: Bindings): Env {
  if ("PICOPORT_DOMAIN" in raw) return raw;
  return {
    TUNNELS: raw.TUNNELS,
    DIRECTORY: raw.DIRECTORY,
    PICOPORT_DOMAIN: raw.XPO_DOMAIN,
    PICOPORT_SERVICE: raw.XPO_SERVICE,
    PICOPORT_LOCAL: raw.XPO_LOCAL,
    PICOPORT_USERS: raw.XPO_USERS,
    PICOPORT_HOSTS: raw.XPO_HOSTS,
    PICOPORT_ACCOUNT_ID: raw.XPO_ACCOUNT_ID,
    PICOPORT_ZONE_ID: raw.XPO_ZONE_ID,
    PICOPORT_DOMAIN_TOKEN: raw.XPO_DOMAIN_TOKEN,
  };
}

export type Connection = {
  user: string;
  name: string;
  url: string;
  temporary: boolean;
  ttl: number;
  password: string | null;
};

export const validName = (s: string) =>
  /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(s);
export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const local = (env: Env) => String(env.PICOPORT_LOCAL) === "true";
export const error = (status: number, message: string, extra = {}) =>
  Response.json(
    { error: message },
    { status, headers: { "cache-control": "no-store", ...extra } },
  );
export const ok = (body: unknown) =>
  Response.json(body, { headers: { "cache-control": "no-store" } });

const encoder = new TextEncoder();
const digest = async (value: string | Uint8Array) =>
  hex(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        typeof value === "string"
          ? encoder.encode(value)
          : (value as Uint8Array<ArrayBuffer>),
      ),
    ),
  );
function sameHash(a: string, b: string) {
  return (
    /^[a-f0-9]{64}$/.test(b) &&
    crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b))
  );
}

export async function identity(header: string | null, env: Env) {
  if (!header || !/^Bearer [!-~]{32,512}$/.test(header) || !env.PICOPORT_USERS)
    return;
  const tokenHash = await digest(header.slice(7));
  const users: unknown = JSON.parse(env.PICOPORT_USERS);
  if (!users || typeof users !== "object" || Array.isArray(users)) return;
  return Object.entries(users).find(
    ([user, hash]) =>
      validName(user) && typeof hash === "string" && sameHash(tokenHash, hash),
  )?.[0];
}

export async function allowed(header: string | null, hash: string) {
  if (!header || !/^Basic /i.test(header) || header.length > 4096) return false;
  try {
    const raw = atob(header.slice(6));
    const colon = raw.indexOf(":");
    if (colon < 0 || !["picoport", "xpo"].includes(raw.slice(0, colon)))
      return false;
    return sameHash(
      await digest(
        Uint8Array.from(raw.slice(colon + 1), (c) => c.charCodeAt(0)),
      ),
      hash,
    );
  } catch {
    return false;
  }
}

export function parseOptions(url: URL, password: string | null) {
  const name = url.searchParams.get("name");
  const ttl = url.searchParams.get("ttl");
  if (name !== null && !validName(name)) return;
  if (ttl !== null && (!/^[1-9]\d{0,5}$/.test(ttl) || Number(ttl) > 604800))
    return;
  if (password !== null && !/^[a-f0-9]{64}$/.test(password)) return;
  return {
    name: name ?? hex(crypto.getRandomValues(new Uint8Array(16))),
    temporary: name === null,
    ttl: Number(ttl),
    password,
  };
}
