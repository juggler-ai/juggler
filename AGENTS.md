# Juggler

## Build / Test / Lint / Dev

```bash
make build          # Lint + build Go binaries (bin/juggler, bin/juggler-app, bin/juggler-test)
make test           # All tests (unit + integration + browser); RUN='<name>' runs one
make go-build       # Build Go binaries only (skip linting)
make test-full      # Lint + tests. Run before opening a PR.
make lint           # All linters (Go + JS + CSS) — the only way to lint everything
make fix            # Auto-fix what the linters can (gofmt, eslint/stylelint --fix); then re-lint
make dev            # Build and run server
make build-windows  # Cross-compile bin/windows/*.exe (pure-Go, no cgo)
```

`make test-full` (lint, build and every test) **must** pass before any task is
complete; iterate with `make test RUN='<name>'`. `make test` already builds
everything it tests, so don't `make build` to verify a change. Once the tests
pass on a fix or feature the user will want to run, finish with `make build`
without being asked: a running app notices the rebuilt binary and offers a
Relaunch button, so rebuilding under it is safe. Skip it when nothing in the
app changed (docs, tests only).

### Run them in the foreground

They are ordinary commands that take a few minutes (`make test` is typically
3–6). Run the bare command with a timeout long enough to cover it — 20 minutes
— and wait for it to finish.

**Never** start a build or test run as a background task, poll it, watch it
with a monitor, wait on its pid, or loop until the process exits. It gains nothing: you get the identical
output several turns later, having spent those turns guessing an interval —
too short burns turns, too long stalls the task, and "wait for the process to
disappear" wedges on the first thing that outlives it. If a run genuinely
exceeds the timeout, that is a hang worth reporting, not a reason to relaunch
it detached.

**Never pipe them through `tail`, `head`, `grep` or `tee`, redirect them to a
file and read it back, or append `|| true`.** The output is already the summary (see Tests below), and `tail` is the worst choice of the
lot: a failure is written top-down, so truncating to the tail keeps the summary
line you already had and cuts the assertion that says what broke.

## Linting

- **`make lint` and `make lint-files` are the only sanctioned ways to lint.**
  Never invoke `golangci-lint`, `go vet`, `gofmt`, `eslint`, or `stylelint`
  directly — every config, flag, ignore pattern, and pinned tool version lives
  in the `Makefile` / `scripts/lint-files`, and a hand-rolled invocation
  silently diverges from what CI enforces.
- To lint specific files (routed by extension to the same linters):
  ```bash
  make lint-files FILES="cmd/juggler/worker/foo.go web/js/bar.js"
  ```
- **Before fixing lint failures by hand, run `make fix`** — it applies every
  auto-fix the linters can (gofmt, `golangci-lint --fix`, `eslint --fix`,
  `stylelint --fix`) using the same configs and globs as `make lint`, then tells
  you to re-lint. It never fixes type errors (lint-types), dead code
  (lint-deadcode), or missing imports in the docs' JavaScript examples
  (lint-docs) — those still need a human. `make fix` and `make fix-files`
  are the only sanctioned ways to auto-fix; don't run `gofmt -w`, `eslint --fix`,
  or `stylelint --fix` directly (same drift reason as lint). Per-file:
  ```bash
  make fix-files FILES="cmd/juggler/worker/foo.go web/css/bar.css"
  ```

## Tests

- `make test` runs the whole suite (Go unit + integration + browser) without
  `-v`, so its output already is the summary: one `ok <pkg> <time>` line per
  passing package, and on failure only the failing tests' own output. Each layer
  announces itself, the first failing layer stops the run — so a failure is the
  last thing on screen — and a `✗` line under it names the layer. The same text
  is teed to `bin/test*.log` purely for afterwards; the log and the terminal
  hold the same thing, so there is nothing to tail or grep.
- **To run one specific test, pass `RUN='<regex>'`** — a `go test -run` pattern
  matched against test-function names. It also turns on `-v` so you see that
  test's own output, and silences the packages that hold no matching test (which
  under `-v` would otherwise announce themselves and bury the one you asked
  for). This is the sanctioned way to iterate on a single test;
  **don't run `node`, the browser harness, or `go test` by hand** — the target
  builds the right binary, sets the flags CI uses, and tees the log for you.
  ```bash
  make test RUN='TestDiffView'            # one test, whichever layer it's in
  make test RUN='TestDiffView/collapsed'  # one subtest
  make test-go RUN='TestWorker'           # restrict to the fast unit layer
  ```
