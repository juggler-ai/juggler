//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The "About Juggler" corpus — a self-contained reference manual describing the
 * Juggler application itself. It is returned verbatim by the AboutJuggler tool
 * when the user asks about Juggler (its features, tools, shortcuts, config, etc.).
 *
 * COST MODEL: this string never enters the model's context until the tool is
 * actually called, so it costs zero tokens on a normal turn. When the extension
 * is disabled, the tool disappears and this module is never loaded.
 *
 * STRUCTURE: this is the GENERIC, cross-platform base manual. It is not the
 * whole answer — the AboutJuggler tool fills two placeholders at call time with
 * text derived from the live session's platform, so the manual reads correctly
 * on the machine it is describing:
 *   - {{KEYBOARD_SHORTCUTS}} — the current shortcut table, each binding rendered
 *     for the platform (⌘J on macOS, Ctrl+J on Windows/Linux), from the app's
 *     own SHORTCUT_DEFS (so it can never drift from the real key map).
 *   - {{LOG_LOCATION}} — the platform's actual log directory.
 * Keep these tokens intact when regenerating; never hard-code a shortcut table
 * or a single platform's paths into this base.
 *
 * MAINTENANCE: this file is generated, not hand-edited section by section. When
 * Juggler's tools/commands/providers change, regenerate the whole corpus from
 * repo source using the prompt in ./REGEN-CORPUS.md so it never drifts from
 * reality. Keep it grounded in real repo facts — no speculation.
 *
 * The date below is when the whole corpus, and the help guide's topic bodies
 * (lib/help-topic-bodies.js), were last checked against the source by the
 * REGEN-CORPUS.md procedure. Set it on every full check, even one that changes
 * nothing else; an edit to a single section leaves it alone.
 * Checked against source: 2026-12-29 12:47 UTC
 * @module about-juggler/corpus
 */

