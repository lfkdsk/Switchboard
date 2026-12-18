<p align="center">
  <img src="docs/logo.svg" alt="Switchboard" width="108" height="108">
</p>

<h1 align="center">Switchboard</h1>

<p align="center">
  <strong>Reach your machines from a browser, the CLI, or an AI assistant. No SSH config, no inbound ports, no VPN.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@switch-board/cli"><img src="https://img.shields.io/npm/v/@switch-board/cli?color=2f81f7&label=%40switch-board%2Fcli" alt="npm"></a>
  &nbsp;<a href="https://www.npmjs.com/package/@switch-board/cli"><img src="https://img.shields.io/node/v/@switch-board/cli?color=2ea043" alt="node"></a>
  &nbsp;<img src="https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020" alt="runs on Cloudflare Workers">
</p>

<p align="center">
  <a href="https://lfkdsk.github.io/Switchboard/"><strong>Project page &amp; downloads</strong></a>
  &nbsp;·&nbsp;
  <a href="https://shell.lfkdsk.org">Dashboard</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/lfkdsk/Switchboard/releases">Releases</a>
</p>

<p align="center">
  <img src="docs/terminal.png" alt="A Switchboard browser terminal: tabbed multi-shell with a live header showing RTT, CPU, memory, and IP" width="880">
  <br><sub><em>A real shell in the browser — tabbed multi-shell, live RTT / CPU / memory, drag-and-drop file transfer.</em></sub>
</p>

Run one command on a machine and it shows up in your browser dashboard. Click it
and you get a real interactive terminal — tabs, file transfer, live host
stats — even when that machine sits behind NAT or a corporate firewall. Both the
machine **and** the browser dial *out* to a Cloudflare relay, so there's nothing
to port-forward and nothing to expose.

