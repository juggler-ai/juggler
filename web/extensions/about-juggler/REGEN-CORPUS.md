<!--
  ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
  ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
SPDX-License-Identifier: Apache-2.0
-->

# Regenerating `corpus.js`

`corpus.js` in this folder is the reference manual the **AboutJuggler** tool
returns when a user asks about Juggler itself. It is **generated from repo
source, not hand-maintained** — so when Juggler's tools, shortcuts, commands,
providers, or config layout change, regenerate it instead of patching prose.

Hand this whole file to an LLM (Juggler itself, ideally) with access to the
`juggler/` source tree. It should read the source-of-truth files below, then
rewrite `corpus.js` so every factual section matches what the code actually
declares today.

## Hard rules

1. **Ground every claim in the source files listed below.** If the source does
   not support a statement, cut it — never invent behaviour, telemetry claims,
   provider names, or shortcuts.
2. **Only `corpus.js` changes.** Keep it a single ES module that
   `export default`s one markdown string, with the existing Apache-2.0 header.
3. **No backtick characters inside the string.** The corpus is a JS template
   literal, so backticks would break it. Use plain text or single quotes for
   paths and commands (e.g. write ~/.juggler/credentials.json, not a code span).
   For a multi-line code sample, use a 4-space-indented block (markdown renders
   it as code) rather than a triple-backtick fence, and never use a JS template
   literal inside the sample. Any backslash the rendered markdown must show
   (e.g. a regex like /\s+/) has to be DOUBLED in this source (write /\\s+/), or
   the template literal will swallow it.
   Preserve the two placeholder tokens verbatim — `{{KEYBOARD_SHORTCUTS}}` and
   `{{LOG_LOCATION}}`. The tool substitutes these at call time with text rendered
   for the live session's platform. Do NOT hard-code a keyboard-shortcut table or
   a single platform's log path into the base — the base is generic and
   cross-platform; platform-specifics are injected. (Shortcuts with no modifier,
   like Shift+Tab for the strategy switcher, are platform-neutral and may be
   named in prose.)
4. **Keep it sensibly sized** — a scannable manual (roughly 150–280 lines of
   markdown), not an exhaustive dump. Prefer the user-facing shape of a feature
   over implementation detail. The one deliberate exception to "user-facing
   shape over detail" is the "Writing an extension" quickstart (the ext CLI, a
   minimal manifest, and a minimal context-item example): keep it, because it is
   the only extension-authoring content that works for a user who has just the
   app and no repo checkout.
5. **Audience is the model at runtime**, answering an end user. Factual and
   terse; no marketing.

## Source-of-truth files (read these, then write the sections)

Paths are relative to the `juggler/` repo root.

- **What Juggler is / core concepts** — `README.md` (the product one-liner and
  the TL;DR bullets: GUI, session-as-tree/Yjs, visibility, plugins, local+remote).
- **Tools** — `web/extensions/juggler-core/context-items/*-context-item.js`. Each
  file's `getToolDefinitions()` returns the tool `name` + `description`; the
  `MANIFEST.id` is the capability id. List the user-facing tools (skip internal
  items that expose no tool, e.g. `file-content`, `system-prompt`, `dropped-file`).
  Cross-check tool names against the alias map in
  `web/js/services/tool-generator.js`.
  **Two kinds of file declare a tool, and a grep for `getToolDefinitions` finds
  only the first.** Sub-agent tools (`Explore`, `Research`) extend
  `SubagentContextItem` and declare themselves through a `static SUBAGENT`
  descriptor instead, taking the tool name from `MANIFEST.name`. Enumerate the
  directory and account for every file, rather than matching on one method name —
  that is exactly how `Explore`, `Research`, `skill`, `new_conversation` and
  `pin_to_pinboard` all came to be missing from the manual at once.
- **Strategies** — `web/extensions/juggler-core/strategies/*-strategy-type.js`
  (each declares `id`, `name`, `description`). Not every file in that directory
  is a strategy — `auto-approve-reviewer.js` is a helper of one.
