# Running Juggler headless on Linux

The `juggler` server is a terminal process with no window of its own. On Linux
it runs its agent engine in a Node.js child process, so a headless host — a
container, a CI runner, a cloud VM over SSH — needs no display: no X server, no
Wayland, no Xvfb.

It does still need the GTK4/WebKitGTK libraries on disk. The server binary
links them through cgo, so the dynamic loader resolves them at startup whichever
host the engine runs in.

The desktop app (`juggler-app`) always needs a real display. Headless setups
run only the server, and you connect to it from a browser (or the desktop app)
on another machine.

The quickest route skips the first two steps below: the
[headless bundle](#the-headless-bundle) needs neither the libraries nor a
Node.js install.

## 1. Install the runtime libraries

On Ubuntu 24.04+ / Debian:

```bash
sudo apt-get install -y libgtk-4-1 libwebkitgtk-6.0-4
```

Equivalents elsewhere (names vary slightly by release):

| Distro family | Packages |
|---|---|
| Fedora / RHEL (dnf) | `gtk4 webkitgtk6.0` |
| Arch (pacman) | `gtk4 webkitgtk-6.0` |
| openSUSE (zypper) | `libgtk-4-1 libwebkitgtk-6_0-4` |

Missing libraries surface at the dynamic loader as `error while loading shared
libraries: libwebkitgtk-6.0.so…` before the server prints anything — that error
always means "install the packages above".

## 2. Install Node.js

Node 22 or newer, on the server's `PATH`:

```bash
node --version
```

Distro packages are often behind: Ubuntu 24.04 ships Node 18. Install a current
release from [nodejs.org](https://nodejs.org), from your distro's Node
repository, or with a version manager.

## 3. Run it

```bash
juggler serve --lan
```

This is the machine's Juggler server, with no session of its own: its page,
at `http://<host>:3939/`, lists the sessions running here and opens new ones in
any folder. The default port is 3939, or the next free one (`--port`
overrides). With `--port-strict` a busy port stops the server from starting
instead, for a reverse proxy or firewall rule that names the port.

`--lan` turns on LAN access, so other devices on your network can connect.
Without it the server accepts connections from this machine only. LAN access is
off whenever the server starts, unless `--lan` or the saved
`connectivity.lanOnLaunch` in `~/.juggler/settings.json` turns it on, and
`juggler server lan on|off` switches it while it runs. Each device pairs once
before it can use the server, one of three ways:

- **It types the pairing password**, once you have set one with `juggler
  server password set` (`--generate` makes up four random words). The
  pairing page asks for it first, and the desktop app asks for it too. Wrong
  guesses are limited, and after 100 that paired nothing, password pairing
  pauses until `juggler server password resume`.
- **It asks to connect.** A browser's pairing page has **Ask to connect**, and
  the desktop app asks by itself. The device then shows a two-digit number,
  and the server's log names the request. Run `juggler server approve
  <number>` with the number the device shows (`juggler server requests` lists
  who is asking), or type it where its request shows at the top of
  Connectivity on any device already paired with the server. Once one device is paired, the rest can be let in
  from it, with no terminal.
- **It uses a code.** `juggler server pair` prints a one-time code, good for
  five minutes, with the addresses to use it at and a QR code of the first.

`juggler server devices` lists the paired devices and removes them
(`juggler server devices add <name>` pairs a script, printing a credential it
sends as `Authorization: Bearer …`). LAN access is plain HTTP, so turn it on
only on networks you trust. `juggler server lan open` (which asks you to type
`open` unless given `--yes`) lets every device on this machine's own network
in without pairing until LAN access is switched off or the server stops;
SECURITY.md says what that gives them, and what it cannot tell apart from a
device on your network. While LAN access is on,
the server also announces itself on the network (as `_juggler._tcp`, under this
machine's name), so the desktop app on another computer lists it to connect to.

A host firewall can keep other devices out without the server noticing. If
they cannot connect, or the desktop app does not list this machine, allow the
server's TCP port and mDNS (UDP 5353):

```bash
sudo ufw allow 3939/tcp && sudo ufw allow 5353/udp        # ufw
sudo firewall-cmd --permanent --add-port=3939/tcp --add-service=mdns && sudo firewall-cmd --reload   # firewalld
```

Use the port the server reports if it is not 3939. The sessions page shows
these commands with the right port while LAN access is on.

`juggler server status`, `juggler server sessions` and `juggler server stop`
manage it from another terminal on the same machine.

## Connecting from the desktop app

On the machine you work at, choose **Session ▸ Open or connect to a new
session…** (or open a new window), and on the sessions page it shows, choose
**Change server…** in its header: pick the server from the ones found on your
network, or enter its address, such as `http://devbox:3939`. The window
switches to that server's sessions page, below the same header, where **This
computer** switches it back; open a session there and it shows in the same
window. Open another window and switch it too for another session on that
server. Like a project window, it reopens each time the app starts, on the
server's page — so a normal launch goes straight to the headless server.

If the server isn't answering when the app starts, the window says so and
offers **Try again** or **Cancel**; Cancel shows this computer's own page
instead, and stops the app reopening that server. The server must have LAN access on (see
above), and an address it doesn't recognise as local, such as a public DNS
name, must be listed under `connectivity.allowedHosts` in its settings. The
first time the app connects to it, the window asks the server to let this
computer in and shows a number: run `juggler server approve <number>` on the
server, or type the number where its request shows at the top of
Connectivity on a device already paired with it. A code from `juggler server pair` works too, typed into the box
below. The app keeps the pairing from then on.

`juggler-app --url <address>` opens a one-off window onto a server, which the
app doesn't reopen next time.

## The headless bundle

Each release also carries `juggler-headless-<version>-linux-<arch>.tgz`
(amd64 and arm64), a download for hosts that should install nothing: the
server built without the GTK/WebKitGTK libraries, a pinned official Node.js
for its engine, and a launcher. It needs glibc 2.28 or newer (Debian 10,
Ubuntu 20.04, RHEL 8 and later; not Alpine) and no root. Unpack it anywhere
and run the launcher, which takes every command the server does:

```bash
mkdir -p ~/.local/opt/juggler
tar -xzf juggler-headless-<version>-linux-amd64.tgz -C ~/.local/opt/juggler
~/.local/opt/juggler/juggler serve --lan
```

A symlink to the launcher (from `~/.local/bin`, say) works too. The launcher
sets `JUGGLER_NODE` to the bundled Node and `JUGGLER_ENGINE_HOST` to `node`,
and leaves `PATH` alone, so the commands the agent runs see the Node your
system has, or none, rather than the bundle's.

This build runs the engine only in Node: it has no webview fallback, and no
desktop app. `make headless-bundle` builds it from source (`GOARCH=arm64` for
the other architecture), on any host, with no C toolchain.

## Running one prompt and exiting

`juggler run` does one prompt with nobody watching, then exits with a status —
for CI jobs, git hooks, and batch work over many repositories.

```bash
juggler run "Fix the failing test in cmd/parser and explain what was wrong"
```

The answer goes to stdout and nothing else does, so it pipes. Options come
before the prompt:

| Option | |
|---|---|
| `--project <dir>` | The folder to work in (default: the current directory). |
| `--timeout <duration>` | Give up after this long (default 30m). |
| `--strategy <id>` | The strategy to run under (default `yolo`). |
| `--model <provider>/<model>` | The model, for this run only (default: the default model). The provider is the id in Settings → Providers, e.g. `anthropic/claude-sonnet-5` or `custom-router/org/model`. |
| `--thinking <level>` | The reasoning level, one the model offers (needs `--model`). |
| `--shell-timeout <duration>` | How long a bash command may run when the agent gives it no timeout of its own (default 2m; `0` keeps the interactive app's 30s; at most 20m). |
| `--json` | Print the whole outcome as one object: status, conversation id and folder, turns, the answer, and `usage` (input tokens including cached ones, output, cached, cache writes, calls). |
| `--atif <file>` | Write the run's trajectory to the file in [ATIF](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md), the format benchmark harnesses read. Sub-agents' work is embedded as subagent trajectories. |

A prompt of `-` is read from stdin.

Exit codes, and the `status` `--json` reports with each:

| Code | `status` | Meaning |
|---|---|---|
| 0 | `completed` | Finished. |
| 1 | `failed` | The turn failed, or the run was interrupted (Ctrl-C, SIGTERM). |
| 2 | — | The command line was wrong. |
| 3 | `parked` | A tool wanted a human, and there wasn't one. |
| 4 | `timeout` | The run outlived `--timeout`. |

The run approves its own tools, so it can edit files and execute commands
without asking. Give it a project you are willing to have changed — a checkout,
a container, a copy — rather than anything you cannot restore. Where a run went
wrong is in its conversation folder under `.juggler/`, named on every non-zero
exit.

Each run starts a session of its own for the project and stops it before
exiting, so nothing it started is left running. A project already open in
Juggler elsewhere can't be used by a run until that session ends (exit 1). The
run's conversation stays in the project, so the next session that opens it
shows it.

### Running against an OpenAI-compatible endpoint

A benchmark harness, a metering proxy or a model router is an
OpenAI-compatible endpoint, set up in the config directory (`JUGGLER_CONFIG_DIR`
moves it) without the app. `accounts.json` declares the endpoint:

```json
{
  "version": 1,
  "accounts": {
    "custom-router": {
      "type": "openai-compatible",
      "displayName": "Router",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "reasoningLevels": ["low", "medium", "high"],
        "reasoningReplay": { "field": "reasoning_content", "required": true }
      }
    }
  }
}
```

- The id is `custom-` and a name of your own, and it is the provider part of
  `--model`. Its key, if it needs one, is `CUSTOM_ROUTER_API_KEY` in the
  environment (the name upper-cased, hyphens as underscores).
- `reasoningLevels` are the `reasoning_effort` values the endpoint takes, each
  sent as written. Without them, Juggler sends only the levels the endpoint's
  model list advertises, and most list none, so `--thinking` would do nothing.
- `reasoningReplay` sends the model's earlier reasoning back under `field` on
  each assistant message, as GLM (Preserved Thinking) and DeepSeek and Kimi
  (thinking mode) expect. `required` puts the field on every assistant
  message, as DeepSeek and Kimi insist; `placeholder` is what a message with
  no reasoning carries then (Kimi rejects an empty one; use `" "`).

The model's limits go in `settings.json`, under the exact id passed to
`--model`. `contextWindow` is required whenever the endpoint's model list
doesn't publish a window for that id — a router's list often names `org/model`
while a run asks for `org/model:provider` — because Juggler won't send a turn
it can't size (see [context-window.md](context-window.md)):

```json
{
  "updates": { "mode": "off" },
  "models": { "limits": { "custom-router": { "org/model": { "contextWindow": 200000, "maxOutputTokens": 32000 } } } }
}
```

Then:

```bash
juggler run --json --model custom-router/org/model --thinking high \
  --atif trajectory.json - < task.md
```

A run stopped by SIGTERM (a harness's own timeout) still reports and writes
its trajectory before exiting; give it a few seconds before a SIGKILL.

To keep the run off the web, switch off its web tools in the project's
`.juggler/config.json`:

```json
{ "plugins": { "disabled": ["web-search", "web-fetch", "research-agent"] } }
```

## Choosing the engine host

`JUGGLER_ENGINE_HOST` selects where the engine runs:

| Value | Effect |
|---|---|
| `auto` (default) | Node when a usable one is found, otherwise the WebKitGTK webview |
| `node` | Node, or refuse to start and say why |
| `webview` | The hidden WebKitGTK webview |

`JUGGLER_NODE` names the Node binary to use, in place of the one on `PATH`:
the engine runs in it, and nothing else sees it.

`juggler doctor` prints what each probe found — display, Node, Xvfb — and the
host it would choose, then the setup checks that need no running server
(config files, git, copies of `juggler` on your PATH, MCP configuration,
skills, hooks, slash commands, instruction files). It exits 1 when one of
them finds an error. Run it first when the engine will not start.

## The webview fallback

With no usable Node, the engine runs in a hidden WebKitGTK webview, which needs
a display as well as the libraries above. Install Xvfb to supply a virtual one:

```bash
sudo apt-get install -y xvfb
```

(Fedora: `xorg-x11-server-Xvfb`; Arch: `xorg-server-xvfb`; openSUSE:
`xvfb-run`.) On this path a server that finds no `DISPLAY` or
`WAYLAND_DISPLAY` relaunches itself under `xvfb-run -a`; `JUGGLER_NO_XVFB=1`
disables that.

Two webview failures are common enough to name:

- **`bwrap: setting up uid map: Permission denied`** — the kernel is blocking
  the unprivileged user namespaces WebKit's sandbox needs (Ubuntu 23.10+
  restricts them via AppArmor by default). Juggler detects and works around
  the common cases automatically; if you still hit it, start with
  `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` — reasonable inside a container,
  which is itself a sandbox.
- **Rendering/GPU failures** on odd or virtual GL stacks: try
  `WEBKIT_DISABLE_DMABUF_RENDERER=1` and `WEBKIT_DISABLE_COMPOSITING_MODE=1`.

## Docker

A known-good container recipe lives at
[`packaging/docker/Dockerfile`](../packaging/docker/Dockerfile). It installs a
pinned Node alongside the runtime libraries, and carries no display server.
Place a Linux `juggler` binary next to it (from the release tarball, or your own
build), then:

```bash
docker build -t juggler packaging/docker
docker run -it -p 3939:3939 -v "$PWD:/work" -w /work juggler
```

The image runs `juggler serve --lan`: the port mapping reaches the server from
outside the container, which it counts as the LAN. The container boundary takes
the place of the localhost-only default, so don't publish the port beyond
networks you trust. Your browser pairs once: choose **Ask to connect** on the
pairing page, then run `docker exec <container> juggler server approve
<number>` with the number it shows (or `docker exec <container> juggler server
pair` for a code).
