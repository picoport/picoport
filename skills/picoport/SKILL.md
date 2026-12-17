---
name: picoport
description: Use Picoport to share a local HTTP or HTTPS app, test a webhook, protect a preview, troubleshoot a tunnel, or move a named URL between machines. Use when Picoport is requested or already configured for the project.
license: GPL-3.0-only
---

# Picoport

Picoport connects a local app to a team's Cloudflare Worker over an outbound WebSocket. The relay supplies a public HTTPS URL and handles DNS and TLS. The client supports HTTP, streaming and WebSockets. It cannot forward arbitrary TCP.

## Check the target

- For instructions or a command example, leave the app private. Open a tunnel only when the user requests exposure of that service. Check the protocol, port and access requirements first. The **whole service**, including debug routes, becomes reachable.
- Check a harmless route on `127.0.0.1` from the machine running the client. A cloud agent's loopback belongs to its own environment. If the app runs on the user's laptop, give them the command to run there.
- Run `picoport --version`. If installation is requested, use stable Rust and Cargo with `cargo install --locked --git https://github.com/picoport/picoport.git --bin picoport`. The [installation guide](https://github.com/picoport/picoport#install-the-client) covers PATH and local builds.

## Connect to a relay

Use the configured, trusted control origin. A stock build has no default relay. If missing, ask for the team's HTTPS control URL, e.g. `https://picoport.example.com`, and set `PICOPORT_SERVER` for the relevant commands. Keep tokens tied to their intended relay. Before switching servers, check for `PICOPORT_TOKEN` and legacy `XPO_TOKEN` overrides without printing their values.

Verify the account with `picoport whoami`. To sign in, have the user run `picoport login` in a private terminal, or use a securely injected `PICOPORT_TOKEN` directly. Login persists the token in plaintext per origin, including an environment override. Never request secrets in chat, echo them, or put them in command arguments. Client machines need no Cloudflare credentials.

If there is no relay, offer the [loopback demo](https://github.com/picoport/picoport#try-it-locally). For an explicit hosting request, follow the [operator guide](https://github.com/picoport/picoport#deploy-your-own-relay). Verify the intended account and zone before any deployment or DNS change.

## Choose one command

| Request | Example |
| --- | --- |
| Temporary review with a password | `picoport http 5173 --ttl 30m --password` |
| Repeatable webhook URL with request summaries | `picoport http 3000 --name hooks --ttl 1h --inspect` |
| App serving TLS locally | `picoport https 8443 --name studio --password` |

- `http` and `https` describe the local origin. HTTPS requires a trusted certificate valid for `127.0.0.1`. Ports range from 1 to 65535.
- Without `--password`, anyone with the URL can reach the app unless it has its own authentication. For Basic auth, pass the flag on **every** launch. The visitor username is `picoport`. Use a private prompt or securely injected `PICOPORT_PASSWORD`. This consumes the `Authorization` header. Keep app authentication for Bearer APIs and verify webhook signatures in the app.
- Omitting `--name` requires dynamic hostnames. A named URL stays reserved to the account after shutdown. Use 1–40 lowercase ASCII letters, digits or internal hyphens. Fixed-host relays require a configured name.
- `--ttl` accepts whole seconds from 1s through 7d. Without it the session lasts while connected.

## Verify and stop

Keep the process alive for the requested session. Use the actual URL printed on stdout, preserving the requested path. Check a safe route over HTTPS before claiming success. A password challenge (401) verifies the gate only. Allow time for DNS and TLS on a new name. Report the URL, access requirements, expiration and how to stop it. If the environment cannot keep the process alive, say so.

Ctrl+C stops your tunnel and leaves the app running. For a handoff, check `picoport list` across machines, stop the requested session with `picoport stop hooks` and reuse that name on the other machine with the same account. Avoid stopping unrelated sessions. A reserved URL returns 404 offline.

For a control 401, check the relay and token source. For 403/409, check ownership and active sessions. For 502, retest the local origin. For a startup 503, check host provisioning with the operator. For a visitor 503 Tunnel busy, compare the local origin and read `picoport stats NAME`. A current relay accepts `--connections 1` through `--connections 8` with 32 exchanges each and four slots per tunnel reserved for non-media traffic. Extra connections share the same upload bandwidth. Coordinate a restart before changing an active session. See [limits and troubleshooting](https://github.com/picoport/picoport#troubleshooting).