- **Approvals** — the card's buttons are built in `web/js/services/approval-options.js`
  (Yes, one "Don't Ask Again" per suggestion, No). The scope a "Don't Ask Again" saves is
  in `getApprovalSuggestions` (`juggler-core/context-items/execute-context-item.js`).
  The strategy hint is in `web/js/services/approval-hint.js`, and the permissions
  popup is in `web/js/components/permission-controls.js`. Describe what each
  button does and how long it lasts, not how it is stored.
- **Slash commands** — `web/extensions/juggler-core/commands/*-command-type.js`
  (each declares `id` and a `description`).
- **Workspaces** — a workspace is the place a conversation's tools run in. The
  user-facing shape is: the providers in
  `web/extensions/juggler-core/workspaces/*-workspace-provider.js` (each
  `static MANIFEST` gives `id`, `name`, `description` and a `recommendations`
  block written for exactly this purpose), the boxes in the tab strip
  (`web/js/components/workspace-box-header.js`), and the panel a selected box
  opens (`web/js/components/workspace-panel.js`, whose header comment states
  what belongs to the box and what belongs to the tab). Describe binding
  (several conversations to one workspace), the per-box `+`, moving a
  conversation with "Use a different workspace…", and finishing a workspace.
  Say where workspaces come from, because users go looking for a hardcoded list
  and find the wrong one: providers are extension-declared
  (`provides.workspaceProviders` in a manifest — no rebuild), while where
  operations run is the server's (`cmd/juggler/workspace/`): every workspace is
  a tree on the machine the server runs on.
  Do NOT describe the provisioning state machine or the rebinding internals.
- **Agent Skills** — `cmd/juggler/core/skills.go:19-38` documents the
  format and the four discovery roots (project and user scope, each with a
  `.juggler` native path and a `.agents` cross-agent alias). The `skill` tool
  loads one body on demand; the list is metadata only.
- **Help guide topics** (the "### Help guide topics" list under Pinboard) — one
  line per topic, "- <id> — <what it covers>", every id from `allTopics` in
  `lib/help-topics.js` and no other; the model passes the id to pin_to_pinboard.
  `unit:help-links` fails when the list and the topics differ.
- **Keyboard shortcuts** — do NOT transcribe these into the base. The tool
  generates the table live from `SHORTCUT_DEFS` in
  `web/js/services/key-shortcut-manager.js` and drops it in at the
  `{{KEYBOARD_SHORTCUTS}}` token, formatted per platform. Just keep the token and
  the surrounding sentence noting bindings are customisable.
- **Log location** — do NOT transcribe. The tool injects the platform's real log
  directory (mirrored from `internal/logpaths/logpaths.go`) at the
  `{{LOG_LOCATION}}` token. If those Go paths change, update the `logLocationFor`
  table in `context-items/about-juggler-context-item.js`, not the base corpus.
- **Model providers** — the directories under `cmd/juggler/providers/`. **Do not
  infer the list from directory names.** A user-facing provider is one whose
  package sets a `DisplayName`, and that string is the name to print — grep
  `DisplayName:` across `cmd/juggler/providers/*/*.go` (skipping `_test.go`) and
  use what it says. The packages carrying no `DisplayName` are shared
  infrastructure and must not be listed as providers: `openaibase`, `provider`,
  `utils`, `audit` (cross-provider catalog checks, no production code) and
  `streamidle` (a timeout setting). The one exception is `customprovider`, which
  has no fixed `DisplayName` because it is the user's own named endpoints — any
  number of gateways, tenants, regions or local servers, each appearing as its
  own provider (`customprovider/config.go:5-20`). Mention that capability; do not
  invent a name for it.