| I want to… | Start here |
| --- | --- |
| Open a browser terminal or transfer files | [Quick start](#try-it-in-30-seconds) |
| Give a teammate access to one host | [Share by GitHub account](#share-a-machine-with-another-account) |
| Connect Claude, ChatGPT, Pioneer or Muse | [AI connectors](#ai-connectors) |
| Run a command, copy files or attach to a shell from another machine | [Peer CLI](#machines-can-reach-each-other) · [TCP forwarding](#tcp-port-forwarding) |
| Review calls, shell output or background jobs | [Activity and history](#activity-and-history) |
| Build an integration or run my own relay | [HTTP API](docs/app-api.md) · [Self-hosting](#self-host-your-own-relay) |

---

## Try it in 30 seconds

No install, no deploy — this uses the hosted relay at **`shell.lfkdsk.org`**:

```bash
npx @switch-board/cli login
```

It opens your browser, signs you in with GitHub, and exposes this machine's shell
under your account in one step. The dashboard URL it prints lists your machine —
click **Open shell** and you're in.

Just want to hand someone temporary access instead?

```bash
npx @switch-board/cli up        # prints a one-off token + URL
```

Anyone you give that URL to gets a shell on the machine — handy for pairing or
quick remote help. No sign-in required; the token *is* the key (see
[Security](#security)).

<p align="center">
  <img src="docs/dashboard.png" alt="The Switchboard dashboard listing your machines with live online/offline status, latency, CPU, and memory" width="820">
  <br><sub><em>Every machine you've signed in shows up here with live status — online, latency, CPU, memory.</em></sub>
</p>

---

<a id="remote-mcp-connectors"></a>

## AI connectors

Run `npx @switch-board/cli login` on the target machine and keep the daemon
running with peer access enabled. The hosted relay is ready to use.
For a self-hosted relay, substitute your own origin in the URLs below.

| Client | Connection | Setup |
| --- | --- | --- |
| Claude web, Desktop or Cowork | Remote MCP via OAuth with automatic registration | [Claude setup](docs/mcp.md#claude) |
| Claude Code | Remote MCP over HTTP | [CLI command](docs/mcp.md#claude-code) |
| ChatGPT | Remote MCP via OAuth | [Custom server](docs/mcp.md#chatgpt) · [Plugin packages](integrations/chatgpt-plugin/README.md) |
| Doubao Pioneer | Remote MCP with a scoped Bearer token | [Custom headers](docs/mcp.md#pioneer) |
| Meta Muse (experimental) | Read-only HTTP API with a scoped Bearer token | [Custom Connector](docs/muse.md) · [OpenAPI](docs/muse.openapi.yaml) |

**First connection.** Add `https://shell.lfkdsk.org/mcp` in your MCP client.
For OAuth, sign in and check the callback host. For manual setup, use
**Authorized applications → Create token for a connector** in the dashboard.
Keep the token in the client's credential store. A URL from `switchboard up`
grants a full shell and must never be used as a connector credential.

Select one machine and keep only `nodes:read` for the first test. Ask the
assistant to **list my Switchboard machines and show which are online**.
Compare the result with the dashboard. To add file access later, authorize
again with `fs:read` and revoke the old grant. [Troubleshooting](docs/mcp.md#troubleshooting)

**Before granting more access.** File tools can reach all configured roots.
The default root is the daemon user's home. Set
`SWITCHBOARD_FS_ROOTS` on the host to narrow access. Grant `fs:write` only
for file changes. The separate `exec` permission runs commands as the daemon
user and can reach files outside those roots. [Permissions and limits](docs/app-api.md#api)

## Activity and history

| Question | Where to look |
| --- | --- |
| Has a device checked in recently? | The dashboard's online indicator comes from automatic heartbeats. A machine can stay online while nobody is using it. |
| What did a connector do? | Expand **Recent application operations** in the dashboard. Open a row for its summary and duration. [How to interpret results](docs/app-api.md#dashboard-and-audit) |
| What happened in a terminal? | Run `switchboard history <node>` to list [recorded sessions](#terminal-history) on the target. |
| How did a detached command finish? | Run `switchboard jobs <node>` and inspect the [background job](#background-jobs) on that machine. |

Use **Authorized applications → Revoke** to block future calls. A command
that already passed authorization may keep running.

## What you get

- **🖥️ A real terminal in the browser** — full xterm.js: 256-color, resize,
  scrollback, copy/paste, and Nerd Font icons, so a Powerline/Starship prompt
  looks the same as it does locally. Not a log viewer — your actual shell.
- **📊 All your machines, one dashboard** — sign in with GitHub and every machine
  you've bound is listed with live status: online/offline, round-trip latency,
  CPU, memory, and last-seen.
- **🤝 Share by one-time code** — generate a ten-minute, single-use invitation
  for one machine. The recipient redeems it while signed in, so access binds to
  their GitHub identity; set an expiry or revoke it later.
- **👀 See what each host is doing** — without opening a shell. Every machine
  shows the foreground process of each open shell, how long it's been quiet, and
  the busiest processes on the box. Opt in with `SWITCHBOARD_ACTIVITY=claude` and
  running **Claude Code** sessions show up too: what each one is working on,
  which tool it's running, and whether it's mid-task or waiting on you — the
  thing cpu% can't tell you, since an agent blocked on an API call looks idle.
- **🔗 Machines that can reach each other** — not just browser→machine. From any
  host you've signed in: `switchboard nodes` lists the others, `switchboard exec
  <node> <cmd>` runs something on one, `switchboard shell <node>` opens a shell
  on one. The agent already running on your laptop can drive the build box.
- **🗂️ Multiple shells, tmux-style** — open as many tabs as you want on a single
  machine. Shells survive tab reloads and flaky links; in account mode they keep
  running even after you close the browser. The machine, not the browser, keeps
  the list of open shells, so any browser on any device reattaches right where
  you left off.
- **📁 Drag-and-drop file transfer** — drop a file onto the page to upload it
  into the active shell's working directory, or pull any file off the host with a
  click.
- **🔌 Works behind NAT** — the daemon dials out over WebSocket. No inbound
  ports, no firewall rules, no VPN, no tunnel to babysit.
- **💤 Free at idle** — built on Cloudflare's hibernatable WebSockets, so idle
  terminals cost nothing and the whole thing runs on the free Workers plan.
- **🛠️ Self-hostable** — the relay is a few hundred lines of Worker code. Deploy
  your own and own the entire stack end to end.

---

## Two ways to connect

|                          | **Account** — `switchboard login`     | **Token** — `switchboard up`           |
| ------------------------ | ------------------------------------- | -------------------------------------- |
| Sign-in                  | GitHub, once per machine              | none                                   |
| Who can open the shell   | you + GitHub users you share with     | anyone holding the token               |
| Appears in the dashboard | ✅ with live stats                     | —                                      |
| Shell lifetime           | reattachable (24h detached grace)     | reattachable (24h detached grace)      |
| Best for                 | persistent, identity-based access     | pairing · one-offs                     |

Both modes give you the multi-tab terminal and file transfer. In account mode,
each account has its own terminal namespace: a visitor cannot list, read, type
into, resize, or close another account's terminals. The machine owner retains a
supervisory view of visitor terminals and can close them; visitors see that fact
disclosed persistently in the terminal UI.

### Share a machine with another account

Open **Share access** on one of your dashboard machines, choose how long access
should last, and generate a code. Send it to the recipient within ten minutes;
they sign in, paste it under **Redeem a share code**, and the code becomes
unusable immediately. The machine then appears in their dashboard. A share is
full same-OS-user access — terminal input in their own sessions, file transfer,
and commands — but it does not transfer ownership or let the recipient re-share
or delete the machine. The owner can observe visitor sessions and their history
and can close them. **Revoke** closes that account's active connections,
terminates its Switchboard-owned PTYs, and rejects future connections. This is a
session-visibility boundary, not an OS sandbox: visitors still run as the host
user and may access the same files and processes.

Shared machines also appear in the recipient's `switchboard nodes`. Their CLI
can use `exec` and `shell` only while the target daemon has peer access enabled;
`SWITCHBOARD_PEER=0` continues to block machine-to-machine access without
blocking a shared browser terminal.

### Keep it running — macOS menu-bar app

Rather than leaving the CLI in a terminal window, you can run Switchboard as a
**menu-bar app** that lives in the top-right (no Dock icon), shows live status,
and can launch at login. It supervises the same daemon under the hood. Grab a prebuilt `.dmg` from the
[Releases](https://github.com/lfkdsk/Switchboard/releases) page (arm64 or Intel),
or build it yourself from [`macos/`](macos/README.md):

```bash
cd macos && scripts/make-app.sh && open build/Switchboard.app
```

### Keep it running — Windows tray app

The same thing for Windows: a **notification-area app** with live status, a
Settings window, and a "start when I sign in" entry, supervising the same daemon
with its own bundled Node. Grab `Switchboard-<version>-x64-setup.exe` (per-user,
no admin) or the portable `.zip` from the
[Releases](https://github.com/lfkdsk/Switchboard/releases) page, or build it from
[`windows/`](windows/README.md):

```powershell
cd windows; scripts\make-app.ps1; build\Switchboard\Switchboard.exe
```

### Keep it running — Linux background service

On Linux the daemon runs as a **systemd user service**, so it starts at boot and
keeps running after you log out — no terminal window, no tray icon needed:

```bash
npm install -g @switch-board/cli
switchboard login                  # bind this machine; Ctrl-C once it connects
switchboard service install
```

That writes `~/.config/systemd/user/switchboard.service`, enables it, and turns on
[lingering](https://www.freedesktop.org/software/systemd/man/loginctl.html#enable-linger%20USER%E2%80%A6)
so it survives logout. From there it's an ordinary unit:

```bash
systemctl --user status switchboard.service
journalctl --user -u switchboard.service -f
switchboard service uninstall
```

It installs at **user** scope, not `/etc/systemd/system` — the daemon reads your
`~/.switchboard/config.json` and spawns *your* login shell, so it runs as you and
needs no root. Sign in first: without a stored credential the service would mint
a fresh random token on every restart and nobody would ever see the URL. To pin a
token you already hold, use `switchboard service install --token <token>`.

> **Build prerequisite:** node-pty ships prebuilt binaries for macOS and Windows
> but **not Linux**, so installing compiles it from source. If `npm install`
> fails, you're missing a toolchain:
> `apt install -y python3 make g++` (or `dnf groupinstall "Development Tools"`).
> On a read-only distro where you can't install one — SteamOS, Silverblue — see
> [Running on a Steam Deck](docs/steam-deck.md), which also covers suspend,
> waking the machine over Wi-Fi, and the `bash -lc` PATH trap.

> **No systemd?** On Alpine/Devuan (OpenRC) or WSL without systemd, `service
> install` will tell you so — run `switchboard up` under your own supervisor
> instead. It handles `SIGTERM` cleanly and exits 0 when the relay hands its
> circuit to a newer daemon, so `Restart=on-failure` semantics work anywhere.

### One daemon at a time

Circuits are last-writer-wins: whoever dials in last gets the line, and the
daemon that was serving this machine is dropped — taking the shells open in it
along. That's the right answer for a restart and the wrong one for a forgotten
terminal. `switchboard up` therefore refuses to start when something is already
up — the menu-bar app, the tray app, the systemd service, another window — and
names the explicit override:

```
! Switchboard is already running on this machine (the menu-bar app, pid 4821).

Refusing to start another daemon. Leave the running one alone, or explicitly override with:

  switchboard up --force
```

The default is **no**, including in scripts with no terminal: `up` exits nonzero
and starts nothing. `--force` (or `SWITCHBOARD_FORCE=1`) is required to replace
or join a running daemon. App and systemd supervisor restarts retain their
intentional takeover behaviour. `switchboard login` still asks before sending
you to the browser, and `service install` asks before `enable --now` starts the
unit.

Each daemon records itself in `~/.switchboard/daemons.json` (mode `0600`) and
takes itself off again on the way out. It's a record, not a lock: entries are
checked against the live process, so one left behind by a `kill -9` never blocks
a start. Two daemons on *different* circuits — a signed-in one and an `up
--token` share — remain possible with `--force`; they run side by side rather
than replacing one another.

<p align="center">
  <img src="docs/landing.png" alt="The Switchboard landing page: sign in with GitHub, or paste a one-off token" width="720">
</p>

---

## Machines can reach each other

Sign in on two machines and each one can see and drive the other — no browser in
the middle:

```bash
switchboard nodes                         # owned + shared machines, OS/arch, live status
switchboard exec build-box npm test       # run something over there
switchboard cp ./app.tgz build-box:/tmp/app.tgz  # copy one file in either direction
switchboard shell build-box               # a shell over there, in this terminal
switchboard history build-box             # list recorded shell sessions
```

`<node>` is a hostname, or any unambiguous prefix of one (or of the machine id).
An ambiguous prefix is an error, never a guess.

The relay authorizes either ownership or an explicit, live machine grant using
the credential the caller already holds, so there are no extra keys to
distribute. Both ends still dial out, which means it
works to a machine you *couldn't* ssh to: behind NAT, on hotel wifi, on a
corporate network with no inbound anything.

### TCP port forwarding

Expose a service that listens only on a remote machine's loopback interface:

```bash
switchboard forward n251 3425:3425
switchboard forward n251 127.0.0.1:13425:localhost:3425 8080:8080
switchboard forward n251 '[::1]:13425:[::1]:3425'
```

Each spec is `[bindHost:]localPort:[targetHost:]targetPort`. Both hosts default
to `127.0.0.1`; bracket IPv6 addresses. Local ports must be 1–65535. A public
bind must be explicit (for example `0.0.0.0:3425:3425`) and prints a warning:
anyone who can reach that listener can use the forwarded service. The target
host must be exactly `127.0.0.1`, `::1`, or `localhost` (`localhost` is pinned to
`127.0.0.1`, without DNS lookup).

The command prints `forwarding 127.0.0.1:3425 → n251 127.0.0.1:3425` and stays
in the foreground. Ctrl-C closes all listeners and connections. It uses the
same account/grant authorization as `exec`; `--no-peer` on the target refuses
forwarding. The target needs CLI **1.5.0 or newer** (`tcp-v1`); it opens sockets
directly with Node, with no `nc` dependency or relay deployment required.

Each connection has a separate request ID. Binary bytes are base64-encoded in
`tcp-data` control messages, with at most one 64 KiB block awaiting a write ACK
in each direction. This bounds buffering across the relay and supports HTTP,
SSE, concurrent connections, and TCP half-close. Up to 128 connections are
accepted per forward command / target daemon; failed target connections close
locally with a reason on stderr. Connections are not resumed after a relay
or daemon disconnect.

### For the agent on the other end

`exec` exists because an agent is already living on these machines. Claude Code
knows how to use a shell, so another host becomes one more thing it can use:

```bash
switchboard exec gpu-box 'nvidia-smi --query-gpu=memory.used --format=csv'
switchboard nodes --json               # machine-readable, for the agent to read
```

stdout and stderr come back unmixed, the exit code is the remote one, piped stdin
is forwarded, and Ctrl-C reaches the remote *process group* — so it composes with
everything else a shell does, including `&&`, pipes and `$?`. Arguments are joined
the way `ssh` joins them and parsed by the far shell, so quote anything your local
shell shouldn't touch. Use `--login` when a daemon launched by systemd/launchd
needs the PATH from your shell profile, or `--shell` when zsh's unmatched-glob
behaviour is wrong for one command:

```bash
switchboard exec build-box 'cd ~/app && git pull && npm test'   # one remote shell
switchboard exec build-box --cwd ~/app --timeout 600 npm test   # same, spelled out
switchboard exec build-box --login which xcodebuild
switchboard exec build-box --shell /bin/bash 'rm -f dir/*.png && echo done'
```

### Background jobs

For work that must survive the calling machine disconnecting, detach it. The job
record and combined stdout/stderr live on the target machine, under its
per-daemon `~/.switchboard/jobs/` subdirectory, rather than on the caller:

```bash
JOB=$(switchboard exec build-box --detach 'xcodebuild ...')
switchboard jobs build-box
switchboard logs build-box "$JOB" --follow
switchboard wait build-box "$JOB"       # exits with xcodebuild's exit code
```

Each job keeps at most 64 MiB of output and records how many later bytes were
omitted. Finished and unknown jobs are kept for 24 hours, with at most 100 job
records per target daemon. If the daemon restarts, a job that had been running is
reported as `unknown`; completed records remain queryable.

On account-bound machines, detached jobs are owned by the relay-authenticated
account that created them; browser-supplied account fields are ignored. Visitors
can list, read, inspect, and terminate only their own account's jobs. The machine
owner can supervise and terminate every job. Older unowned records are migrated
to the machine owner and are never exposed to a visitor.

### Copy files

`cp` currently transfers one regular file. Downloads reuse the dashboard's
streaming download protocol; uploads stream the local file to a target-side
stdin sink (`cat` on POSIX) through exec. Both directions verify SHA-256 before replacing the
destination, and failed staged files are removed. Paths with spaces or shell
metacharacters are safe. Directories are rejected explicitly rather than copied
partially. Relative remote paths are resolved from the target user's home:

```bash
switchboard cp build-box:~/artifacts/app.zip ./app.zip
switchboard cp ./config.json build-box:'~/app/config.json'
```

### Attach to a shell

`shell` is the browser terminal in your terminal, on the same sessions: **Ctrl-]**
detaches and leaves the shell running (it's still a tab in the dashboard), and
`switchboard shell <node> --attach` picks the newest one back up.

### Terminal history

Shell output is recorded on the target by default, including output produced while
the relay is disconnected. List transcripts, then read one by its session id:

```bash
switchboard history build-box
switchboard history build-box <sid> --tail 200l --text
switchboard history build-box <sid> --from 1048576 --follow
```

The default output is the original PTY byte stream, ANSI sequences included;
`--text` removes terminal escapes. `--tail 64KiB` selects bytes and `--tail 200l`
selects lines. `--json` returns a JSON session list, or base64 NDJSON chunks when
reading a transcript. Each session keeps at most 1 GiB, all scopes together keep
at most 5 GiB, and segments older than 30 days are pruned oldest-first. Session
segments use gzip compression by default for Node.js 18 compatibility. Set
`SWITCHBOARD_LOG_COMPRESSION=zstd` to opt in to zstd when the Node.js runtime
supports it; reading existing `.zst` segments also requires runtime zstd
support and otherwise returns a clear session-read error. Set
`SWITCHBOARD_RECORD=0` on the target to turn recording off.

Detached shells are kept for 24 hours after the last browser or CLI peer leaves.
Set `SWITCHBOARD_SESSION_GRACE` on the target to change that duration (a bare
number is seconds; `0` keeps shells until they exit or are explicitly closed).

The repo ships a [Claude Code skill](.claude/skills/switchboard/SKILL.md) for
exactly this: which command to reach for, what the exit codes mean, when `exec`
beats `shell`, and what the error messages are telling you. It's picked up
automatically in a session opened here, and works anywhere else if you copy or
symlink it into `~/.claude/skills/`:

```bash
ln -s "$PWD/.claude/skills/switchboard" ~/.claude/skills/switchboard
```

### Turning it off

Peer access is **on by default** in account mode. The relay still requires
ownership or an explicit live grant before it lets a peer connect. A host that
should only ever be driven through a browser opts out:

```bash
SWITCHBOARD_PEER=0 switchboard up      # or: switchboard up --no-peer
```

The target machine declares that on every connect and the **relay** enforces it,
so it isn't a client-side courtesy — a peer that skips the check gets a 403. Its
row on the dashboard and in `switchboard nodes` says `peers off`.

---

## How it works

```
       your machine(s)                  Cloudflare  (the operator)             your browser
  ┌────────────────────────┐            ┌──────────────────────────┐
  │  @switch-board/cli      │   wss      │  Worker + Durable Object │   wss    ┌────────────────┐
  │  daemon  =  your shell  │ ─────────▶ │  "Circuit"  (one/token   │ ◀─────── │  xterm.js UI   │
  │                         │  dials out │   or one/machine)        │ dials in │  + dashboard   │
  └────────────────────────┘            │  + D1 account registry   │          └────────────────┘
        no inbound ports                └──────────────────────────┘       tabs · files · stats
```

- Both ends **dial out** over WebSocket — keystrokes flow one way, terminal
  output the other.
- `idFromName(token-or-machine)` funnels every daemon and browser on the same
  circuit into a single Durable Object. Token circuits remain a shared stream.
  Account circuits stamp browser frames with the relay-authenticated principal
  and enforce daemon-selected owner/account/client delivery audiences.
- The relay parses the small `account-sessions-v1` routing envelope, but does not
  interpret terminal bytes. It strips routing metadata before browser delivery;
  see [the protocol note](docs/account-sessions-v1.md).
- A small **D1** database holds the account bookkeeping — which machines belong to
  whom, hashed agent tokens, and the heartbeat that powers the live dashboard.
  Terminal traffic never touches it.

The repo ships **both ends** — relay and daemon — so protocol-level features
(end-to-end encryption, port forwarding, …) can be built across the wire at once.
The daemon is wire-compatible with [`@elsetech/webterm`](https://www.npmjs.com/package/@elsetech/webterm),
which it's a clean reimplementation of.

---

## Self-host your own relay

Want to own the stack? Deploy the relay to your own Cloudflare account:

The Worker toolchain requires Node.js 22 or newer.

```bash
git clone https://github.com/lfkdsk/Switchboard.git && cd Switchboard
npm install
npx wrangler login                                   # one-time, opens a browser

# create the D1 registry and load the schema
npx wrangler d1 create switchboard_db                # paste the printed id into wrangler.jsonc
npx wrangler d1 execute switchboard_db --remote --file schema.sql

npx wrangler secret put SESSION_SECRET               # any long random string
npm run deploy
```

Already deployed and pulling a newer version? `schema.sql` only creates tables it
doesn't have, so columns added since your database was created live in
`migrations/`. Apply the ones you're missing, oldest first; each file documents
whether it is safe to re-run:

```bash
npx wrangler d1 execute switchboard_db --remote --file migrations/0002_add_peer.sql
npx wrangler d1 execute switchboard_db --remote --file migrations/0004_add_grants.sql
npx wrangler d1 execute switchboard_db --remote --file migrations/0005_add_share_codes.sql
npx wrangler d1 execute switchboard_db --remote --file migrations/0006_add_platform_arch.sql
npx wrangler d1 execute switchboard_db --remote --file migrations/0007_add_app_tokens.sql
npx wrangler d1 execute switchboard_db --remote --file migrations/0008_mcp_oauth.sql
```

Those files are the historical/manual upgrade path for databases created before
the current schema. Production CI uses Wrangler's migration ledger in
`deploy-migrations/` instead. Its `0001_baseline.sql` is intentionally a no-op
because the live database already has the schema above. Create every future
production migration with:

```bash
npx wrangler d1 migrations create switchboard_db migration_name
```

Pull requests run the Worker tests. A push to `main` applies any new tracked D1
migrations, deploys the Worker and static assets, then checks `/healthz`.

Wrangler prints your URL (e.g. `https://switchboard.<subdomain>.workers.dev`).
Point the daemon at it:

```bash
npx @switch-board/cli --server https://switchboard.<subdomain>.workers.dev
```

To serve it on your own domain, add a route in `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "switchboard.example.com", "custom_domain": true }]
```

> **Heads up on GitHub login:** the dashboard's GitHub sign-in is wired to the
> author's shared auth broker (`auth.lfkdsk.org`) and OAuth app. A fresh deploy
> works great in **token mode** out of the box; to get the account dashboard on
> your own domain, point `src/auth.js` at your own GitHub OAuth app and callback.

### Local development

```bash
npm run dev                 # wrangler dev → http://localhost:8787
npx @switch-board/cli --server http://localhost:8787
```

The daemon rewrites `http→ws` automatically. Durable Objects, hibernatable
WebSockets, and a local D1 all run under `wrangler dev` (apply the schema once
with `--local` instead of `--remote`).

---

## CLI reference

```
switchboard up [options]     Expose this machine's shell using saved credentials,
                             or an anonymous one-off token if you're not signed in.
switchboard login            Sign in via the browser, then expose this machine's
                             shell under your account — one step.
switchboard logout           Remove the stored account credential.
switchboard service install  Linux: run in the background via systemd, starting
                             at boot. Also: uninstall, status.

switchboard nodes            List every owned or shared machine you can reach.
                             (Alias: ls.)
switchboard forward <node> <spec…>       # TCP forwarding; default bind/target 127.0.0.1
switchboard exec <node> <cmd…>
                             Run a command on a reachable peer machine; its
                             stdout, stderr and exit code come back here.
switchboard cp <source> <destination>
                             Copy one file to or from a reachable peer.
switchboard jobs <node>      List detached jobs retained on the target.
switchboard logs <node> <job> [--follow]
                             Read or follow a detached job's output.
switchboard history <node> [sid]
                             List saved shell sessions, or read one transcript.
switchboard wait <node> <job>
                             Wait for completion and return the job's exit code.
switchboard shell <node>     Open an interactive shell on a reachable peer
                             machine. Ctrl-] detaches.
```

Bare `switchboard`, and daemon flags such as `switchboard --token ...` without a
subcommand, print a short command guide and exit nonzero without connecting or
writing state. Use `switchboard up --token ...`. `--help`/`-h` and
`--version` keep their normal zero-exit behaviour.

| Option | Description |
| --- | --- |
| `-t, --token <token>` | Force anonymous mode with this token (min 24 chars). |
| `-s, --server <url>`  | Relay origin. Default: `https://shell.lfkdsk.org`. |
| `--shell <path>`      | Shell to spawn. Default: `$SHELL`, else `bash`/`powershell`. |
| `--no-peer`           | Refuse `exec`/`shell` from peer machines. |
| `--force`             | Let `up` start even if a daemon is already running here. |
| `-v, --version`       | Print version and exit. |
| `-h, --help`          | Show help and exit. |
| `nodes --json`        | Machine-readable node list. |
| `jobs --json`         | Machine-readable retained job list. |
| `exec --cwd <dir>`    | Working directory on the far machine. Default: its home. |
| `exec --timeout <s>`  | Kill the remote command after this many seconds. |
| `exec --login` | Run this command through the target's login shell (`-lc`). |
| `exec --shell <path>` | Override the target shell for this command. |
| `exec --detach` | Start a target-side durable job and print its id. |
| `logs --follow` | Keep reading output until the job reaches a terminal state. |
| `history --from <off>` | Start reading a transcript at a global byte offset. |
| `history --tail <N>` / `<N>l` | Read the last N bytes (`64KiB` accepted), or N lines with an `l` suffix. |
| `history --text` | Strip ANSI terminal escape sequences; raw PTY bytes are the default. |
| `history --follow` | Poll for appended output while the recorded session is live. |
| `history --json` | JSON session list, or base64 NDJSON chunks when a session id is given. |
| `shell [sid]`, `shell --attach` | Reattach to that session, or to the newest one. |

Environment variables (overridden by the flags above): `SWITCHBOARD_TOKEN`,
`SWITCHBOARD_SERVER`, `SWITCHBOARD_SHELL`, `SWITCHBOARD_FORCE`, `SWITCHBOARD_RECORD`,
`SWITCHBOARD_SESSION_GRACE`.
The `WEBTERM_*`
equivalents are also accepted for drop-in compatibility. Account credentials live
in `~/.switchboard/config.json` (mode `0600`), and whoever is currently serving
this machine in `~/.switchboard/daemons.json` (see
[One daemon at a time](#one-daemon-at-a-time)). Session transcripts live in
`~/.switchboard/sessions/<scope>/<sid>/`; directories are `0700` and log/index
files are `0600`.

`SWITCHBOARD_PEER=0` makes this machine refuse `exec`/`shell` from peer
machines (see [above](#turning-it-off)). It's on by default in account mode, and
`service install` pins your choice into the unit so a host you closed off doesn't
come back open at boot.

`SWITCHBOARD_ACTIVITY=claude` additionally reports running Claude Code sessions
to your dashboard. It's off by default because a session's title summarises what
you asked for — more revealing than a process name. Even when enabled the daemon
sends only the title, the current tool name, and timestamps; never your prompts
and never message contents. Shell process names and cwds are always reported,
and never include command-line arguments (those routinely carry secrets).

---

## Security

- **The token is the only credential in token mode.** Anyone with it gets a shell
  on the host — treat it like a password. It's a fresh 256-bit random value per
  run, so guessing is infeasible.
- **Account mode is gated by GitHub identity.** A bound machine can be opened by
  its signed-in owner or a GitHub account holding a live machine grant. Grants
  use numeric GitHub ids, may expire, cannot be delegated onward, and are
  checked on every connection. One-time share codes expire after ten minutes,
  are stored **hashed** (SHA-256), and bind to the redeeming account. Sessions
  are HMAC-signed cookies, and agent tokens are also stored hashed in D1. A
  grant deadline is carried into the daemon and detached PTY holder, so its
  visitor shells terminate at expiry even after that browser disconnects or
  the daemon restarts. Each daemon reconnect also receives a complete active-
  grant snapshot from D1, so a revoke that happened while the daemon was down
  still terminates the recovered visitor PTY before it can be used again.
- **Account-scoped terminals are not OS isolation.** A visitor sees only sessions
  created by that account, while the machine owner can observe and close all
  visitor sessions. Every terminal and command still runs as the daemon's OS
  user, so a malicious visitor may read the same files or processes by other
  means. Revocation terminates that visitor's Switchboard PTYs but cannot undo
  files, copied credentials, or detached processes they created.
- **The agent token is a full account credential**, and since peer mode it's a
  *client* one too: whoever holds `~/.switchboard/config.json` can `exec` on the
  account's owned or shared machines that allow peers. It was always
  account-scoped — that file could already register or take over any owned
  machine's circuit — but the blast radius is bigger now, so it stays mode
  `0600`, and a host you don't want driven remotely should run with
  `SWITCHBOARD_PEER=0`. `switchboard logout` removes the credential; ownership
  and grants are checked on every connection, and revoking a grant invalidates
  that account's existing connections too.
- **The relay sees plaintext.** TLS terminates at the Worker, so the operator
  (you, when self-hosting) can see the stream. Switchboard is **not** end-to-end
  encrypted — self-hosting removes the third party, not the relay's visibility.
  Terminal payloads remain opaque to the routing logic, but any future E2E layer
  must preserve the relay-owned account-routing envelope.
- **Gate the relay itself** with Cloudflare Access if you want auth in front of
  the whole Worker.
- The frontend loads `xterm.js` from jsDelivr; vendor the `@xterm` files into
  `public/` to drop that external dependency.

---

## Project layout

| Path | What it is |
| --- | --- |
| `src/index.js` | Worker entry + router (WebSocket, auth, CLI-login, dashboard API) |
| `src/circuit.js` | The `Circuit` Durable Object — the per-token/per-machine relay |
| `src/account-session-protocol.js` | Trusted account-session envelopes and audience routing |
| `src/auth.js` | GitHub OAuth sessions (HMAC-signed cookies) |
| `src/oauth.js` | OAuth 2.1 metadata, DCR, PKCE consent, token rotation and revoke |
| `src/mcp.js` | Stateless Streamable HTTP MCP endpoint and scoped remote-machine tools |
| `src/registry.js` | D1 bookkeeping: machines, sharing grants, agent tokens, CLI-login handshake |
| `public/index.html` | The browser app — terminal, tabs, dashboard, file transfer |
| `public/cli-login.html` | The `switchboard login` authorization page |
| `public/fonts/` | Vendored Nerd Font symbol subsets (see [public/fonts/README.md](public/fonts/README.md)) |
| `schema.sql` | D1 schema |
| `migrations/` | Incremental D1 changes, for databases that predate a column |
| `deploy-migrations/` | Wrangler-tracked production D1 migrations applied by CI |
| `docs/mcp.md` | Remote MCP setup, permissions and troubleshooting |
| `docs/app-api.md` | HTTP API, credentials and audit records |
| `docs/muse.md`, `docs/muse.openapi.yaml` | Experimental read-only Muse connector |
| `integrations/chatgpt-plugin/` | ChatGPT plugin manifests, skill and packaging |
| `wrangler.jsonc` | Cloudflare config (DO binding, D1, routes, static assets) |
| `cli/` | `@switch-board/cli` — the host daemon |
| `cli/activity.js` | Host activity: shell processes, top-by-cpu, Claude Code sessions |
| `cli/peer.js` | The other machines: `nodes`, `exec`, `cp`, jobs, and `shell` (client side) |
| `macos/` | Native menu-bar app that supervises the daemon (see [macos/README.md](macos/README.md)) |
| `windows/` | Windows tray app that supervises the daemon (see [windows/README.md](windows/README.md)) |
| `site/` | The GitHub Pages project page — intro + downloads (see [site/README.md](site/README.md)) |
| `.claude/skills/switchboard/` | Claude Code skill: driving the CLI (`nodes`, `exec`, `shell`, `login`, `service`) |

---

MIT licensed.
