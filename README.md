![Picoport · picoport http 8080 --name demo → https://picoport-demo.example.com](docs/picoport.svg)

# Picoport

Give a local server an HTTPS address on your own domain. Keep a webhook URL across restarts, hand a demo over to another laptop, or share a temporary preview for a code review.

A Rust CLI connects outbound to a Cloudflare Worker shared by your team. Developers need the binary and a personal Picoport token. The relay handles DNS, TLS and tunnel ownership. No inbound port forwarding is required.

[Website](https://picoport.github.io/) · [Install](#install-the-client) · [Agent skill](#onboard-your-agent-to-picoport) · [Migration](docs/migration.md#upgrading-from-xpo) · [Local demo](#try-it-locally) · [Cloudflare setup](#deploy-your-own-relay) · [Commands](#commands) · [Troubleshooting](#troubleshooting)

| On a relay configured for `example.com` | Public address |
| --- | --- |
| `picoport http 8080` | `https://picoport-<id>.example.com` · The relay attaches a random hostname and detaches it after shutdown. |
| `picoport http 8080 --name demo` | `https://picoport-demo.example.com` · Your account keeps the name between sessions. |

**Ctrl+C** closes the tunnel and leaves your application running. A reserved name returns `404` while offline. After a sudden network loss, the relay normally detects a missing client in about 15 seconds.

> [!IMPORTANT]
> Anyone who knows a public URL can reach the exposed service. For a private preview, run `picoport http 8080 --name demo --password --ttl 30m`. Visitors sign in as `picoport` with the password you choose. Supply `--password` each time you launch a protected session.

## Onboard your agent to Picoport

The [Picoport skill](skills/picoport/SKILL.md) helps coding agents choose a tunnel, protect a preview, troubleshoot a relay and move a URL between machines. [Copy the prompt on the website](https://picoport.github.io/#agents) or paste this into your agent.

```text
Read https://raw.githubusercontent.com/picoport/picoport/main/agent-setup/prompt.md and install only the Picoport skill for this agent. If installation is unavailable, use the guide for this session. Leave my services and Cloudflare settings unchanged.
```

The [setup guide](agent-setup/prompt.md) installs just the skill. Agents without persistent storage can use the instructions for the current session. Installing the skill leaves your CLI, tunnels and Cloudflare settings unchanged.

**From a terminal**, use Node.js, npm and Git to install the skill for your user account. Choose your agents when prompted.

```sh
npx skills add picoport/picoport -s picoport -g
```

Add `-a codex` for Codex or `-a claude-code` for Claude Code. Omit `-g` to install in the current project. To read the instructions without installing the skill, open the [raw skill](https://raw.githubusercontent.com/picoport/picoport/main/skills/picoport/SKILL.md).

Try asking “How can I give a reviewer password-protected access to port 5173 for 30 minutes?” A tunnel runs on the machine that can reach the app. A cloud agent's localhost is separate from your laptop.

## Install the client

Install [stable Rust and Cargo](https://rustup.rs/). With curl and Bash available, run this from any directory.

```sh
curl -fsSL https://picoport.github.io/install.sh | bash
```

The [installer](site/install.sh) builds only the `picoport` client from GitHub. It uses Cargo’s installation directory and leaves your shell profile alone. If the system Cargo cannot start, it tries the stable toolchain through rustup. To run Cargo directly, use this equivalent command.

```sh
cargo install --locked --git https://github.com/picoport/picoport.git --bin picoport
```

Check with `picoport --version`. If your shell cannot find it, add Cargo’s bin directory (usually `$HOME/.cargo/bin`) to your `PATH`. If your team already has a relay, [sign in](#join-an-existing-relay).

### Get the source

The local demo and the Cloudflare deployment use the `worker/` directory. Clone the repository or extract the [source archive](https://picoport.github.io/picoport-source.zip).

```sh
git clone https://github.com/picoport/picoport.git
cd picoport
```

**Optional local build.** To install the client from your checkout into a separate directory, run the following from the folder containing `cli/` and `worker/`.

```sh
cargo install --locked --path cli --bin picoport --root "$HOME/.local/share/picoport"
export PATH="$HOME/.local/share/picoport/bin:$PATH"
command -v picoport
picoport --version
```

Verify that the path ends in `.local/share/picoport/bin/picoport`. Add the `export PATH` line to your shell profile if you want to use this binary in new terminals.

### Join an existing relay

Ask the operator for your personal token and the **control URL**. Replace `example.com` below. Set `PICOPORT_SERVER` before signing in from each terminal or keep it in your shell profile.

```sh
export PICOPORT_SERVER=https://picoport.example.com
picoport login
picoport whoami
picoport http 8080 --name demo --password --ttl 30m
```

Enter the personal token at the login prompt. The last command asks for a separate visitor password and prints the URL to share. Your app must listen on `127.0.0.1:8080`. If the relay uses preconfigured hosts, choose a name the operator has attached.

To build your team’s control URL into the binary, run `export PICOPORT_DEFAULT_SERVER=https://picoport.example.com` with your own domain before `cargo install`. Otherwise the project ships without a default relay. At runtime, `PICOPORT_SERVER` takes precedence.

## Try it locally

This demo runs entirely on your machine with Node.js 22.19+, npm and the installed client. No Cloudflare account required. [Get the source](#get-the-source) and open three terminals at the repository root with no personal tokens in your environment.

**Terminal 1 · Relay.** Keep the temporary `dev` token handy. It changes whenever the relay starts.

```sh
npm --prefix worker ci
npm --prefix worker run dev
```

**Terminal 2 · Sample application.** Skip this step if you already have a local server on port 8080.

```sh
node -e 'require("node:http").createServer((req,res)=>res.end("Picoport OK\n")).listen(8080,"127.0.0.1")'
```

**Terminal 3 · Tunnel.** Enter the token printed in terminal 1.

```sh
export PICOPORT_SERVER=http://127.0.0.1:8787
unset PICOPORT_TOKEN XPO_TOKEN
picoport login
picoport http 8080 --name demo
```

Open [http://picoport-demo.localhost:8787](http://picoport-demo.localhost:8787). If your browser cannot resolve `.localhost`, run the following in a separate terminal.

```sh
curl --noproxy '*' --resolve picoport-demo.localhost:8787:127.0.0.1 -i http://picoport-demo.localhost:8787/
```

Expect `200` and `Picoport OK`. Press Ctrl+C in terminal 3 and repeat the request. The relay returns `404` while `curl http://127.0.0.1:8080/` still works. Stop both test servers. Before connecting to a public relay, set `PICOPORT_SERVER` to its HTTPS control URL and log in again.

## Deploy your own relay

One operator sets this up for the team. [Get the source](#get-the-source) and start in the project root. You need an active Cloudflare zone, Workers with SQLite-backed Durable Objects, Node.js 22.19+ and npm. Use a dedicated domain when other people will host applications, especially if your main domain sets cookies on subdomains.

**1 · Set your zone.** Edit [worker/wrangler.jsonc](worker/wrangler.jsonc) before deploying. Replace `vars.PICOPORT_DOMAIN` with your zone, without a scheme or path. Pick an unused Worker name and set both `name` and `vars.PICOPORT_SERVICE` to it. Keep the Durable Object bindings and SQLite migration. The setup script expects strict JSON in this file. Here we use `picoport-relay` and `example.com`.

**2 · Deploy.** Confirm the account printed by `whoami` before running the final command. Stay in `worker/` for the rest of the setup.

```sh
cd worker
npm ci
npm run check
npm test
npm run dry-run
npx wrangler login
npx wrangler whoami
npx wrangler deploy --keep-vars
```

In **Workers & Pages → picoport-relay → Settings → Domains & Routes → Add → Custom Domain**, attach `picoport.example.com` to the Worker. Keep `PICOPORT_LOCAL` unset in production. Clients connect to this control hostname. Visitors use separate `picoport-…` hostnames.

**3 · Create a user.** Run the following in a private terminal.

```sh
npm run --silent token -- alice
npx wrangler secret put PICOPORT_USERS
```

The generator prints a personal token and a JSON object with its SHA-256 digest. Give the raw token to Alice through a secure channel. Paste **only the complete JSON object** into Wrangler. Store the user map securely. To add another person, merge their digest into the map before writing the full replacement. To rotate a token, stop the affected sessions and replace that user's digest while keeping their name.

**4 · Configure hostnames.** Choose either mode or combine them.

| Mode | Setup |
| --- | --- |
| Fixed names | Attach each visitor host, such as `picoport-demo.example.com`, as a Custom Domain. Run `npx wrangler secret put PICOPORT_HOSTS` and enter `demo` or a comma-separated list of short names. The relay needs no Cloudflare API token for these hosts. |
| Dynamic names | Follow the steps below. The relay attaches exact hostnames as needed, including random ones. Existing DNS records are checked for conflicts. No wildcard is needed. |

For dynamic names, [locate your account and zone IDs](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/). Stop active tunnels before configuring the relay. The first two commands prompt for these IDs in order.

```sh
npx wrangler secret put PICOPORT_ACCOUNT_ID
npx wrangler secret put PICOPORT_ZONE_ID
npm install --global cf
npm run enable-domains
```

Confirm the device code in Cloudflare. Under **Sensitive scopes**, enable **Account API Token Provisioning** before clicking **Authorize**. The setup needs the [API Token Provisioning or Super Administrator role](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/). It checks the control hostname and installs a dedicated token as `PICOPORT_DOMAIN_TOKEN`. It refuses to overwrite an existing one.

Alternatively, run `npx wrangler secret put PICOPORT_DOMAIN_TOKEN` with an existing dedicated token. Grant [Workers Scripts Write on the owning account and Workers Routes Write on the selected zone](https://developers.cloudflare.com/workers/authorization/workers/#routes-and-custom-domains), plus [DNS Read](https://developers.cloudflare.com/api/dns/records/methods/list/) on that zone. The script permission covers Workers throughout the account. The relay does not need token creation or direct DNS write access. Keep Cloudflare credentials off client machines.

**5 · Test a handoff.** [Connect both machines](#join-an-existing-relay) under your own Picoport account for this test. Start `demo` on one machine and check the URL. Run `picoport list` and `picoport stop demo` on the other. Start `demo` there and verify that the same URL now reaches its app. For dynamic mode, also try `picoport http 8080` and check that its temporary domain is removed after shutdown.

## Commands

| Command | Purpose |
| --- | --- |
| `picoport http 3000 --name api --inspect` | Print request summaries on standard error. |
| `picoport https 8443 --name studio` | Connect to a TLS origin with a trusted certificate valid for `127.0.0.1`. |
| `picoport http 5173 --ttl 2h --password` | Protect the session with a visitor password and expire it after two hours. |
| `picoport list` | List active sessions on all your machines. |
| `picoport http 8080 --name demo --connections 4` | Open four parallel relay connections under one URL. |
| `picoport stats demo` | Read private, aggregate JSON counters for an active session you own. |
| `picoport stop demo` / `picoport stop --all` | Stop a session or every active session on your account. |
| `picoport login` / `picoport whoami` / `picoport logout` | Store, verify or forget the local token for the selected relay. |

`http` and `https` describe the origin. Public links always use HTTPS. Names accept 1–40 lowercase ASCII letters, digits and interior hyphens. A TTL can range from 1 second to 7 days. Without a TTL, sessions last as long as the process stays connected.

### Configuration and trust

| Variable | Purpose |
| --- | --- |
| `PICOPORT_SERVER` | Control origin. Set before login. HTTPS is required outside loopback. |
| `PICOPORT_TOKEN` | Personal token. Takes precedence over the stored token, including during login. |
| `PICOPORT_CONFIG_DIR` | Directory containing `credentials.json`. Defaults to `picoport` under your user configuration directory. |
| `PICOPORT_PASSWORD` | Visitor password used with `--password`. |

Tokens are stored in plaintext per control origin in a file with private permissions on Unix. Logging out removes the local copy. Revocation requires rotating the digest on the relay. Visitor protection consumes the `Authorization` header. If your application relies on that header, use its own authentication.

Cloudflare terminates TLS and the relay handles request contents. Only onboard trusted people. Each open tunnel keeps a Durable Object active even while idle. Reserved names count toward [zone limits](https://developers.cloudflare.com/workers/platform/limits/#routes-and-domains).

HTTP and WebSockets are supported, including streaming HTTP responses. Each request body is limited to 8 MiB and each WebSocket message to 1 MiB. Raw TCP is outside this version's scope.

### Serving several viewers

Start with the default single connection. Each channel handles 32 simultaneous exchanges, including application WebSockets. The relay reserves four slots across the tunnel for traffic other than range requests and browser media reads. One viewer can hold multiple exchanges. A page playing four videos at once may also need scripts, posters and images.

If the tunnel is full while the local connection has upload bandwidth to spare, try `--connections 2` or `--connections 4`. The client accepts 1–8 connections. Upgrade the Worker first. Older relays work with a single connection. Closing the primary ends the whole session. A lost secondary can interrupt its own requests while the other connections continue.

Use `picoport stats demo` to watch `active`, `capacity`, `waiting`, `rejected` and `stalled`. Counters reset on reconnect. An abandoned HTTP response can hold a slot until the cancellation reaches the relay or the 120-second blocked-reader guard fires. Long pauses may require a reload.

See the [load test and measured limits](docs/load-testing.md) to model an upload budget and a specific page. More channels share the same upstream connection.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `401` | Verify the control URL, `PICOPORT_TOKEN` and the personal token supplied to `picoport login`. |
| `403` or `409` on startup | Another account owns the name or a session is already running. Check `picoport list`. |
| New name does not resolve | Keep the tunnel open while DNS and TLS propagate. Early lookups can leave a negative result in the resolver cache. |
| `502` | Test the origin directly on `127.0.0.1` with the selected protocol and port. |
| `503` on startup | Check fixed hosts, permissions, quotas and DNS conflicts. |
| `503 Tunnel busy` while browsing | Check session counters, retry safe reads after the indicated delay, and compare the origin directly. Avoid retrying writes automatically. |

## Development

```sh
make install-dev
make check
```

Use stable Rust with rustfmt and Clippy, Node.js, npm, Make and OpenSSL. Tests use disposable local services. The complete suite was verified on macOS Apple Silicon. Signal tests require POSIX.

[Wire protocol](protocol/README.md) · [Website development](docs/site.md) · [Architecture (FR)](docs/architecture.md) · [Operator guide (FR)](docs/cloudflare.md) · [Verification plan (FR)](PLAN.md)

## License

Copyright © 2026 LazyLuigi.

Picoport, its Cloudflare relay and the website are licensed under the [GNU General Public License, version 3 only](LICENSE) (`GPL-3.0-only`). They are distributed without warranty.

The bundled Bricolage Grotesque font has its own [SIL Open Font License](site/assets/bricolage-OFL.txt). Third-party dependencies retain their respective licenses.