- **Model tiers** — the doc comments of `cheapModelFor`, `tierModelFor` and
  `agentChoiceRefusal` in `cmd/juggler/server/model_policy.go`; the vendor
  lines a standard tier steps down between are `vendorStepDowns` in
  `cmd/juggler/providers/provider/model_family.go`. The Settings labels come
  from `web/js/components/settings/models-tab.js` and `subagents-tab.js`, and a command's `model:`
  from `docs/custom-commands.md`. Say what each tier is on Automatic and what
  the default agent-choice level allows; do not describe the resolution order.
- **Configuration & data locations** — `docs/config-directory.md` (the
  `~/.juggler` layout, durable-vs-cache split, and that logs live elsewhere);
  `docs/memory.md` for the project-level `.juggler/MEMORY.md`;
  `docs/project-env.md` for the environment variables every command gets — the
  three env files, their merge order, why the project's committed file waits for
  approval, where secrets go, and the Environment pin. config-directory.md does not
  list every file: `custom-providers.json` is durable per-user state
  (`customprovider/config.go:83-90`) and user-scope skills live at
  `<config>/skills/`. Prefer the doc for the shape and the source for the
  inventory.
- **Extensions** — `web/extensions/*/juggler.extension.json` for the built-in
  extension ids/names (@juggler/core, @juggler/mcp, and this @juggler/about);
  `cmd/juggler/server/handlers/extensions.go` for how embedded vs user
  (`~/.juggler/extensions/`) extensions are discovered.