/** @type {string} The full About-Juggler reference manual (markdown). */
const CORPUS = `# About Juggler

Juggler's own reference manual: what the application is and how to drive it. It
does not describe the user's code or project.

## What Juggler is

A GUI for local and remote coding agents. The agent runs where the code lives (the
juggler server, on a laptop or a headless dev box); the desktop app, a browser or a phone
open the same live session, several at once. Git, a terminal, live previews and files sit
on the Pinboard beside the conversation.

- **Work keeps running** — a turn under way carries on while you are disconnected, unless
  it needs your input. Approve from a phone and the desktop shows the result.
- **The session is a tree** — a persistent Yjs document: nested threads, items moved or
  copied between branches, rewind, structural undo. It survives a quit, pending approvals
  included. Tool calls, context and properties open into views (Miller columns).
- **You see what the model saw** — any LLM transaction shows its system prompt, messages,
  tool definitions, output, token and cache use, and timing.
- **You decide what runs** — approve or refuse a command first, and save a rule as narrow
  as the command itself.
- **Plugins all the way down** — tools, commands, strategies, pins, workspaces, hooks and
  soundscapes are JavaScript extensions you can inspect, fork or replace.
- **Vendor-neutral** — a subscription you already pay for (Claude Code, OpenAI Codex,
  GitHub Copilot), an API key or a local model; switch provider, model or thinking level
  mid-conversation. No Juggler account, no resold tokens, no Juggler cloud in the path.

## Core concepts

- **Conversation** — a Yjs document holding the tree of messages, threads and context
  items; attached clients stay in sync.
- **Threads** — sub-conversations branched off the tree for a tangent, a delegated task or
  a competing approach. A child works in isolation and returns its result. Each opens as
  a column where you can talk to it, approve its plan or calls and carry it on; what it
  does later reaches the parent too.
- **Context items** — typed units of context (files, tool calls, memory, system prompt,
  dropped files), each a plugin with its own UI; every tool is backed by one.
- **Strategies** — pluggable loop policies gating which tools are offered and how calls
  are approved, without changing the cached system prompt.

## Transcript detail

The header's Transcript detail button opens a menu choosing how much of the agent's work
each conversation shows; the Cycle transcript detail shortcut steps through the three.
The choice belongs to the window (a remote browser keeps its own).

- **Detailed** — every row, as it happened.
- **Grouped** — each run of consecutive tool uses folds into one item.
- **Quiet** — each turn's work folds into one item, leaving the user's message and the
  turn's answer (its trailing reply). A tool call awaiting approval, a question, a
  sub-thread holding either, and an error or notice the turn ended on stay in sight.
  While the turn runs the item shows its latest narration; at rest, the tools it used.

Selecting a folded item opens its rows in the next column. Folding is display only: the
model still sees every row. A strategy can fix the mode for its conversations
(MANIFEST.ui.toolGrouping), which disables the button; a context item can keep its rows
out of a fold (static isGroupable(mode)). Delete or Backspace on a folded item deletes
the rows it stands for, one undo restoring them; a Quiet item whose turn is still at
work is left alone.

## Sounds

The header's bell (Sounds) chooses what this computer plays: **No sound** (alerts show on
screen only), **Chimes** (a chime when an agent needs you or finishes) or **Soundscape**
(hear your agents working as ambient sound, with a call when one needs you), listing each
soundscape to pick. Built in: Engine room, Mainframe, Orrery, Quiet (a sparse work
sound, its alerts as clear as any) and Zen garden. Settings → Notifications sets the same choice, the soundscape, volume and chime,
plays the Sounds to know, and opens the Soundscape Lab. One window plays at a time.
Soundscapes are extensions (see Writing an extension).

## Pinboard

A panel at the right of the window holding "pins" supplied by extensions. Pins belong
to the project session, so every viewer sees the same board. A pin is only a view:
pinning a file shows it to you, not the model. The agent can request a pin but cannot
list or read the board; asking for one already there reveals it instead of adding a copy.
The pins form a rail down the board's edge; + adds one (a card per type). A new
project's board starts with Project files, Git, Running tasks, a Terminal and Help;
a removed one stays removed. Dock to side
puts the board beside the conversation instead of over it (Float on top puts it back);
Pop out moves it into a window of its own. Built-in pins:

- **Plan**, **Todos** — the plan or checklist of the thread you are reading (else its
  nearest parent with one). Read-only; they change through their tools.
- **Git** — for the project or the visible conversation's workspace: Changes, History,
  Compare and Refs. Compare shows the working tree against HEAD (default), staged, a
  branch, the last commit or any diff range; write notes for the agent on lines (in
  Compare or a History commit) — they wait above the visible thread's message box, which
  lists and removes them, and go with your next message (or alone, with Send notes);
  commit and push, with
  Auto-generate writing the message. A pin the agent opens on a commit is its own tab,
  named by the commit and its repository. Clicking a stash shows its changes in Compare,
  with Back to where you were. History
  compares two commits (shift-click one) and rewrites commits (reword, fix up, move,
  drop, squash) each with an Undo. Conflicted files show a banner whose Resolve with an
  agent starts a conversation to fix them. It reads git, so hand edits show too.
- **Memory** — the project facts the assistant keeps.
- **Running tasks** — every command the project's conversations (and its terminals) are
  running, with Stop and a link to the action that started it, under the machine's OS,
  CPU, memory, disk and network.
- **Terminal** — a shell in the project, running on the server's machine and shared by
  every window; it comes back with its history (and a new shell) after a restart. Several may be open; New picks the shell,
  and Default shell (also Settings → Extensions → Juggler Core) the one a new terminal
  starts. The agent opens one with pin_to_pinboard, type terminal, parameters {"command":
  "...", "cwd": "...", "name": "...", "profile": "..."} (all optional): a command is typed
  at the prompt for the user to run, never run for the agent, which cannot read the terminal.
- **Search** (Mod+Shift+F; the selected text becomes the query) — text in the project's
  files (the agent's own grep, so the same regexes and .gitignore), optionally only files
  changed since the last commit, on the branch or by one conversation; or across the
  project's past conversations. Nothing is indexed. The agent cannot open it.
- **File** (the + menu's "Add a file to view/edit…") — a live file or directory; a growing
  file (a log) is followed as it is written, and one over 10 MB opens at its end. Edit opens
  a text file in place (Save, Done), matching its indentation, with word wrap, a status line
  and a Markdown/HTML preview; unsaved edits are kept, and leaving offers to save them. The
  conversation footer's log button and Settings → Logs pin a log here to follow live. A
  window on another machine gets Download in place of Open and Reveal.
  **Project files** — the project's files as a tree, with folder sizes, Rename (F2) and Move
  to Trash.
- **Environment** — the variables commands get, and approval of the project's env.json.
- **Web preview** (the + menu's "Web preview…", which offers the ports already listening;
  or /preview <port> [page]) — a page a dev server on a loopback port of the server's
  machine is serving, live, with Reload, Width, Open in browser and Copy URL. A window on
  that machine frames the port itself; any other gets it through Juggler's server,
  sandboxed, so the port need not be reachable, and has Back and Forward, with the page
  bar following where the page goes; a window reached over a peer-to-peer link
  can't show it. A plain click on a localhost link in the conversation, a command's output
  or a terminal opens it (a modifier-click opens the browser); Running tasks shows a button
  for each port a background task listens on (found on macOS and Linux). Every command gets
  JUGGLER_PREVIEW_PREFIX: from another device an app served from its port's root loads but
  a single-page app can't route by path; one started with base path
  $JUGGLER_PREVIEW_PREFIX/<port>/ works in full. The agent opens it with pin_to_pinboard, type
  web-preview, parameters {"port": 5173, "path": "/optional/page"}. Removing it leaves the
  server running.
- **Help** — the guide to Juggler, opened by the header's ? (Mod+/ opens it on Keyboard
  shortcuts). Its home leads with links to Keyboard shortcuts, Slash commands, Stop or
  steer a turn, Fix a problem and What's new; then what fits the conversation in front of them, what
  they have not tried yet, and every topic. Its search finds words in the pages too. The agent opens it with
  pin_to_pinboard, type help, parameters {"topic": "<id>"} (none for its home page) —
  after answering a question about Juggler, open it on the matching topic.
- **GitHub** — the open issues and pull requests, and (the Actions tab) the 50 most
  recent GitHub Actions workflow runs, of the visible conversation's
  repository, read with your GitHub CLI (gh; nothing to sign in to in Juggler: if gh is
  missing or logged out, the pin says how to fix it). When the project holds more than
  one repository (submodules, say), a picker chooses which; the pin keeps that choice,
  and + adds another GitHub pin for another repository. Search (on Actions, a filter of
  the runs listed, by title, workflow or branch), expand one for its
  description, a pull request's checks or a run's jobs, and Open on GitHub, or press its
  Ask an agent: Investigate or Fix an issue, Review a pull request, Investigate CI
  failure on a pull request whose checks failed, Investigate CI failure or Fix CI failure
  on a run that failed, or Investigate a run that finished otherwise. An expanded run's
  finished jobs each have an Ask an agent of their own, for that job alone. Each choice
  says what it does — only Fix and Fix CI failure change files without being
  asked, and the menu names where. Choosing one starts a new conversation on it in that
  workspace and sends it at once. The message names the item and how to read
  it with gh, never its text: what strangers write in an issue reaches the agent as
  something it read, not something you said. The agent opens it with pin_to_pinboard,
  type github, parameters {"repository": "<folder>", "kind": "issues"|"prs"|"runs", "number": 12}
  (all optional; no repository is the project's own; a run's number is its id, from its
  page's /actions/runs/<id>).
- **Soundscape Lab** (from + or Settings → Notifications) — a button for every sound a soundscape
  makes, with what each means, and example sequences of everyday work to play through it;
  Explore is for listening, Build for tuning or writing one (level meters, a rules check).
  The agent opens it with pin_to_pinboard, type soundscape-lab, parameters
  {"soundscape": "@juggler/core/orrery", "scenario": "single-turn", "mode": "explore"|"build"}
  (all optional).

An HTML file is shown as its rendered page wherever a file is displayed, in a sandboxed
frame with a Source button — so the agent can show a report or mock-up by writing an
HTML file and pinning it. Markdown and HTML pins switch to the source with a toolbar
button; SVG previews fit the view and zoom by pinch, Ctrl/⌘-scroll or buttons. Rendered
markdown, replies included, shows LaTeX math ($…$, $$…$$, \\(…\\), \\[…\\]) as formulas.

### Help guide topics

- first-message — asking for something: the first message and what the agent does
- approvals — approving, refusing or always allowing what the agent does
- stop-and-steer — stopping a turn, pausing, steering while it works
- context — the context meter, compacting and clearing
- conversations — running several conversations at once
- strategies — how much the agent may do without asking
- models — choosing the model for a conversation
- threads — sub-threads for side tasks
- pinboard — the Pinboard and its pins
- web-preview — a dev server's page live in a pin, from any device
- workspaces — worktrees, copies, groups and subfolders
- attachments — pasting screenshots and dropping in files
- branching — branching a conversation from any message
- transcript — transcript detail: Detailed, Grouped and Quiet
- instruction-files — AGENTS.md and teaching the agent the project
- memory — project facts the agent remembers
- fast-tests — test commands that run one test, not the whole suite
- skills — Agent Skills
- background-tasks — long commands in the background; the Running tasks pin
- model-tiers — cheap, standard and advanced models for side work
- hand-off — carrying a task into a fresh conversation
- permissions — Don't Ask Again and saved permissions
- slash-commands — the / menu
- custom-commands — saving a prompt as a command of your own
- mcp — connecting MCP servers
- providers — signing in to more model providers
- hooks — rules around tool calls
- extensions — adding and managing extensions
- shortcuts — every keyboard shortcut, and what Enter and Escape do
- troubleshooting — fixing a problem: no answer, stuck, slow, asking too often, wrong result
- whats-new — highlights of what Juggler can do, some new and some easy to miss
- storage — where Juggler keeps things
- logs — where the logs are and how to read them

## Tools the agent can use

Availability depends on enabled extensions, and the strategy may withhold some.
Juggler Core provides:

- **read**, **write**, **edit** (exact-string replacement), **glob**, **grep** (RE2 regex),
  **batch_read** / **batch_grep**.
- **bash** — a fresh shell rooted at the project each call (standing variables go in the
  env files); can run in background. Output too long for the model is saved whole under
  .juggler/ and the cut names the file.
- **Monitor** — a background command whose output lines stream in as events.
- **TaskOutput** / **TaskStop** (alias KillShell) — read or stop a background task.
- **query_code** — JavaScript over a read-only view of the code; only its result enters context.
- **run_code** — a JavaScript program that calls the conversation's tools, each approved
  as if made directly; only its result and a list of changes enter context.
- **WebFetch** — a URL as markdown, or with a prompt a sub-agent's answer about it.
- **WebSearch** — via the services on in Settings → Web search (DuckDuckGo by default;
  others once given a key or URL), falling over to the next when one rate-limits.
- **Explore** / **Research** — sub-agents investigating the codebase (read-only) or the
  web, returning only findings.
- **create_thread** — a self-contained sub-task in a thread the user can open and steer.
- **new_conversation** — an independent peer conversation in its own tab. Settings →
  Sub-agents chooses what it takes from the opener: model (inherited by default), strategy
  (the default strategy unless set to inherit, so YOLO is not carried over), and prompt,
  permissions and skills (copied unless turned off).
- **todo** (checklist), **plan** (approval-gated plan, then tracked; the user may add a
  note when approving), **memory** (durable
  project facts), **skill** (load an Agent Skill), **pin_to_pinboard**.
- **AskUserQuestion** — multiple-choice questions; the user may add a note.
- **define_command** — save a prompt as a custom /name command (user-approved).
- **fresh_context** (Fresh Context, off by default; Settings → Extensions) — the agent
  replaces its context with a note to itself and carries on in the same conversation;
  before each call it is told its context size against the window. Undo reverses it.
  Sub-agents never get it.
- **restore_dropped_file** — bring back a dropped file that has left context.

Other built-in extensions add **AboutJuggler** (this manual), **ReadJugglerSource** (the
app's SDK and example-extension source), and MCP server tools plus **McpRestartServer**.

## Strategies

- **Default** — general-purpose coding-assistant behaviour.
- **Auto-approve** — a cheap model (or the Decision model, if set in Settings → Models)
  approves routine calls it is sure are safe, so you are asked only about risky ones.
  Review level (balanced, relaxed, custom) is a Juggler Core setting in Settings → Extensions.
- **Read-only** — anything that may change files is refused.
- **YOLO** — auto-approves every tool use. At your own risk.
- **Commit message (sub-agent)** — hidden; the Git pin's Auto-generate run.
- **Chat** (Chat extension) — plain conversation with web search only, no project access.

Switch with the strategy switcher (Shift+Tab opens its menu; press again while holding to
step through, and let go to switch).

## Approvals

A call that needs permission shows a card: **Yes** (this call), **Yes + Don't Ask Again
for <pattern>** (also saves the pattern, e.g. "make *", at the scope the tool suggests,
which for every built-in tool is this conversation; the pencil edits it), and **No** (refuses this and every call waiting with it, and stops the turn).
The permissions button under the message box ("Edits on" / "Edits off") lists saved
patterns and allowed folders, adds patterns for all conversations and toggles file edits.
To stop being asked, switch to **Auto-approve** or **YOLO**; the card offers both after
repeated approvals, and switching also decides calls already waiting.

## Slash commands

Type "/" in the composer. Built in: **/new**, **/duplicate**, **/clear**, **/compact**
(fold older turns into a summary thread, keeping the share set by Settings → Conversations
→ Keep recent conversation; **/compact all** folds everything), **/handoff** (summarise
into a new conversation), **/thread**, **/export** (HTML page), **/commands** (manage
custom commands), **/init** (draft an AGENTS.md), **/doctor** (check configuration,
providers, MCP servers and instruction files; the agent offers fixes and changes nothing
you have not agreed to), **/shell**, **/preview <port> [page]** (a Web preview pin).
Juggler MCP adds **/mcp** (list servers;
/mcp start, stop, restart, reload or logs <name>).

**Run a command yourself** with "!" ("! npm test" = "/shell npm test"): posted as a bash
call with no approval and no model call; the model sees it with your next message. During
a turn it waits for the next boundary. Stop it from its properties panel.

**Queued messages** — sent while a turn runs, they wait; each can be moved back to the
(empty) message box or removed.

**Custom commands** — a markdown file of YAML frontmatter over a prompt template,
hot-reloaded. "$1".."$9" are arguments, "$ARGUMENTS" all of them, "$$" a dollar. Run
modes: send, insert as a draft, or run in a sub-thread (optionally with its own strategy
or model). Create by typing an unknown name, with /commands, or by asking the assistant.
Files live in ~/.juggler/commands/ or <project>/.juggler/commands/; project shadows user,
neither overrides a built-in.

## Agent Skills

The open Agent Skills standard (agentskills.io): a folder with SKILL.md (YAML frontmatter
plus markdown) and optional scripts/, references/, assets/. Only names and descriptions
are listed; the skill tool loads a body when a task matches. Discovered at
<project>/.juggler/skills/<name>/SKILL.md, <project>/.agents/skills/..., ~/.juggler/skills/...
and ~/.agents/skills/... (the .agents paths are cross-agent aliases). Skill files are read
with the ordinary tools under normal approval. A skill with disable-model-invocation: true
is yours to start by typing $name; the model is not shown it.

## Hooks

Hooks apply whatever the strategy: beforeTool (deny, ask you, or add a note), afterTool
(note on the result), beforeFinish (hold the agent one more turn, once per run). The
built-in Second look hook makes runs revisit uncertain decisions; it is off by default
(Settings → Extensions). No-code hook files are markdown in ~/.juggler/hooks/ (user scope
only) with frontmatter: description, event, and optional tool, runs, input/result
patterns, isError, verdict (deny or ask), repeat. A hook file can never allow a call.
Extensions can add code hooks. Deny beats ask beats allow, and ask overrides even YOLO.
A call's properties show which hooks acted on it.

## Workspaces

A workspace is where a conversation's tools run; every project is one. Providers:

- **Group** — only organises conversations in the project; it sets defaults for its new ones.
- **Git Worktree** — another branch in its own tree. Ports, databases and the machine are
  shared, and the first build is a full one.
- **Scratch Copy** — a throwaway copy (git or not, minus .gitignored files). Applying
  back copies whole files and refuses any the project changed since.
- **Subfolder** — work in one folder of a monorepo; nothing created or removed.

Create one with "New workspace or group". Several conversations can share one and it can
outlive them. They sit in a box in the tab strip (a dot means uncommitted work, + adds a
conversation). Selecting the box opens its panel: path, state and ways to finish. A worktree can
commit, land in or merge into its base branch, or close keeping the worktree and branch on disk,
or close deleting them; a Scratch Copy can apply back, or close keeping or discarding the copy; a Group's
Ungroup and a Subfolder's Close the workspace return its conversations to the project.
Every other way of closing bins them (the Bin restores them). Drag a tab to another box to move a conversation. Providers are extension
files (workspaces/*-workspace-provider.js, no rebuild); every workspace is a tree on the
machine the server runs on.

## Keyboard shortcuts

Listed in Settings → Keyboard shortcuts, where every binding can be changed (click a command's
keys, then press the new ones in the dialog that opens; a key another command has can be taken
from it; the dialog also removes a binding or restores the original, and Reset all restores
every one), along with what Enter and Escape do. Bindings belong to the computer, not the project: in
the desktop app a change reaches every window on that computer (a window showing another
computer's sessions shows them read-only), and a browser keeps its own. Keys the operating
system takes (⌘Q, Alt+F4) and plain typing keys are refused; Shift+Escape (Pause) is fixed.
Every pinboard item type also has an Open command there (Open Git, Open Terminal...), which
shows that pin or adds it: Git (⇧⌘G / Ctrl+Shift+G), Project files (⇧⌘E / Ctrl+Shift+E) and
Terminal (Ctrl+\` on every platform) ship with keys, every other type unbound. This tool sees
only the shipped bindings, not one user's changes. Shipped bindings for this platform:

{{KEYBOARD_SHORTCUTS}}

## Model providers

**Anthropic (API)**, **Anthropic (Claude Code CLI)**, **OpenAI ChatGPT**, **OpenAI Codex
(ChatGPT plan)**, **Google Gemini**, **GitHub Copilot**, **Mistral AI**, **Moonshot Kimi**,
**DeepSeek**, **Z.AI GLM**, **OpenRouter**, **OpenCode Zen**, **Requesty** (with its monthly
spend and limit), **Straitly**, **Hugging Face** (its Inference Providers router; the key
can come from HF_TOKEN), **ACP Agents** (external
Agent Client Protocol agents; Settings → ACP agents; an agent's permission requests are put to
you in the conversation, and declined when nobody can be asked; each agent can have session options, such as its model, which "Load
options" reads from the agent; the picker lists each agent, then the models it was last seen to
offer, with their reasoning levels, once Load options or a conversation has run it),
**Ollama (local)**, **LM Studio
(local)**, **llama.cpp (local)**, **LocalAI (local)**, and **Jev (TypeSafe)** — a decision
model for yes/no, choice and score questions, not chat. Plus any number of **custom
endpoints** (OpenAI-compatible gateways, tenants, regions, local servers), each its own
provider. Settings → Providers → Add account adds accounts (many providers take several)
and offers logins, CLIs and local servers found on this machine. Keys are stored locally.

### Model tiers

Settings → Models sets the default and **cheap** model; Settings → Sub-agents the
**standard** and **advanced** models. create_thread, new_conversation and a custom
command's 'model:' line may name a tier (cheap, standard, advanced, default). On Automatic:

- **Cheap** — the provider's small line (Claude Haiku on Anthropic), else the default model's
  provider's; a provider that bills nothing per token (a local one) reuses its own model.
- **Standard** — the conversation's own model, but a premium line steps down to the
  vendor's everyday one (Claude Fable → newest Opus, GPT Astra → newest Sol),
  at its default thinking level.
- **Advanced** — the conversation's own model.

A tier you set is used as set while its provider is available; otherwise Automatic
stands in and you or the agent are told. **Let agents choose a model** (Settings →
Sub-agents): Off; **Cheap and standard models** (default — unless you set them, neither
costs more than a model you chose); or **Any model**. Commands you write are not held to it.

## Configuration and data locations

Per-user state in ~/.juggler on macOS and Windows; on Linux ~/.config/juggler
($XDG_CONFIG_HOME/juggler when set), with the cache in ~/.cache/juggler. Paths below say
~/.juggler. All of it is durable and worth copying to a new machine, except cache/:
settings.json; accounts.json (accounts and custom endpoints, no secrets); credentials.json
(API keys, owner-only); default-model.json; mcp.json; mcp-trust.json (project MCP servers
you trusted); acp-trust.json (project ACP agents you trusted); mcp-oauth.json (MCP sign-ins,
owner-only); env.json; env-approvals.json;
workspace.json (desktop windows and theme); extensions/, commands/, hooks/, skills/; and
cache/ (regenerable, safe to delete). JUGGLER_CONFIG_DIR moves it, JUGGLER_LOG_DIR the
logs. Newer versions open what older ones saved; an older one keeps what it doesn't
understand or refuses a project changed incompatibly (docs/compatibility.md).

Per-project files in <project>/.juggler: commands/, skills/, env.json, mcp.json, acp.json
and worktree-setup are meant to be committed; the rest (MEMORY.md, env.local.json, config,
session, conversations, trash, bash output, scratch copies) is local. Juggler does not
gitignore the folder. Dropped files too large or not text go to <project>/.juggler-drops/
(self-gitignored, safe to delete). Settings → Project files → "Keep project state outside
the project" moves local state to a per-user folder (see docs/config-directory.md) the
next time the project opens; JUGGLER_STATE_DIR names that folder and forces it on.

### Environment variables

Every command (foreground, background, Monitor, Python) gets variables from three JSON files of
names to values, later winning:

- ~/.juggler/env.json — yours, every project.
- <project>/.juggler/env.json — the project's, committed; applies only once you approve
  its exact contents in the Environment pin, and asks again after any change.
- <project>/.juggler/env.local.json — yours, this project; the place for secrets. Juggler
  writes it owner-only and adds it to .git/info/exclude (not one you create by hand).

Values are not expanded; edits apply to the next command. MCP servers and providers with
their own shell (such as the Claude Code CLI) do not get them whole.

**MCP servers** live in mcp.json (global or project; Settings → MCP servers writes either).
A local server gets Juggler's startup environment plus its entry's "env". An entry's url,
headers, args and env values may name a variable as \${NAME} (or \${NAME:-fallback}), read at
each start from Juggler's environment plus the files above, so a project's token belongs in
env.local.json; an unset one stops the server with an error naming it. A remote (http)
server that asks for a sign-in waits, marked sign-in required, until you press Sign in on
its row: the browser opens the provider's page and the sign-in is kept per server address
(Sign out forgets it). From another device, paste the address the page ended on into the
sign-in dialog. A server from a project's mcp.json, local or remote, does nothing until
trusted there, and asks again when its command, address or headers change (not a token's
value). An edited entry restarts that server at the next MCP call.

**ACP agents** live in acp.json (global or project; Settings → ACP agents writes either). An
agent from a project's acp.json, including one named like a global agent, which it replaces,
is not run until trusted on its row, and asks again when its command, args, env or session
options change.

## Extensions

Built in: Juggler Core (@juggler/core), Juggler MCP (@juggler/mcp), Chat (@juggler/chat),
Web Search Services (@juggler/search-backends), GitHub (@juggler/github — the GitHub pin)
and About Juggler (@juggler/about — turning it off removes this tool). User extensions go in ~/.juggler/extensions/. Settings →
Extensions toggles each extension and capability and edits their settings.

### Writing an extension

No source checkout is needed; the binary has an "ext" subcommand:

- "juggler ext init <name>" — scaffold an extension that loads unedited ("--soundscape"
  for one providing only a soundscape, from the kit's starter).
- "juggler ext validate <path>" — the app's admission check, plus that every glob matches.
- "juggler ext link <path>" — symlink into ~/.juggler/extensions/; saves hot-reload.
- "juggler ext add github.com/owner/repo" — git-clone a published extension.

An extension is a folder with a juggler.extension.json manifest and capability files
named by type suffix, matched by the manifest's globs:

- context-items/*-context-item.js — tools ("juggler/context-item")
- strategies/*-strategy-type.js — loop policies ("juggler/strategy-type")
- commands/*-command-type.js — slash commands ("juggler/command-type")
- cards/*-card.js — sidebar info tiles ("juggler/info-card-type")
- pins/*-pin.js — Pinboard tabs ("juggler/pinboard-item-type"; a pins/*-pin.meta.js lets the agent pin one)
- viewers/*-file-viewer.js — how a file type is shown ("juggler/file-viewer")
- workspaces/*-workspace-provider.js — places to work ("juggler/workspace-provider")
- hooks/*-hook.js — hooks ("juggler/hook-type")
- search-backends/*-backend.js — WebSearch services ("juggler/search-backend")
- sounds/*-soundscape.js — the voices of ambient activity sounds ("juggler/soundscape";
  engineApi ^1.9.0; tune one in the Soundscape Lab)

Each is a default-exported class extending its SDK base, with a static MANIFEST. An
extension may also add one system-prompt module and declare "settings" (read at runtime
with extensionConfigResolve from "juggler/ops"). Manifest: id, name, version and provides
are required, engineApi recommended (checked against web/sdk/version.js); unknown keys
are an error:

    {
      "id": "@you/word-count",
      "name": "Word Count",
      "version": "1.0.0",
      "engineApi": "^1.0.0",
      "provides": { "contextItems": ["context-items/*-context-item.js"] }
    }

A tool needs getToolDefinitions(), execute() (return RAW data) and getSummary(). The most
common mistake is reading outcome.foo instead of outcome.result.foo — execute()'s return
value is outcome.result:

    import ContextItem from 'juggler/context-item';

    class WordCountContextItem extends ContextItem {
      static MANIFEST = { id: 'word-count', name: 'Word Count', version: '1.0.0',
        description: 'Count words in a text string' };

      static getToolDefinitions() {
        return [{
          name: 'word_count',
          category: 'read',
          description: 'Count words in a text string',
          input_schema: { type: 'object',
            properties: { text: { type: 'string', description: 'Text to count' } },
            required: ['text'] }
        }];
      }

      async execute(params) {
        return { count: params.text.split(/\\s+/).filter(Boolean).length };
      }

      getSummary(outcome) {
        if (!outcome.success) return { summary: outcome.error, success: false };
        return { summary: outcome.result.count + ' words', success: true };
      }
    }

    export default WordCountContextItem;

For the exact API, call ReadJugglerSource with a path under sdk/ or extensions/ (offline):
sdk/context-item.js, sdk/strategy-type.js and sdk/command-type.js open with a quickstart
and method reference; extensions/juggler-core/context-items/read-file-context-item.js
shows validation and status UI, write-file-context-item.js an approval gate; for a
workspace provider, sdk/workspace-provider.js and
extensions/juggler-core/workspaces/git-worktree-workspace-provider.js; for a soundscape,
sdk/soundscape.js and extensions/juggler-core/sounds/orrery-soundscape.js. The running app
also serves them at /sdk/... and /extensions/....

## Updates and connectivity

Juggler reaches the network for LLM requests (straight from the server's machine to the
provider you chose; Juggler does not proxy them), WebFetch/WebSearch, hosts enabled
extensions declare, and the update check. All follow Settings → Connectivity → Outbound
proxy: System (default; HTTPS_PROXY, HTTP_PROXY, NO_PROXY, then the OS proxy), Direct, or
Manual. Loopback always goes direct. These variables come from Juggler's own environment
at server start, not env.json (on macOS a Dock-launched app skips the shell profile: use
launchctl setenv or start from a terminal):

- **SSL_CERT_FILE** / **SSL_CERT_DIR** — trust a proxy's CA. On macOS and Windows either
  one REPLACES the system store (Keychain or Windows-store CAs stop counting), so include
  the public roots for connections bypassing the proxy;
  GODEBUG=x509sslcertoverrideplatform=0 ignores both there.
- **JUGGLER_CODEX_BASE_URL** — replaces the Codex endpoint for every Codex request; an
  unusable value is an error, never a fallback.

docs/network.md covers TLS-intercepting and credential-injecting proxies.

**Reaching Juggler from another device.** The server accepts only this machine until LAN
access is turned on (sessions page, Settings → Connectivity, juggler server lan on, or
juggler serve --lan). Every other device — on the LAN, through a reverse proxy or a tunnel
— pairs once before it can use the server, one of three ways. With a pairing password set
(Pairing password under New devices, on the server's machine, or juggler server
password set|clear|status|resume), the pairing page asks for it first; it never crosses
the network (SPAKE2+), wrong guesses are limited, and after 100 that paired nothing
password pairing pauses until the owner turns it back on there. Use a password used
nowhere else: on plain-HTTP LAN someone who can alter traffic could capture it as it is
typed. Changing it keeps devices already paired unless "Also remove the devices paired
with the old password" is ticked. It can ask to connect: the
pairing page's Ask to connect (the desktop app asks by itself) shows a two-digit number,
and the request appears at the top of Connectivity on the server's machine and on every device
already paired with it, where typing that number lets it in (juggler server approve
<number> does the same in a terminal, and juggler server requests lists who is asking).
Or it can use a code: Pair a device, under New devices, shows a one-time code
and the QR to scan, good for five minutes (juggler server pair prints one too), and does
the same on a device already paired. Who can connect, in Settings → Connectivity and on the
sessions page, lists the paired devices to rename or remove (or juggler server devices),
with Remove stranded devices for those last used at an IP address this machine no longer
has (they go by themselves after 30 days unused), and Decline all when several ask at once.
The address list leads with the machine's own name, juggler-<computer>.local, once the
server has checked it answers; a device paired at an IP address moves onto that name by
itself when it can reach it, so its pairing survives an IP change. Phones that can't
resolve .local names (Android 11 and older) stay on the IP: a DHCP reservation on your
router keeps that address fixed.
With Tailscale, tailscale serve --bg 3939 (the Tailscale row's Publish runs it) lets the owner's own
Tailscale devices in at the machine's ts.net address without pairing; everyone else pairs.
On a home network where every device is trusted, Allow… under New devices → Without
pairing (or juggler server lan open, which asks to type open unless
--yes) lets any device on this machine's own subnet in as the owner, after a warning; it
is never saved, ends when LAN access is switched off or the server stops, shows a warning
band while open, and never lets in callers through a tunnel, the tailnet or a proxy that
says it forwards (a router forwarding a port from the internet, or a container on this
machine, it cannot tell apart). Those it lets in can't pair devices or approve requests
from the pairing pages, but act as the owner, so they could still add a way back: check
Who can connect after closing it. On your own devices, Tailscale is the
address that never changes. The desktop app's
Change server also lists Juggler servers on your Tailscale network, under On your
tailnet, probing peers only while that list is open.
The desktop app pairs once per server, for all its windows, and sends its credential only
to a server that proves it is the machine it paired with. LAN access is plain HTTP. When
macOS blocks Juggler from the local network, Connectivity says so and how to allow it
(System Settings → Privacy & Security → Local Network).
SECURITY.md has the full rules.

## Troubleshooting

- **Logs** — not in ~/.juggler; on this platform they are written to
  {{LOG_LOCATION}}. docs/logging.md covers reading them and reporting issues.
- **Reset the cache** — deleting ~/.juggler/cache/ (on Linux ~/.cache/juggler) is safe.
- **Where the tokens go** — click the context meter in the conversation footer: it splits
  the request by source (tools, MCP servers, instructions, what the provider adds, the
  conversation), and an MCP server's row opens its settings. Before the first request it
  shows an estimated start cost.
- **A conversation is slow to open or save** — a very large one (many MB) is; the footer
  says so and offers Hand off, which continues in a fresh conversation (compacting keeps
  the turns in the document).
- **A tool seems missing** — check Settings → Extensions and the strategy.
- **A variable is missing in commands** — open the Environment pin: the project's
  env.json may await approval, or a file may not be valid JSON.

## Settings

Tabs: Language, Providers, Models, Conversations, Sub-agents, Connectivity, Web search,
Extensions, Slash commands, Skills, MCP servers, ACP agents, Appearance, Notifications,
Keyboard shortcuts, Project files, Logs, Updates.

## Source code and documentation

Open source at https://github.com/juggler-ai/juggler; paths below are repo-relative
(e.g. https://github.com/juggler-ai/juggler/blob/develop/docs/extension_guide.md).

- **Extensions** — docs/extension_tutorial.md, docs/extension_guide.md (manifest,
  capabilities, settings, trust), examples/extensions/ (Apache-2.0). SDK base classes in
  web/sdk/: context-item.js, strategy-type.js, command-type.js, info-card-type.js,
  pinboard-item-type.js, file-viewer.js, workspace-provider.js, hook-type.js,
  search-backend.js, soundscape.js; built-in extensions in web/extensions/ (both via
  ReadJugglerSource). docs/writing-a-soundscape.md walks through a soundscape.
- **Configuration** — docs/config-directory.md, docs/project-env.md, docs/network.md.
- **Features** — docs/custom-commands.md, docs/hooks.md, docs/memory.md,
  docs/context-window.md, docs/mcp.md.
- **Running** — docs/compatibility.md, docs/logging.md, docs/headless-linux.md,
  docs/distribution.md, docs/sandboxing.md (the nono sandbox), docs/translating.md;
  README.md covers building from source.
- **Licensing** — CONTRIBUTING.md, LICENSING.md (core AGPL-3.0; web/sdk/ and
  web/extensions/ Apache-2.0).

https://juggler.studio has the current overview; for the newest details defer to the
source, the running app and the official docs.`;

export default CORPUS;