- Browser tests launch `bin/juggler-testsrv --assets-from-disk`, serving the
  local `web/` tree. That is the test-capable server `make test` builds beside
  the app (`make test-build` on its own), stamped `-test` so a server a suite
  spawned says so when it talks to the update endpoint; `bin/juggler` stays the
  app you launch. Once it exists, web-only edits don't need a rebuild — rerun
  `make test RUN='<name>'` (Go builds are incremental, so this is cheap).
  Rebuild only for Go / embedded-asset / build-file changes.
- Browser-test lanes share one offscreen pool window. They do not reliably paint
  on every platform and mode, so a test must not await `requestAnimationFrame`
  or a post-layout `ResizeObserver` delivery; exercise a synchronous seam
  instead. Lane viewport
  width also varies by platform and may cross the 36rem phone breakpoint, so
  geometry that depends on a breakpoint belongs in an explicitly sized iframe.
- rAF delivery in a lane is platform-split: frames arrive on Windows (WebView2)
  and on macOS, whose test servers keep their pages visible to WebKit so they
  run on the performance cores, but never on Linux (WebKitGTK) or on macOS
  under `JUGGLER_TEST_BACKGROUND_POOL=1`, the efficiency-core stress mode — so
  product code deferred through `requestAnimationFrame` goes unexercised in
  some runs. Test such behaviour by calling the deferred function directly.
- The pool is `JUGGLER_TEST_WINDOWS` subprocesses x `JUGGLER_TEST_IFRAMES` lanes,
  and the lanes inside one subprocess share a single content process — one JS
  heap, one main thread. Raising iframes while dropping windows to 1 serialises
  the suite onto that thread and produces cascades of arbitrary timeouts.
- **A lane is an iframe, and the lanes in one window share a single session
  history.** A `pushState` or `back()` in any lane traverses that joint history
  and delivers the `popstate` to whichever lane's entry it popped — so one lane
  closing a menu could dismiss the overlay another lane had just opened. Nothing
  in a lane may touch `window.history` casually: the overlay Back-button
  sentinel (`popup-manager.js`) stands down unless the app owns the history
  (`window.top === window`), and the two suites that test it switch it on for
  their own duration via `__setBackIntegrationForTests` while stubbing the
  History API. **A test must never traverse the real one**, however carefully it
  balances its own entries: a sibling lane loading its next test page puts an
  entry on top of the shared stack, so the `back()` lands on the sibling — which
  is sent back a document — and this lane is delivered no `popstate` at all. A
  stub answering with a `popstate` of its own, in a later task, reproduces
  everything a real traversal was there to show.
- **Model limits go stale silently. `TestCatalogDrift` is how you find out.**
  Providers publish new models and retire old ones constantly, and a wrong
  context window has no symptom — the model works and merely compacts far
  sooner than it needed to. The audit compares what each provider serves right
  now against what the built-in catalogs say, using whatever keys you have
  configured, and names the providers it had to skip:
  ```bash
  JUGGLER_MODELS_AUDIT=1 make test-go RUN='TestCatalogDrift'
  ```
  It is opt-in (one network call per provider) and skipped in `make test`. Run
  it after any vendor announcement, and before a release. The no-network half,
  `TestCatalogInvariants`, runs every time and checks every catalogued model for
  limits that cannot be right.
- **A model picked on the user's behalf is named by family, not id**
  (`CheapModels` / `DefaultModels` / `StepDowns`, resolved by
  `provider.ResolveModelHints`), so a new version is picked up without an
  edit. Unset, the standard and advanced tiers are the asking conversation's
  own model, except that standard steps a premium line down to its vendor's
  everyday one (`provider.StepDown`) — never to anything dearer.
  What can still fall behind — a family renamed, a model named outright — is
  checked by `TestTierHintsPickNewestCatalogued` (every run, against the
  catalogs), by `TestCatalogDrift` (live lists), and by `make models-sync`,
  which writes no snapshot until `TestModelTiersAgainstModelsDev`,
  `TestThinkingLevelsAgainstModelsDev` (the hand-kept reasoning-level sets)
  and `TestImageInputAgainstModelsDev` (the rules deciding which models are
  withheld images) pass against the catalogue it fetched.