- **Writing an extension (the quickstart section)** — ground it in
  `docs/extension_guide.md`: the `juggler ext init|validate|link|add` CLI
  (`cmd/juggler/app/ext.go` is the implementation), the anatomy (manifest +
  suffix-named capability files), the manifest field table, and the minimal
  context-item example (the WordCount sample). Keep the required/recommended
  manifest fields matching the guide.
  **The capability list is the part that rots: never write a count ("there are
  six capability types") and never copy the list from the previous corpus.**
  Take it from `TYPE_TO_KEY` in `web/js/services/extensions.js` — the map the
  host actually loads by — cross-checked against `provides` in
  `web/extensions/juggler-core/juggler.extension.json` for the glob conventions
  and against the `Provides` struct in `cmd/juggler/extmanifest/extmanifest.go`
  for the manifest key names. `pinboard-item-meta` is a companion file of
  `pinboard-item`, not a capability written on its own. Also keep
  the `outcome.result` gotcha — the guide calls it "the single most common
  mistake." This @juggler/about extension ALSO ships a second tool,
  **ReadJugglerSource** (`context-items/juggler-source-context-item.js`), that
  same-origin-fetches the app-served SDK/example sources; the corpus tells the
  model to use it. If you rename that tool or change the paths it allows (today:
  anything under `sdk/` or `extensions/`), update the corpus prose to match.
- **Source code and deeper documentation** — the corpus ends with a section
  linking the public repo and its docs so the model can dive deeper (especially
  for writing extensions). Keep it grounded: the repo URL is
  `https://github.com/juggler-ai/juggler` (confirm against `git remote -v` and the
  root `README.md`), and every repo-relative path you cite must actually exist —
  the deep-dive targets are `docs/extension_guide.md`, the SDK base classes under
  `web/sdk/`, the example extensions under `web/extensions/`, and the other
  `docs/*.md`. List the base classes and the docs by enumerating those two
  directories rather than from memory — one base class per capability in
  `TYPE_TO_KEY` (including `workspace-provider.js`), and every `docs/*.md` that
  is useful to an end user. Prefer repo-relative paths plus one example
  `blob/<default-branch>` URL over hand-writing a full URL per file (branch
  names drift).
- **Updates/connectivity** — `internal/updatecheck/` confirms the update check;
  keep connectivity claims conservative and true (LLM calls go to the configured
  provider; WebFetch/WebSearch reach requested sites; version check runs). Do not
  assert "no telemetry" unless the source supports it. The proxy modes, the
  certificate variables and `JUGGLER_CODEX_BASE_URL` come from
  `docs/network.md`, cross-checked against `internal/httpx/` and
  `cmd/juggler/providers/openaicodex/baseurl.go`.

## After regenerating

Check the corpus against the source **by counting both sides**, not by reading
the corpus and finding it plausible. Each of these has been wrong before:

| Count in the corpus | Must equal |
|---|---|
| tools | files in `juggler-core/context-items/` that declare a tool (both kinds — see Tools above) |
| strategies | `*-strategy-type.js` in `juggler-core/strategies/` |
| slash commands | `*-command-type.js` in `juggler-core/commands/` |
| model providers | packages under `cmd/juggler/providers/` with a `DisplayName`, plus custom endpoints |
| capability types | entries in `TYPE_TO_KEY`, less `pinboard-item-meta` |
| workspace providers | `*-workspace-provider.js` in `juggler-core/workspaces/` |
| `web/sdk/` files cited | one per capability type |

- Check the help guide too (next section) before setting the stamp.
- Set the "Checked against source:" date in the header comment of `corpus.js`
  to now in UTC (`YYYY-MM-DD HH:MM UTC`, e.g. from `date -u '+%Y-%m-%d %H:%M UTC'`),
  once the counts above all match and the guide is checked. Set it even when
  the check changed nothing else: the stamp records that the whole corpus and
  every guide body were checked, and nothing else in either file shows that.
  The time tells a check made after a release from one made earlier the same
  day; a bare `YYYY-MM-DD` is still read.
- Verify the string still parses (no stray backticks; balanced template literal).
- Build the app so the new extension asset is embedded and served — from the
  parent repo run `make build` (per the parent's build convention), or build the
  core standalone if working in the submodule directly.
- Sanity-check by asking a running Juggler a question like "what keyboard
  shortcuts do you have?" and confirming the AboutJuggler tool fires and answers
  from the refreshed corpus.

## The help guide

The Help pin (`pins/help-pin.js`) shows a page per topic, and each page's text
is a markdown body in `lib/help-topic-bodies.js`. The guide is written for
people, the corpus for the model; the same release review checks both, and
the stamp above covers both. Unlike the corpus, the guide is **not
regenerated**: each body is reviewed where it stands, and only the sentences
the source contradicts change.

### Rules for the bodies

1. **Every claim matches the code as it stands**: control labels, Settings
   tabs and their rows, menu items, shortcuts, file locations, and how each
   feature behaves. Use the label the UI shows, from its `t()` or
   `markForTranslation()` source string. Never claim more privacy than the code
   delivers, and never "no telemetry".
2. **The corpus is not a source.** It points at what to check; a body whose
   only support is the corpus is unchecked.
3. **The same characters as the corpus.** Bodies are template literals: no
   backtick characters (paths and commands are plain text, a code sample a
   4-space-indented block), a backslash the page shows is doubled, and a
   literal `${` is written `\${`.
4. **The shape** (`lib/help-topics.js` documents it): a body opens with what
   you would use the feature for, then the how. A `### More` heading starts the
   part for someone who has tried the feature. Actions are `juggler:` markdown
   links (`lib/help-topics.js` lists the kinds); keep each pointing at a real
   Settings tab, pin, command, anchor or topic, which `_tests/help-links-test.js`
   checks. HTML comments are notes for authors, which the pin does not show.
5. **The voice** is plain and second person, for people who may not be
   programmers: short sentences, no questions, no exclamation marks, no
   marketing adjectives, no "really", "simply" or "finally". Roughly 80–250
   words a topic.
6. **Paths differ by platform.** The config folder is ~/.juggler on macOS and
   Windows but ~/.config/juggler on Linux (`internal/userpaths`); logs live in
   the platform log folder (`internal/logpaths`). Say so wherever a body names
   one.
7. **English only.** Bodies are data, not messages: never wrap them in `t()` or
   `markForTranslation()`, so the extractor never collects them.

### What's new

The `whats-new` body is the one page revised, not just checked, at every
release. Before the other topics, read `CHANGELOG.md`'s `[Unreleased]` section
and the last few releases, and rewrite the list by hand:

- **Curate, don't copy.** It is a list of highlights a user would want to
  hear about, not the latest entries: keep an older item while it is still
  worth knowing, and drop one that has become ordinary. Fixes and internal
  changes never go in.
- **Short and scannable**: about a dozen items, a bold lead and one sentence
  each, under a few headings.
- **No version numbers or dates.** The page is read for a whole release cycle;
  "new" is relative.
- **Link each item** to the topic that covers it, or the Settings tab, pin or
  command it names, where there is one.
- The rules above apply as to any body.

### Where to check each topic

The catalogue (`web/js/services/guidance/feature-catalogue.js`) names each
feature's topic; `unit:help-pin` fails when a topic it names has no body, or a
body names no topic. For each body, read the source the corpus section on the
same subject lists above, plus:

| Topic | Check against |
|---|---|
| first-message, stop-and-steer | `web/js/services/enter-key.js`, `escape-behaviour.js`; `components/conversation-footer.js` (Pause, Stop, Resume); `components/conversation-area-rendering.js` (Queued) |
| approvals, permissions | `services/approval-options.js`, `services/approval-hint.js`, `components/permission-controls.js`, `model/conversation-tool-actions.js` (where a rule is saved) |
| context, hand-off | `components/token-display.js`; the compact, clear and handoff commands; `components/settings/conversations-tab.js` |
| conversations, branching | `components/conversation-bar.js` (tab menu, Bin), `components/properties-panel.js` (Fork, Rewind) |
| strategies, models, model-tiers | the strategy files; `services/strategy-switcher.js`, `services/model-cycler.js`; `components/settings/models-tab.js`, `subagents-tab.js`; `cmd/juggler/server/model_policy.go` |
| threads, background-tasks | `juggler-core/context-items/thread-context-item.js`, the thread command; `juggler-core/pins/tasks-pin.js` |
| pinboard, workspaces, attachments | `components/pinboard-rail.js`, `pinboard-add-picker.js`; the workspace providers; `components/composer-attachments.js`, `cmd/juggler/core/drops.go` |
| web-preview | `juggler-core/pins/web-preview-pin.js` and its `.meta.js`, `lib/web-preview.js`, `commands/preview-command-type.js`; `services/link-guard.js`, `pins/tasks-pin.js` (the port buttons); `cmd/juggler/server/preview.go`, `cmd/juggler/ops/listen_ports.go` |
| instruction-files, fast-tests | `internal/instructionfiles/`, `web/js/model/conversation-seeder.js`, `web/js/services/instruction-files.js` (which files, when they are read, that a conversation keeps its snapshot) |
| memory, skills | `juggler-core/context-items/memory-context-item.js`, `pins/memory-pin.js`; `cmd/juggler/core/skills.go`, `components/settings/skills-tab.js` |
| slash-commands, custom-commands | the command files; `docs/custom-commands.md`, `cmd/juggler/core/user_commands.go` |
| mcp, providers, hooks, extensions | `components/config-tab.js`, `settings/subprocess-tabs.js`; `settings/providers-tab.js`, `account-add-panel.js`, `cmd/juggler/providers/builtin/builtin.go`; `docs/hooks.md`, `cmd/juggler/core/user_hooks.go`; `components/plugin-catalog.js`, `cmd/juggler/app/ext.go` |
| troubleshooting | every topic it links to, read again: it repeats their claims in brief |
| whats-new | `CHANGELOG.md`, revised first (see [What's new](#whats-new)); then each item against the source of the topic it links to, or the control it names |
| shortcuts, storage, logs | `components/settings/shortcuts-tab.js`; `docs/config-directory.md`, `internal/userpaths`, `internal/projectpaths`; `docs/logging.md`, `components/settings/logs-tab.js` |

A topic the catalogue adds later gets a row here when it gets a body.
