const hop = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function requestHeaders(req: Request, url: URL, password: boolean) {
  const hide = new Set(
    (req.headers.get("connection") ?? "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim()),
  );
  const headers: [string, string][] = [];
  for (const [key, value] of req.headers) {
    if (
      hop.has(key) ||
      hide.has(key) ||
      /^(cf-|x-picoport-|x-xpo-|x-forwarded-|x-real-ip$|forwarded$|host$)/.test(
        key,
      )
    )
      continue;
    if (key.startsWith("sec-websocket-") && key !== "sec-websocket-protocol")
      continue;
    if (password && key === "authorization") continue;
    headers.push([key, value]);
  }
  headers.push(
    ["x-forwarded-host", url.host],
    ["x-forwarded-proto", url.protocol.slice(0, -1)],
  );
  return headers;
}

export function responseHeaders(entries: [string, string][]) {
  const headers = new Headers();
  for (const [key, value] of entries) {
    const name = key.toLowerCase();
    if (
      hop.has(name) ||
      /^(cf-|x-picoport-|x-xpo-|clear-site-data$|cdn-cache-control$|cloudflare-cdn-cache-control$)/.test(
        name,
      )
    )
      continue;
    // Keep an application's HTTP cookies scoped to its own host.
    headers.append(
      key,
      name === "set-cookie"
        ? value.replace(/;\s*domain\s*=[^;]*/gi, "")
        : value,
    );
  }
  headers.set("cache-control", "private, no-store");
  headers.set("x-robots-tag", "noindex, nofollow");
  return headers;
}