- Suite timings are load-sensitive. A browser test that fails in a full run and
  passes alone is not a regression in the code it asserts on — re-run the exact
  subtest in isolation before investigating it. It is not automatically "just
  load" either: that shape has twice turned out to be a real harness fault that
  only a busy machine reaches.
- **Every wait in a test rides the per-test deadline** (`budgetFor` /
  `deadlineFor` in `web/js-tests/utilities/test-deadline.js`), never a bare
  nominal timeout of its own. A number chosen when a lane had the pool to itself
  measures the pool rather than the code once nine lanes share a machine.
  `unit:test-budget` asserts this contract; add a case to it when you add a wait.
- A wait whose expiry does not itself fail the test — one that answers a dialog
  or a prompt something else is blocked on — must record why it gave up. Silence
  there turns a missed deadline into a hang that gets reported much later,
  against whatever was in flight at the time.

## Git commits

- Commit messages: **one line, minimal, past tense**
  (e.g. `Fixed cross-conversation cancel leak`).

## Changelog

- Add entries under `[Unreleased]` in `CHANGELOG.md` as you make user-facing
  changes; release tooling rolls that section into a dated version section when
  a release is cut.
- **Each release is a single flat list of changes** — no `Added`/`Changed`/
  `Fixed` subsection headers.
- **Entries are terse one-liners**: ~12 words, the user-visible headline only.
  Match the length of the existing entries.

## Conventions

- **`docs/` is published user-facing docs only.** Assistant plans, notes, and
  scratch go in `scratch/` (git-ignored); promote to `docs/` only when it's for
  users.
- Refer to code locations as `file_path:line_number`.

## Architecture

Two binaries, not one:

- **`cmd/juggler` — the server.** Headless terminal process doing all the work:
  HTTP/WebSocket server, session store, and the hidden engine WebView (backend
  JS — tool execution, prompt building). Strictly windowless in production
  (macOS accessory app, `Mac.ActivationPolicy: Accessory`). Never create a
  visible window in the server's production path.
- **`cmd/juggler-app` — the desktop app** (`bin/Juggler.app`). One long-lived
  process owning many visible windows, each a pure viewer pointed at a server
  over HTTP/WebSocket. Connects to a running server (`--url`) or
  spawns/discovers a local one.

Key invariants:

- **Engine is the single place tools execute**, but the **worker decides when**.
  The worker observes the doc and commands the engine per tool-action
  (`evaluate-tool` / `execute-tool` / `cancel-tool`); the engine has no reactive
  tool reducer. State is pushed ahead of each command on one ordered mailbox.
- **Durable state lives in the Go worker's Yjs doc** (source of truth); the
  engine carries no decision state. When two pieces of Yjs state must co-vary,
  maintain it in a reactive observer, not in click handlers.
- **Window geometry is per-project session state**, stored server-side in the
  session and exposed at `GET/PUT /api/session/window-state`.
- **Sub-threads reach the LLM by two dispatch paths** that share no code, so a
  change to one proves nothing about the other. Both are described at
  `tryReconcile` (`thread_reducer.go`); test both.
- A `ReadinessCheck` must fail open on an unanswerable probe — otherwise a
  disabled provider can never run the turn that would re-enable it. (How that
  lands on `Available` vs `Credentialed`: `ProviderStatus`, `provider_status.go`.)

## Web UI

- **CSS has a contract: `web/css/README.md`.** Layers, which file owns a rule,
  token rules, and what an extension may style. Read it before adding CSS —
  `make lint` enforces most of it.
- **The view is `web/js/components/`, plus `web/js/app.js`, which assembles
  it. Nothing else in `web/js/` imports a component** (lint enforces it). Code
  below the view asks for UI through a port (`services/ui-port.js`,
  `services/settings-launcher.js`) or a method on the element it was handed.
  `web/js/lib/` is a pure leaf, shared with the diff worker.
- **Every UI preference goes through `web/js/services/prefs.js`** — never
  localStorage directly (lint enforces it). A setting the server itself reads
  (proxy, update mode) is a `settings.json` field instead. Pick the realm by who
  the value belongs to; the realm decides who shares it, and a
  wrong choice means one client changes it for others:
  | Realm | Shared by | For |
  |---|---|---|
  | `Device` | one origin (one port) | per-device view state (scroll positions) |
  | `Window` | one desktop window of a project | geometry: column widths, panels |
  | `Project` | every window of a project | what a project's windows agree on |
  | `Machine` | every desktop window on this computer; a remote viewer keeps its own | hardware and screen: sound, notifications, keys, diff layout |
  | `User` | **every client, remote ones included** | facts about the person (tips seen) |

  If a phone viewing remotely should not be able to change it for the desktop,
  it is not `User`. The full rules are in the module header.
