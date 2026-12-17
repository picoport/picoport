import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

// Only the digest reaches Wrangler. Identity is stable across local restarts,
// while the temporary token is intentionally different on every launch.
const token = randomBytes(32).toString("base64url");
const users = JSON.stringify({
  dev: createHash("sha256").update(token).digest("hex"),
});
const require = createRequire(import.meta.url);
const wrangler = spawn(
  process.execPath,
  [
    require.resolve("wrangler"),
    "dev",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    "8787",
    "--no-infer-origin-from-routes",
    "--var",
    "PICOPORT_LOCAL:true",
    "--var",
    "PICOPORT_USERS:" + users,
  ],
  {
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
    },
    stdio: "inherit",
  },
);

console.error("Relais local temporaire sur http://127.0.0.1:8787");
console.error("Jeton local du compte dev pour picoport login");
console.error(token);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!wrangler.killed) wrangler.kill(signal);
  });
}
wrangler.on("exit", (code) => {
  process.exitCode = code ?? 0;
});
