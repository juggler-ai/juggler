# Sandboxing with nono

Juggler has no sandbox of its own. What it checks is described under
[What Juggler checks itself](#what-juggler-checks-itself), and none of it is a
security boundary. To confine what the agent can reach, run Juggler, or one MCP
server, under an OS-level sandbox. This page covers
[nono](https://github.com/nolabs-ai/nono), which uses Seatbelt on macOS and
Landlock on Linux. It does not run on Windows.

There are two ways to use it:

- **[Run all of Juggler under nono.](#running-juggler-under-nono)** Every tool
  call, shell command, MCP server and model request is then confined by one
  profile.
- **[Run one MCP server under nono](#sandboxing-one-mcp-server)** while Juggler
  itself runs normally.

For full isolation, use a container or a VM instead. See
[Containers and VMs](#containers-and-vms).

## Running Juggler under nono

Juggler's server does all of the work that touches your machine: file tools,
shell commands, MCP servers, CLI providers and network requests. It does that
work itself or in processes it starts. A sandbox applied to the server therefore
applies to all of it, because every process the server starts inherits the
sandbox.

```sh
cd ~/git/my-project
JUGGLER_ENGINE_HOST=node \
JUGGLER_SERVER_DIR=~/.juggler/servers/nono \
  nono run --profile juggler --allow-cwd -- juggler --project ~/git/my-project
```

- **`--allow-cwd`** grants the folder nono was started in, at the access level
  the profile gives in `workdir.access`. That is why the command starts with
  `cd` to the project.
- **`JUGGLER_ENGINE_HOST=node`** runs Juggler's engine in Node.js rather than a
  hidden WebKit view. See [Why the Node engine host](#why-the-node-engine-host).
  It needs Node 22 or later on `PATH`.
- **`JUGGLER_SERVER_DIR`** gives this launch a server of its own. Without it,
  `juggler` attaches to any Juggler server already running, such as one the
  desktop app started. Your project would then open in that unsandboxed server,
  and nothing would tell you. The folder holds only the server's lock and
  discovery files; credentials, settings and conversations are shared with your
  normal setup. Commands that talk to this server (`juggler open`,
  `juggler server …`) need the same value. See
  [The `~/.juggler` directory](./config-directory.md#environment-variables).

### A profile to start from

nono has no built-in `juggler` profile, so `--profile juggler` names one you
write. Save this as `~/.config/nono/profiles/juggler.json`:

```json
{
  "meta": {
    "name": "juggler",
    "version": "1.0.0",
    "description": "Juggler, confined to the folder it is started in"
  },
  "extends": "default",
  "workdir": { "access": "readwrite" },
  "groups": {
    "include": ["node_runtime", "git_config", "user_caches_macos"]
  },
  "filesystem": {
    "allow": [
      "$HOME/.juggler",
      "$HOME/Library/Logs/Juggler",
      "$HOME/Library/Application Support/Juggler"
    ],
    "read": ["/Applications/Juggler.app"]
  }
}
```

The paths are macOS ones. Juggler needs them as follows:

- **`~/.juggler`**: credentials, settings, extensions and the server's lock and
  discovery files.
- **The log folder:** `~/Library/Logs/Juggler`.
- **Project state:** kept outside the project, under
  `~/Library/Application Support/Juggler`, if you turned that placement on.
- **The app bundle:** `/Applications/Juggler.app`, where the `juggler` binary
  lives.

On Linux the equivalents are:

- `~/.config/juggler`
- `~/.cache/juggler`
- `~/.local/state/juggler` (logs and outside project state)
- the folder you unpacked Juggler into

Take `user_caches_linux` in place of `user_caches_macos`.

Add what else your setup uses:

- a CLI provider's own folder, such as `~/.claude` or `~/.codex`
- the toolchains your commands run
- any other folder the agent should reach

`nono profile validate` checks the file. When something is refused,
`nono why` says which rule refused it (see
[Telling the model about denials](#telling-the-model-about-denials)).

### Why the Node engine host

On macOS and Windows, Juggler's engine runs by default in a hidden webview
inside the server: WebKit on macOS, WebView2 on Windows. On Linux it already runs in Node when Node 22 or later is on
`PATH`, so the variable there only makes that choice explicit, and makes Juggler
stop with an error if Node is missing.

What we know about WebKit on macOS:

- WebKit runs a page's web, network and GPU processes as XPC services. launchd
  starts them, not the server, so they sit outside the server's process tree
  and outside the sandbox applied to it.
- WebKit views are known to fail under nono's macOS sandbox. nono's own tracker
  reports a WKWebView app stalling with "Could not create a
  'com.apple.webkit.mach-bootstrap' sandbox extension" and similar errors,
  which no filesystem grant fixed
  ([nono#371](https://github.com/nolabs-ai/nono/issues/371), followed up in
  [nono#405](https://github.com/nolabs-ai/nono/issues/405)).

We have not pinned down which rule stops Juggler's engine view. The Node host
avoids WebKit entirely, and it runs as an ordinary child of the server, inside
the sandbox.

The Node engine does no file or process work of its own. It reads the copy of
the engine's code the server writes to the temporary folder, and talks to the
server over loopback. One difference you may notice: if the Node engine stops
responding, the server exits, where a webview engine would be reloaded in place.

### What one sandbox around Juggler means

- **One profile covers everything.** The same rules apply to the model
  requests, every shell command, every MCP server and every CLI provider.
  - If you filter the network, the allowlist must include your model providers'
    hosts, and those hosts are then open to every command the agent runs.
  - The profile must grant Juggler's own config folder, so commands the agent
    runs can read your provider credentials there.
- **Rules can't differ per tool.** nono confines a process tree, not a tool
  call. A rule that lets `git` reach a host lets any command reach it.
- **Rules can't differ per project on one server.** Every project opened on a
  sandboxed server runs under its profile, including projects opened from the
  sessions page or the desktop app. For projects that need different rules, run
  a server per profile, each with its own `JUGGLER_SERVER_DIR`. A port already
  in use moves the next server to the first free one after it.

## Sandboxing one MCP server

Juggler starts a local MCP server by running its `command` with its `args`. To
sandbox the server, make `nono` the command and put the real one after `--`.
This needs no support from Juggler. In `~/.juggler/mcp.json`:

```json
{
  "mcpServers": {
    "files": {
      "command": "nono",
      "args": [
        "wrap", "--profile", "default",
        "--allow", "/Users/you/git/my-project",
        "--workdir", "/Users/you/git/my-project",
        "--block-net",
        "--", "mcp-server-filesystem", "/Users/you/git/my-project"
      ]
    }
  }
}
```

This runs the filesystem server (`npm install -g
@modelcontextprotocol/server-filesystem`) with read and write access to one
project and no network.

- **Write every path out in full.** Juggler doesn't start an MCP server in the
  project folder: it runs in the folder Juggler itself was started from, which
  for the desktop app is not your project. `--allow-cwd` would grant that
  folder. Juggler doesn't expand variables in `args` either, so `$HOME` and `~`
  reach nono as they are.
- **`nono wrap` or `nono run`.** `nono wrap` sandboxes the server and then
  becomes it, so Juggler talks to the server directly. Host allowlists
  (`--allow-domain`, `--network-profile`) and credential injection need nono's
  proxy, which only `nono run` provides.
- **Runtimes outside the system paths.** The `default` profile covers system
  paths and Homebrew. A server whose runtime lives elsewhere (Node from `nvm`,
  say) needs `--read` for it, or a profile that extends nono's `node-dev`.
- **Environment.** The server gets Juggler's environment plus the entry's
  `env`, and nono then drops a few variables of its own choosing, such as
  `NODE_OPTIONS`.
- **Errors** go to the server's log in **Settings → MCP servers**.

A project's `.juggler/mcp.json` works the same way. As with any local server
there, Juggler doesn't start it until you trust it in **Settings → MCP
servers**. Trust covers the exact command line, so a repository can't remove the
`nono` wrapper without you trusting the new command again. See
[MCP servers](./mcp.md).

Use this when Juggler itself runs outside a sandbox. Under nono, an MCP server
already inherits Juggler's sandbox.

## Telling the model about denials

A denied call fails with an error such as `Operation not permitted`, and a model
left to itself retries or looks for a way around it. A tool hook can add a
note to that call's result telling the model to run `nono why` and offer to
update the profile. Put this in `~/.juggler/hooks/nono-denial.md`:

```markdown
---
description: Explain nono sandbox denials
event: afterTool
result: Operation not permitted|EPERM|EACCES
repeat: once-per-thread
---
This looks like a sandbox denial. Run `nono why` to find out which rule denied
it, and offer to update the profile if the access is needed.
```

[Tool hooks](./hooks.md) covers hook files. `examples/extensions/nono-denials`
does the same as an extension.

## Proxies and certificates

When nono filters the network or injects credentials, it routes the sandboxed
process through its own proxy and sets `HTTPS_PROXY`. Where it has to inspect
TLS, it also sets `SSL_CERT_FILE` to a bundle that holds its certificate
authority. Juggler honours both at startup, with **Settings → Connectivity →
Outbound proxy** on System, the default. [Proxies, certificates and
endpoints](./network.md) explains what each variable does, and how to point the
Codex provider at a local credential proxy.

## What Juggler checks itself

These checks keep the agent on track. They are not containment:

- **Reads, searches and file trees** are limited to the project and the folders
  you have allowed.
- **Shell commands** must start inside the project, or the conversation's
  workspace, but a command can then reach any path your user can.
- **Writes and edits** can target any path once you approve them. A strategy
  that approves without asking, or a saved rule, removes that check.

## Containers and VMs

nono confines a process tree on your own machine, as your own user. For
untrusted material — a repository, documents or web content you point the
agent at — run Juggler in a container or VM, as [SECURITY.md](../SECURITY.md)
advises. [Running Juggler headless on Linux](./headless-linux.md#docker) has a
container recipe.