- **Guidance — tips, hints, "you might want to…" — lives in
  `web/js/services/guidance/` and nowhere else.** A new hint is one entry in
  `nudge-catalogue.js` (its header is the how-to); feature code only reports
  what happened at a choke point (`recordUsage`, `reportFact`) and never shows,
  hides or retires a hint itself. `TestGuidanceStaysCentral` enforces it.
- **Event feeds are not interchangeable** — `onLLMStatusChange` and
  `conversation:changed` answer different questions. Which to use, and why
  handlers on the latter stay read-only and unbatched: `session.js`.
- **An automatic scroll may never increase `|scrollTop|`** (distance from the
  end) in the column-reverse `#message-list`; auto-selection can land on a
  non-tail row and yank the view backwards. The column's reader anchor
  (`ColumnScroll`, `conversation-area-scroll.js`)
  reads "content changed size" as evidence of drift — which a streaming turn
  satisfies — and its `scrollTo` cancels an in-flight smooth scroll, so any new
  programmatic scroll calls `beginProgrammaticScroll()` first and targets a
  clamped extreme rather than a measured delta, so an interrupted trip still
  converges. Lanes barely paint; test these by calling the guard directly.
- **A "new" conversation is not empty in the doc** — items are seeded with
  standing context items (system prompt, agents files, memory) before the first
  message. Count real history with `isConversationalItemType()`
  (`web/sdk/lib/message.js`), never `items.length === 0`.
- **Text a user reads is translatable; text the model reads is not.** The
  English source is the catalogue key.
  - **UI JavaScript:** `t()` from `web/sdk/lib/i18n.js` (extensions:
    `juggler/i18n`), called where the text is drawn and never at module scope.
    Module tables hold `markForTranslation()`.
  - **Messages:** whole ones, never fragments. Use ICU `plural`/`select` for
    counts and phrase choices, `formatNumber`/`formatList` for numbers and lists,
    `htmlSlots`/`withHtml` for markup.
  - **Go text a user sees:** `msg.New`/`msg.NewError`
    (`cmd/juggler/msg`), sent beside the English and drawn with `serverText()`.
    Errors use `handlers.WriteMessageError`/`WriteErr`.
  - **Model-facing text** (tool descriptions, prompts, tool results) stays
    English and is marked with `markUntranslated()`.
  - **After changing any message:** run `node scripts/i18n extract`. Prove a
    change with an `en-XA` case (`web/js-tests/utilities/pseudo-locale.js`).
  - **Adding a language:** `docs/translating.md`.
- **A user action never waits on the network or on work that grows with the
  data.** A click or key updates what it touched in the same task; anything
  read for it lands later. Two rules make that hold:
  - **Windowing.** Lists, rails and diffs draw only what is in view, through
    `juggler/utils/virtual-list` or `web/sdk/lib/code-lines.js`'s windowing,
    never by building every row. `unit:diff-window` and `unit:review-rail`
    bound the DOM a 20k-line diff or a 5,000-file rail may build.
  - **Latest-wins reads.** A read a newer action supersedes is aborted (its
    signal reaches `fetch`, and the server's `r.Context()` kills the git
    process), not left to finish ahead of the newer one. A selection that is
    still moving reads nothing until it settles. See `pins/git/reader.js`
    (`replace` vs `request`) and `unit:git-history`.
- Transcript render cost is linear in conversation length. A `content-visibility`
  row skip was measured and removed (a constant factor, no change in scaling);
  if long-thread jank returns, the fix that changes the curve is windowing.

## Debugging the viewer

- Viewer JS faults reach `server.log` as
  `[viewer-fault] <source>: <message> conv=<id>` — window errors, unhandled
  rejections, failed Yjs applies, throwing observers. Grep for it first on any
  "the UI froze / stopped updating" report; a release-build viewer has no
  console.
