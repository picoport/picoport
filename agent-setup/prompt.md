# Onboard your agent to Picoport

Picoport gives a local web server a public HTTPS address on a domain your team controls. A Rust client opens an outbound WebSocket to a Cloudflare Worker. One relay serves multiple developers and machines. No inbound port forwarding is required.

## Set up the skill

The onboarding request covers the **Picoport skill only**. Leave the client, credentials, running services, DNS and Cloudflare account unchanged. The examples below are reference material.

1. Read the [Picoport skill](https://raw.githubusercontent.com/picoport/picoport/main/skills/picoport/SKILL.md) and use it in this session. If you already have this skill, reuse it. Preserve any local customizations.
2. For a requested installation in a persistent environment with Node.js, npm and Git, run **one** matching command below. These target the current user's skills directory. Codex shares its directory with other compatible agents. Use project scope only when requested, by omitting `--global`.
3. If the agent cannot install skills, lacks a shell or has only temporary storage, use the instructions in memory. Do the same for a read-only request. Do not install dependencies or change a project to work around an unavailable installation.
4. Verify the installed `picoport/SKILL.md` in the directory reported by the installer. Tell the user whether the skill is installed or available for this session only. If needed, suggest starting a new session. Give one relevant example and stop here unless the user asked for more.

**Codex**

```sh
npx -y skills add picoport/picoport --skill picoport --global --agent codex --yes
```

**Claude Code**

```sh
npx -y skills add picoport/picoport --skill picoport --global --agent claude-code --yes
```

**Other agents** can use a supported [agent identifier](https://github.com/vercel-labs/skills/blob/main/docs/agents.md) in place of `codex`. In an interactive terminal, a person can choose agents with `npx skills add picoport/picoport -s picoport -g`. To print the skill without installing it, use `npx skills use picoport/picoport@picoport`.

## Reference for follow-up requests

### Install the CLI

With [stable Rust and Cargo](https://rustup.rs/) available, choose one method. The [Bash installer](https://github.com/picoport/picoport/blob/main/site/install.sh) runs the Cargo command and handles toolchain lookup.

```sh
curl -fsSL https://picoport.github.io/install.sh | bash
```

```sh
cargo install --locked --git https://github.com/picoport/picoport.git --bin picoport
```

Check `picoport --version`. If needed, put Cargo's bin directory (usually `$HOME/.cargo/bin`) on PATH.

### Choose the relay

- **Join a team.** The standard client ships without a default relay. Set `PICOPORT_SERVER` to the operator's trusted HTTPS control origin, for example `https://picoport.example.com`. Run `picoport login` privately, then `picoport whoami`. A developer needs a personal Picoport token. Cloudflare credentials stay with the operator.
- **Try it locally without a Cloudflare account.** In a [source checkout](https://github.com/picoport/picoport#try-it-locally) with Node.js 22.19+ and npm, run `npm --prefix worker ci` and `npm --prefix worker run dev`. Use a separate terminal with `PICOPORT_SERVER=http://127.0.0.1:8787`, clear `PICOPORT_TOKEN` and `XPO_TOKEN` overrides there and sign in privately with the temporary dev token. With an app on port 8080, `picoport http 8080 --name demo` serves it at `http://picoport-demo.localhost:8787` on this computer.
- **Host a team relay.** Follow the [deployment guide](https://github.com/picoport/picoport#deploy-your-own-relay) only for an authorized deployment. It covers the Worker, SQLite-backed Durable Objects, the control domain, user token digests and fixed or dynamic visitor hostnames. Verify the account and zone before changes. A fixed relay needs a preconfigured name. Dynamic mode can attach temporary hostnames on demand.

Keep tokens and visitor passwords out of agent conversations, commands and source control. Share visitor credentials through a separate private channel. For unattended use, inject `PICOPORT_TOKEN` through a secret manager and skip login. Login persists tokens locally in plaintext, scoped to the control origin. Environment tokens override saved credentials. Never carry an override to another relay.

### Choose a use case

Only expose a service the user wants to share. Check the app on `127.0.0.1` from the client machine first. A remote agent's loopback is separate from the user's laptop. A tunnel forwards the entire service, including routes outside the link you share.

| Request | Command | What to expect |
| --- | --- | --- |
| Share a short design review | `picoport http 5173 --ttl 30m --password` | Temporary URL on a dynamic relay. For a fixed relay, add a configured name with `--name`. |
| Receive webhooks on a stable URL | `picoport http 3000 --name hooks --inspect` | Append the webhook path to the printed URL. Check signatures in the app. Request summaries go to stderr. |
| Share a local TLS server | `picoport https 8443 --name studio --password` | The origin certificate must be trusted and valid for 127.0.0.1. |
| Move a named tunnel | `picoport list`, then `picoport stop hooks` | Restart the same name on the other machine with the same account. |

Public links use HTTPS for either origin protocol. Without `--password` anyone with the URL can reach the app. For visitor protection, use the flag each time and a private prompt or securely injected `PICOPORT_PASSWORD`. The visitor username is `picoport`. Basic auth consumes the Authorization header, so use app-level auth for Bearer APIs. Names allow 1–40 lowercase ASCII letters, digits and interior hyphens. TTLs range from 1 second to 7 days.

Keep the client running. Take the real URL from stdout and test a harmless route. Ctrl+C closes the tunnel and leaves the app running. A reserved name returns 404 offline. A dynamic relay detaches temporary names. Abrupt disconnects typically take about 15 seconds to detect.

For failures, check the control origin and credentials (401), ownership or active sessions (403/409), local origin (502), hostname provisioning (503 on startup), or saturation (503 Tunnel busy). Use `picoport stats NAME` to check active and rejected requests. On a current relay, `--connections 2` adds a second channel under the same URL. Keep the existing authentication, name, and TTL. Allow time for DNS and TLS. The relay supports streaming and WebSockets with 32 simultaneous exchanges per connection (1–8 connections per tunnel), 8 MiB per HTTP request and 1 MiB per WebSocket message. Raw TCP is unsupported. See the [full README](https://github.com/picoport/picoport#commands).
