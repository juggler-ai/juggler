# Juggler

**A GUI for local and remote coding agents.**

Coding agents deserve a good GUI. The agent runs where your code lives; the GUI runs wherever you are.

Your agent, Git, terminal and builds can all run on a headless Linux box, while you connect from the desktop app or a browser — phone included. Or run everything on your laptop. Either way, Git, a terminal, live previews and your files sit on the Pinboard beside the conversation, for you and the agent to pass work back and forth.

Use the AI subscription you already pay for — Claude Code, OpenAI Codex, GitHub Copilot — or an API key, or a local model. Juggler is free, its core is open source, it needs no Juggler account, and it sells no tokens. Model traffic goes straight from the machine running Juggler to the provider you chose, with no Juggler cloud in the path.

**[Download Juggler](https://github.com/juggler-ai/juggler/releases)** for macOS, Windows or Linux · [Visit the website](https://juggler.studio) · [Join the Discord](https://discord.gg/HyqZwKvSMd)

<p align="center">
  <img src="https://juggler.studio/assets/screenshot-hero.webp" alt="Juggler with an agent conversation in the middle and a Git diff with a line comment on the Pinboard beside it" width="880">
</p>
<p align="center"><em>The conversation stays in the middle. Here, the agent's changes and a note on the diff are on the Pinboard beside it.</em></p>

## Why Juggler?

- **Close the laptop. Leave the work running.** If you already SSH into a Linux box and leave your agent in tmux, keep the box and the checkout: run Juggler there and open the project from the desktop app or a browser. A turn already under way carries on while you're disconnected, unless it needs your input.
- **One live session, on every screen.** The desktop app, a browser and a phone all see the same conversation, not copies of a transcript. Approve a command from your phone and the desktop shows the result.
- **The tools are beside the conversation.** Try the fix in a live web preview, comment on lines of the agent's diff, run the tests in a terminal or make the edit yourself — on a remote project, all on the remote machine.
- **A full git client beside the session.** The Git pin reviews the agent's changes as diffs you can comment on, and does the rest of git too: staging lines, commits, branches, rebases and pushes.
- **The conversation isn't a log file.** Open a tool call to see what ran, or a recorded model request to see exactly what the model got: system prompt, messages, tools and output, with tokens, cache use and timing.
- **Take a tangent without taking it with you.** Branch into a thread and bring back just its result. Rewind or remove a stretch of history you don't want in the next request, and undo it if you need it back.
- **Decide what runs.** Approve or refuse a command before it runs, and save a rule as narrow as the command itself.
- **Give separate jobs their own space.** Run conversations side by side, each in its own git worktree, scratch copy or project folder.
- **Your choice of model.** Switch provider, model or thinking level mid-conversation. Juggler sells no tokens and no credits, so it has no stake in which you pick.
- **Keep your code to yourself.** Model traffic goes direct from the machine running Juggler to the provider you chose. Juggler puts no server in that path and indexes no part of your repository into a cloud. Conversations and API keys stay on that machine. The source is public, so none of that has to be taken on trust.

Juggler is built by [Julian Storer](https://github.com/julianstorer), the developer behind [JUCE](https://juce.com), [Tracktion](https://www.tracktion.com) and [Cmajor](https://cmajor.dev).

## Getting started

Download the latest build from [GitHub Releases](https://github.com/juggler-ai/juggler/releases) or [juggler.studio](https://juggler.studio).

Each download contains two parts that always ship together:

- **Juggler app** — the native desktop interface. Launch it and start working.
- **`juggler`** — the headless command-line server for long-lived, remote or network-accessible sessions. It has no window of its own, but you can type `w` in its terminal to open the desktop app or use the browser URL it prints.

The desktop app and browser tabs are clients of the same server, so several views can share one live session.

### Installing

- **macOS** — download the `.dmg`, open it and drag Juggler to Applications. On first launch, if Gatekeeper blocks it, right-click (or Control-click) the app → **Open** → **Open**, or use **System Settings → Privacy & Security → Open Anyway**.
- **Windows** — download `Juggler-<version>-setup.exe` and run it. The installer keeps the desktop app and matching `juggler.exe` server together, and can add `juggler` to your PATH.
- **Linux** — download the tarball for your architecture. It contains `juggler`, the terminal server, and `juggler-app`, the GTK desktop client. Unpack it where it will live and run `./install.sh` to add Juggler, with its icon, to your application menu (`./install.sh --uninstall` removes it); either binary also runs straight from a terminal. For machines with no display, see [`docs/headless-linux.md`](docs/headless-linux.md).

See [`docs/distribution.md`](docs/distribution.md) for the complete app/server layout, and [`docs/compatibility.md`](docs/compatibility.md) for what happens to your projects and settings when you upgrade or go back to an older version.

### Running the server directly

```bash
juggler
```

Juggler runs one server per machine, on port 3939 (or the next free one). `juggler` starts it in the terminal if none is running and prints its URL. Type `b` and press Enter to open it in your browser. The server's own page lists every session and opens new ones in any folder; the server opens none until a client asks for one. `juggler --project <folder>` also opens a session for that folder, and `juggler open <folder>` opens one on a server already running. `juggler serve` runs the server on its own.

The server accepts connections from your machine only until you turn on LAN access: Start LAN access on the sessions page or in any session's Settings → Connectivity, `juggler server lan on`, or `juggler serve --lan`. It is off whenever the server starts, unless you tick "Start whenever Juggler starts" in its options. While it is on, both show each address, led by the machine's own name, `juggler-<computer>.local`, which keeps working when its IP address changes; a device paired at an IP address moves onto the name by itself when it can reach it. Each phone, browser or computer pairs once before it can connect: set a pairing password under New devices (or `juggler server password set`) and type it on the device, or choose Pair a device there and scan the QR code it shows, or open its link on the device, or run `juggler server pair`. Or the device asks to connect (the desktop app does by itself) and shows a number: type it where its request appears at the top of Connectivity, here or on a device already paired, or run `juggler server approve <number>`. In a session's Settings → Connectivity, the code opens that session. Remove a device any time under Who can connect in Settings → Connectivity, or with `juggler server devices`. On a home network where you trust every device, Allow… under New devices → Without pairing (or `juggler server lan open`) skips pairing until LAN access is switched off or the server stops. LAN access is plain HTTP, so use it on networks you trust.

With Tailscale, run `tailscale serve --bg 3939` (or use the Tailscale row in Settings → Connectivity): your own devices signed in to Tailscale connect at the machine's `https://….ts.net` address without pairing, and the network the machine is on is not opened. To serve it through another reverse proxy on the same machine, such as caddy, launch with `--allow-host <name>` for the name the proxy publishes. The flag is repeatable. Requests under that name count as remote viewers, and each device pairs; see [SECURITY.md](SECURITY.md). To serve it under a path rather than at the root, have the proxy strip the path and name it in an `X-Forwarded-Prefix` header (nginx: `proxy_set_header X-Forwarded-Prefix /juggler;`). For a proxy on the same machine that does not send that header, launch with `--base-path /juggler` as well. Since the proxy forwards to a fixed port, add `--port-strict` so that a busy port stops the server from starting rather than moving it to the next free one.

A build made from this repository supports local and LAN access. The official binaries from [juggler.studio](https://juggler.studio) also include WAN modes for reaching your server over the internet; see [LICENSING.md](LICENSING.md) for the boundary between this repository and those additional components.

----------

## Run it where the code lives

The server owns the session and runs on the machine that has the project. The desktop app and browsers are synchronised clients, so the interface can be wherever it is useful—another monitor, another computer or a phone. Several clients can share the same live session.

<p align="center">
  <img src="https://juggler.studio/assets/screenshot-browser.webp" alt="One Juggler session open in multiple synchronised clients" width="760">
</p>
<p align="center"><em>One session, many clients.</em></p>

<p align="center">
  <img src="https://juggler.studio/assets/screenshot-large.webp" alt="Juggler on a large desktop screen" width="600">
  <img src="https://juggler.studio/assets/screenshot-mobile.webp" alt="Juggler in a phone browser" width="170">
</p>

## The Context Surgeon

An agent's context should not be a sealed container.

Juggler represents the conversation as typed items inside a navigable tree. You can inspect the assembled system prompt and available tools, fold a section of history into a new thread, move or copy items, expand a branch back into its parent, and undo the operation if it was a bad idea. Delegated threads keep their intermediate work out of the parent context and return only the result requested.

The result is more deliberate than endlessly appending instructions to a transcript and hoping the model pays attention to the right bit.

## Every model transaction, opened up

Select **System Prompt** to inspect the prompt and tool inventory being assembled now. Select the token count on any completed turn to open the recorded transaction: input messages, system prompt, tool schemas, model output, usage, timing and stop reason.

This record helps separate an unexpected prompt, missing tool, stop condition or context limit from the model's own behaviour.

## A full git client, beside the agent

The Pinboard sits beside the conversation and holds live views of whatever you pin to it: a file, the plan, the todo list, project memory, running tasks — or Git.

The Git pin is a full git client, for every repository under the project — the one you would otherwise switch to another app for. Stage whole files or just the lines you pick, and commit with a message the conversation can write from the staged diff. Browse history as a commit graph; branch, merge, rebase, cherry-pick and stash; reword, squash or drop commits; fetch, pull and push. Discards and resets can be undone, and merge conflicts can be handed to the conversation to resolve.

Being beside the conversation, it closes the review loop. Its Compare tab shows what changed — uncommitted, staged, on the branch, or any `git diff` range — side by side or unified. Comment on the lines of the agent's diff that need another look, and each comment waits above the message box as a note for the agent, sent with your next message along with its file and line.

Connected to Juggler on a dev box or server — from the desktop app, a browser or a phone — the Git pin is a git client for that machine.

The Git pin is also an extension: a Pinboard tab from the bundled Juggler Core extension, written against the same public SDK as [your own](#extensions-not-a-sealed-product).

<p align="center">
  <img src="https://juggler.studio/assets/screenshot-git.webp" alt="The Git pin's Compare tab beside a conversation, showing the agent's fix side by side with a comment drafted on a changed line" width="880">
</p>
<p align="center"><em>The agent's fix, under review, with a comment that goes to the agent with the next message.</em></p>

## Extensions, not a sealed product

Most capabilities that make up a Juggler conversation are JavaScript extensions using the same public SDK as the bundled ones:

- **Context items** define tools such as `read`, `write` and `bash`, including their model schema, execution and UI.
- **Strategies** define the LLM loop and which capabilities it can use.
- **Commands** add slash-command workflows.
- **Cards, Pinboard tabs and file viewers** add project-specific UI and visualisation. The Git pin, a full git client, is one such Pinboard tab.

MCP servers and skills enter through the same extension system. You can scaffold an extension from the CLI, link it into Juggler and see changes hot-reload without rebuilding the app. The SDK, bundled extensions and examples are Apache-2.0, so closed-source extensions are allowed without a copyleft obligation.

<p align="center">
  <img src="https://juggler.studio/assets/screenshot-extensions.webp" alt="Juggler showing LLM-facing tools defined as extensions" width="760">
</p>

Start with [`docs/extension_tutorial.md`](docs/extension_tutorial.md), then use [`docs/extension_guide.md`](docs/extension_guide.md) as the reference.

## The MCP postman

If you build MCP tools, Juggler gives you somewhere to see what happened rather than infer it from the model's behaviour.

Point Juggler at a local or remote MCP server and its tools join the built-in toolset. You can follow the whole handoff—the schema offered to the model, the arguments it generated, the approval decision, and the result returned to the conversation. Juggler also lets you:

- see the tools and schemas offered to the model on the current turn;
- open a past model transaction to confirm exactly which tool definitions it received;
- inspect server status and logs, restart it, and see malformed schemas that were rejected;
- allow or deny individual tools, set fixed default arguments, and see their approximate context cost.

That makes Juggler useful not only as an MCP client, but as a workbench for testing and debugging MCP servers across different models. See [`docs/mcp.md`](docs/mcp.md) for configuration, transports and authentication.

## Model support

Juggler supports Anthropic and Claude Code, OpenAI and Codex, GitHub Copilot, Google Gemini, Mistral, Z.AI, Ollama, OpenRouter, DeepSeek and other OpenAI-compatible providers. Switch models and thinking levels without changing the rest of your workflow.

Juggler measures the complete request before each call, leaves room for the answer, and automatically compacts old history when a conversation outgrows the model's window. The full behaviour is documented in [`docs/context-window.md`](docs/context-window.md).

## Try it

**[Download the latest release](https://github.com/juggler-ai/juggler/releases)** for macOS, Windows or Linux. Open the app, choose a project and connect a model provider; no Juggler account is required.

Constructive feedback is welcome on [Discord](https://discord.gg/HyqZwKvSMd).

----------

## Building from source

Most customisation can be done through extensions without rebuilding Juggler. If you do need to build it, there is no frontend build step: Go compiles the binaries and embeds the HTML and JavaScript directly. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the full development setup.

### Clone the repository

All platforms require Go 1.27+ and the vendored submodules:

```bash
git clone --recurse-submodules https://github.com/juggler-ai/juggler.git
cd juggler
```

If you already cloned without `--recurse-submodules`, run:

```bash
git submodule update --init --recursive
```

### macOS

Build the app and server:

```bash
make go-build
```

This creates `bin/Juggler.app`, with both binaries inside the bundle, and `bin/juggler` and `bin/juggler-app` symlinks pointing into it. Run the desktop app or headless server with:

```bash
open bin/Juggler.app
./bin/juggler
```

To create the same DMG layout used for official downloads, install `create-dmg` with `brew install create-dmg`, then run `make mac-dmg`. Locally built bundles are ad-hoc signed, so Gatekeeper will object if you move them to another machine.

The default build uses your Mac's architecture. An `x86/amd64` build for an Intel Mac can also be built locally.

### Linux

The server links GTK4 and WebKitGTK through cgo, so both the server and desktop app need their development packages at build time. On Ubuntu 24.04 or Debian:

```bash
sudo apt-get install -y libgtk-4-dev libwebkitgtk-6.0-dev libsoup-3.0-dev
```

Then build both binaries:

```bash
make go-build
```

This creates `bin/juggler` (the server) and `bin/juggler-app` (the desktop app). Run either with:

```bash
./bin/juggler
./bin/juggler-app
```

`make build` (lint, then `go-build`) also adds the built app to your application menu, with its icon; `make linux-desktop` does just that step, and `bin/install.sh --uninstall` removes it. Linux desktop builds must be made natively on Linux. Use `make linux-tarball` to package the binaries in the same archive layout as the official download. For a host with no display, see [`docs/headless-linux.md`](docs/headless-linux.md).

### Windows

The supported environment is Git Bash with GNU make. Install those and Go with:

```bash
winget install Golang.Go
winget install Git.Git
winget install ezwinports.make
```

This is the combination used by CI. Avoid GnuWin32's make, which is still version 3.81 from 2006.

From Git Bash, build the native Windows binaries with:

```bash
make go-build
```

This creates `bin/juggler.exe` (the server) and `bin/juggler-app.exe` (the desktop app). To create the same installer layout as the official download, install Inno Setup and run `make win-installer`.

`make test` normally enables Go's race detector. If you do not have a C compiler installed, run it as `make test RACE=`.

For a quick build without installing make:

```bash
mkdir -p bin
go build -o bin/juggler.exe ./cmd/juggler
go build -ldflags "-H windowsgui" -o bin/juggler-app.exe ./cmd/juggler-app
```

The desktop app needs `-H windowsgui` or Windows opens a console window behind it. The server is a console binary on purpose: run from a terminal it stays in the foreground with visible output and Ctrl+C.

WSL2 also works, but it builds Linux binaries linked against GTK/WebKitGTK, not native Windows `.exe` files.

### Development commands

`make go-build` compiles the Go code without linting. `make test` runs the complete test suite. Before opening a PR, run `make test-full`, which runs the linters and tests; it requires Node and installs the JS/CSS toolchain into `tooling/` on first use. Run `make help` to list every target.

CI is a sanity gate for linting, builds and tests. It deliberately publishes no artifacts, so there are no per-commit builds to download; official release builds come from a separate pipeline.

## Tech stack

The backend is Go, using Wails for windowing. The UI is HTML and type-checked JavaScript served by the Go backend; there is no Electron shell or frontend compilation step. Session documents are stored and synchronised with Yjs. Extensions are JavaScript.

Frontend types live in JSDoc and are enforced in CI with strict static linting. The files in the repository are the files the app serves.

----------

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, test commands and project conventions. For security issues, use the private channel described in [`SECURITY.md`](SECURITY.md) rather than the public issue tracker.

## License

Juggler's application code is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE). The extension SDK (`web/sdk/`), bundled extensions (`web/extensions/`) and examples (`examples/`) are licensed under Apache-2.0, so you can build extensions—including closed-source ones—with no copyleft obligation. See [`LICENSING.md`](LICENSING.md) for the full map and for additional components included in official builds.

For the AGPL parts, you are free to use, modify and redistribute the code, but a modified version distributed or hosted as a service must also be released under the AGPLv3. Contact the author to discuss commercial licensing for uses that require different terms.