- **A conversation that shows stale or partial state** — look for `yjs-merge`,
  `yjs-apply` and `yjs-resync` faults. Every observer and re-render runs
  synchronously inside `Y.applyUpdate`, so `DocumentSyncManager._applyBatchedUpdates`
  (`web/js/utils/document-sync-manager.js`) catches what a batch throws and asks
  the doc what was lost. A render throw leaves the doc whole (`missing=false`):
  later batches carry on, and a run of three is reported unrecoverable. A batch
  the doc never took (`missing=true`) is fetched again with a `resync-request`,
  once per state vector; a resync that leaves the doc short of the worker's
  state ends recovery and tells the user to reload.
- Liveness proves nothing about the UI: the server's viewer-silence window is
  fed by a bare `setInterval` heartbeat, and the client's stall timer by the
  server's own heartbeat, stamped before parsing. A viewer whose render layer is
  dead keeps both happy. To place a wedge, run `juggler server sessions` — its
  STATE column is each session's `GET /api/health/active`, which needs the
  session's API token, as the machine server polls it (idle = the server is idle
  and the bug is client-side) — then check whether `doc.yjs`
  changed when the user acted (unchanged = the input never reached the server).

## Paths

- **Logs** live in the platform log dir, deliberately OUTSIDE `~/.juggler/`:
  macOS `~/Library/Logs/Juggler/`, Linux `$XDG_STATE_HOME/juggler/logs/`,
  Windows `%LOCALAPPDATA%\Juggler\Logs\`. `JUGGLER_LOG_DIR` overrides the dir
  (tests use it). Layout, rotation, and retention: `docs/logging.md`; code in
  `internal/logpaths` + `internal/jlog`.
- **Config** (`internal/userpaths`): `ConfigDir()` = `~/.juggler` is the single
  source of truth. Durable state (credentials, sessions, extensions) lives
  directly under it; regenerable ephemera under `CacheDir()` =
  `~/.juggler/cache/`. Doc: `docs/config-directory.md`.
- **Project files** (`internal/projectpaths`): `For(project)` gives `Shared`
  (`<project>/.juggler`, for files meant to be committed) and `State` (local
  state). `State` is the same folder unless it lives outside the project
  (`<StateBase>/<slug>`), and it is outside exactly when that folder exists.
  Never build `<project>/.juggler/...` by hand; only `core.PlaceProjectState`
  moves state between the two. `JUGGLER_STATE_DIR` sets the base and turns the
  outside placement on (tests use it).

## Vendored forks

`3rdparty/wails` is a git submodule (`go.mod` `replace` points at it): upstream
Wails v3 plus a stack of local patches on `juggler-changes`. After a fresh
clone: `git submodule update --init --recursive`. `docs/wails-fork.md` is the
patch ledger and the full procedure. In short, to rebase:

1. In the submodule: `git fetch --unshallow origin`, add and fetch `upstream`
   (wailsapp/wails); `git cherry -v upstream/master juggler-changes` — drop the
   `-` patches, upstream has them.
2. `git switch -c juggler-changes-rebase-<date> juggler-changes && git rebase
   upstream/master`. A patch adds no changelog line of its own. Keep every patch upstream-PR-ready — upstream commit style, no
   juggler-specific references.
3. Bump the `require` label in `go.mod` to upstream's nearest tag; `go mod tidy`.
4. `make test-wails-patches` (the fork's tests for the patched packages — no
   `./...` here reaches them), then `make test`. If `wails-runtime-embed` says
   the bundle is stale: `make wails-runtime-build` and commit it in the fork.
5. Update the ledger. Tag the old `juggler-changes` tip before force-pushing
   over it — older checkouts still fetch it by SHA.

`3rdparty/fsnotify` is a plain copy of fsnotify v1.10.1 with two Windows fixes
(`Close` hanging, events dropped on a full buffer), also wired in by a
`replace`. Never edit it except to carry a fix that `docs/fsnotify-fork.md`
records; that page also says when to drop it.

`3rdparty/genai` is a plain copy of Google's genai SDK v1.80.0 without its
test-only replay client, likewise wired in by a `replace`. Update it only by
`docs/genai-fork.md`'s procedure, which also says when to drop it.

`3rdparty/y-crdt` is a plain copy of y-crdt with its struct merging made
linear, which is what keeps loading a large conversation from taking minutes,
likewise wired in by a `replace`. Never edit it except to carry a fix that
`docs/y-crdt-fork.md` records; that page also says when to drop it.
