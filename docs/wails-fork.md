# The Wails fork

Juggler's desktop shell and hidden engine webview are built on
[Wails v3](https://github.com/wailsapp/wails). It builds against a fork,
[`juggler-ai/wails`](https://github.com/juggler-ai/wails), checked out as the
submodule `3rdparty/wails` and wired in by a `replace` in `go.mod`. The fork is
upstream `master` plus a short stack of local patches on the branch
`juggler-changes`. Each patch is written to be offered upstream, and each is
dropped once upstream carries it.

This page is the ledger of those patches and the procedure for rebasing them.

## Patch ledger

As of the rebase onto upstream `719048480` (v3.2.0-nightly.20261216 + 370),
2026-12-24; the Upstream column was last checked on 2026-12-24.
The stack is listed in order, oldest first. "Used by" names the code here that
needs the patch, so you can see what breaks if a patch is dropped or upstream's
version of it lands with a different API.

| # | Patch (subject) | Purpose | Files (under `v3/`) | Upstream | Used by | Drop when merged? |
|---|---|---|---|---|---|---|
| 1 | `feat(application): add MacWebviewPreferences.KeepRunningWhenHidden` | Keep a never-shown macOS WKWebView running instead of suspended; WebKit still throttles it as a hidden page | `pkg/application/webview_window_darwin.go`, `webview_window_options.go` | Proposal [WEP #5920](https://github.com/wailsapp/wails/pull/5920), open, awaiting review. The fork's `feat/keep-running-when-hidden` has the upstream-ready implementation (rows 1 and 2, on current `master`), whose comments and messages are corrected to what was measured: the policy keeps a never-shown WebView running instead of suspended, but WebKit still throttles it as a hidden page. The patches here predate that correction. That branch also leaves out patch 2's `chromium.Show()` at controller creation, so a hidden window's controller stays hidden, and in efficiency mode, until its first navigation completes. No implementation PR yet | `cmd/juggler/app/engine_lifecycle.go`, `window_testpool.go` | Yes. Adapt the call sites if the merged API differs |
| 2 | `feat(windows): keep WebView2 alive when hidden via KeepRunningWhenHidden` | Windows counterpart of #1: hidden WebView2 isn't suspended | `pkg/application/webview_window_options.go`, `webview_window_windows.go`; `fluid_window_platform.go` records the option as a WebView2 setting, which upstream's `TestEveryPlatformOptionIsDecidedOn` requires of every window option | Same proposal as #1 | `cmd/juggler/app/engine_lifecycle.go`, `window_testpool.go` | Yes, as #1 |
| 3 | `feat(windows): render every message dialog with a themed TaskDialog` | Every message dialog, not only a question with custom buttons, is a themed task dialog with the title as its heading and standard buttons and icons by type | `pkg/application/dialogs_windows.go`, `dialogs_taskdialog.go`, `dialogs_taskdialog_test.go` | Proposal [WEP #5922](https://github.com/wailsapp/wails/pull/5922), open, awaiting review. Upstream's [#6308](https://github.com/wailsapp/wails/pull/6308) added TaskDialog for question dialogs with custom buttons; this patch extends that path. The patch is the fork's `feat/windows-themed-taskdialog`: a standard Yes/No question can't be dismissed with Escape or the close box (as with `MB_YESNO`), and an `E_INVALIDARG` failure is logged as an error. A maintainer will review it after the v3.1.0 release, and noted that loading ComCtl v6 in an activation context needs no manifest | Every Windows message dialog (no API) | Yes |
| 4 | `fix(linux): apply the window title to frameless windows` | Taskbars and window switchers can name frameless windows | `pkg/application/linux_cgo.go`, `linux_cgo_gtk3.go`, `linux_purego.go`, `linux_purego_gtk3_generated.go`, `linux_purego_gtk_test.go` | [PR #5960](https://github.com/wailsapp/wails/pull/5960), open; the patch is the PR branch's version, purego halves included: the regenerated GTK3 file that the PR's "Linux purego parity" check requires, the same fix in the purego GTK4 backend, and that backend's title test, which pinned the old no-op. Upstream since titles frameless FluidUI (`NativeContent`) windows only; the patch titles every frameless window, which covers that case, and its test keeps upstream's FluidUI case | The frameless app window on Linux | Yes |
| 5 | `fix(v3): open a file chooser when a dialog accepts files and directories` | An open dialog that accepts both files and folders can still select files on Linux and Windows | `pkg/application/dialogs.go`, `dialogs_test.go`, `dialogs_android.go`, `dialogs_ios.go`, `dialogs_windows.go`, `linux_gtk4_shared.go`, `linux_cgo_gtk3.go` | Issue [#6355](https://github.com/wailsapp/wails/issues/6355) asks whether upstream accepts the behaviour change (a dialog passing only `CanChooseDirectories(true)` stops being a folder picker on Linux and Windows). A maintainer asked for a WEP before a fix can merge: [WEP #6746](https://github.com/wailsapp/wails/pull/6746), draft, covering the rule, the platforms and the `CanChooseFiles(false)` migration; the implementation PR follows its acceptance. The fork's `fix/file-directory-dialog` predates the patch here: it still adds a `v3/UNRELEASED_CHANGELOG.md` line | `cmd/juggler-app/control.go` (the open-path dialog) | Yes |
| 6 | `feat(v3): add WebviewWindow.SetEnableFileDrop` | Turn native file drop on and off at runtime, leaving HTML5 drag-and-drop to the page when off; `IsFileDropEnabled` reads it back | `pkg/application/webview_window.go`, `webview_window_{darwin,linux,windows,android,ios}.go`, `application_server.go`, `linux_cgo.c`, `linux_cgo_gtk3.go`, `webview_window_filedrop_test.go`; upstream's headless tests (`headless_mocks_test.go`, `headless_ipc_misc_test.go`, `headless_mgr_app_test.go`, `headless_window_messages_test.go`, `headless_window_ops_test.go`) give `MockWindow` the method and open the windows they drop files on with `EnableFileDrop` | Proposal [WEP #6354](https://github.com/wailsapp/wails/pull/6354), open, awaiting review. Implementation on the fork's `feat/set-enable-file-drop`, which predates the patch here: it still adds a `v3/UNRELEASED_CHANGELOG.md` line. The patch does not build with `-tags purego` on macOS (see below) | `cmd/juggler-app/app_state.go` | Yes. Adapt the call site if the merged API differs |
| 7 | `feat(v3): add Options.EphemeralWebviewStorage` | Webviews keep no website data on disk: non-persistent store (macOS, Linux), InPrivate (Windows) | `pkg/application/application_options.go` (+test), `linux_cgo.{c,go,h}`, `linux_cgo_gtk3.go`, `webview_window_darwin.go`, `webview_window_windows.go`, `internal/webview2/pkg/edge/chromium.go`, `ICoreWebView2Environment10.go` (+test); at the fork root, `docs/mpress/content/reference/application.md` | Proposal [WEP #6353](https://github.com/wailsapp/wails/pull/6353), open, awaiting review. Implementation on the fork's `feat/ephemeral-webview-storage`, which predates the patch here: it still adds a `v3/UNRELEASED_CHANGELOG.md` line. Keeps its own `edge/` binding: upstream's [#6309](https://github.com/wailsapp/wails/pull/6309) fixed the inherited slots in `pkg/webview2`, but that package is imported by nothing, passes the HWND by pointer and queries the interface on `ICoreWebView2` | `cmd/juggler/app/window_testpool.go` | Yes |
| 8 | `fix(v3,windows): apply frameless window decorations at creation` | A frameless window shown during WebView2 setup, before it is registered, still gets its DWM border, shadow and rounded corners: they are applied once at creation, not only on `WM_ACTIVATE`, whose first instance is lost. A window made fullscreen during setup keeps the decorations `fullscreen()` removed | `pkg/application/webview_window_windows.go` | [PR #6347](https://github.com/wailsapp/wails/pull/6347), open, approved (2026-11-03); rebased onto `master` on 2026-12-24 to rerun the CI that blocked the merge (its run of 2026-11-26, on an older base, failed `parity`, the macOS Go tests and `v3 Build Results`). The fullscreen guard answers a CodeRabbit finding on that rebase, after the approval. Upstream's handling of a window closed while WebView2 starts still registers the window only after setup, so the patch is still needed | The frameless app window on Windows (`revealInitialWindowWhenReady` in `cmd/juggler-app/startup_diag.go` shows it during setup) | Yes |
| 9 | `fix(v3/updater): back up and remove bundles with read-only directories` | The swap helper's backup of a bundle that contains a read-only directory no longer fails (exit code 12): directories are copied writable and given their source's mode once filled, and the helper removes the trees it creates even when they hold one | `pkg/updater/helper.go`, `helper_unix_test.go` | Not yet offered; ready on the fork's `fix/updater-read-only-bundle-dirs` | Every `app.Updater.Restart` of a `.app` bundle | Yes |
| 10 | `fix(v3/updater): never leave a partially deleted application in place` | The swap helper empties a `.app` slot by renaming the original aside, not by deleting it, so a deletion that stops partway can't leave a hollow bundle. A failed swap relaunches the original only if it is still intact; otherwise it restores the backup, moving the broken copy aside rather than deleting it first | `pkg/updater/helper.go`, `helper_unix.go`, `helper_test.go`, `helper_unix_test.go`, `characterization_test.go` (a restore without a backup leaves the target) | Not yet offered; follows upstream's [#6360](https://github.com/wailsapp/wails/pull/6360). Ready on the fork's `fix/updater-partial-delete`, which carries #10 beneath it | Every `app.Updater.Restart` on macOS and Linux | Yes |
| 11 | `feat(v3/updater): add Config.HelperLogPath` | An application chooses where the swap helper logs, so a failed update is recorded with its own logs; the helper appends and creates the directory | `pkg/updater/config.go`, `updater.go`, `helper.go`, `helper_test.go`, `updater_test.go`, `characterization_test.go` (the stderr fallback needs a directory that cannot be created) | Not yet offered; ready on the fork's `feat/updater-helper-log-path` | An application's `updater.Config` | Yes. Adapt the call site if the merged API differs |
| 12 | `feat(v3): add Options.ShouldQuitLater` | An application decides a request to quit asynchronously. On macOS the request is held open meanwhile (`NSTerminateLater`), so a quit the system sends at log out, restart or shut down waits for the decision, where `ShouldQuit` returning false cancels the log out. While it is held open a further request joins it, and `App.Quit` decides it yes. On Windows and Linux a granted decision runs the same quit `destroy` would. A yes still waits for FluidUI native content to close, as one from `ShouldQuit` does (`nativeContentClosed`): the request is cancelled, and quits again once it has. On Windows, upstream's `quitting` and `askingToQuit` guards stay: `askingToQuit` covers only the synchronous ask, and `quitting` is set once the quit is granted | `pkg/application/quit_decision.go` (+test), `application.go`, `application_options.go`, `application_darwin.go`, `application_darwin_delegate.m`, `application_darwin_purego.go`, `application_windows.go`, `application_linux_shared.go`; at the fork root, `docs/mpress/content/concepts/lifecycle.md` | Not yet offered. The proposal is on the fork's `wep/should-quit-later` and the implementation on `feat/should-quit-later`, both on upstream `69fc9aca7` (2026-11-02), and predating the Windows guards and the native-content wait above; no PR opened yet. Unlike patches 6 and 7, it has its purego half, and builds with `-tags purego` on macOS on that branch | `cmd/juggler/app/window.go` (`serverShouldQuitLater`), `cmd/juggler-app/busy_guard.go` (`shouldQuitLater`) | Yes. Adapt the call sites if the merged API differs |
| 13 | `test(v3): bound the signal handler test's child by the test deadline` | `TestDefaultSignalHandler` gave its child test process a fixed 10s, and the child gave `App.Quit` a fixed 5s; a `-race` child starting on a loaded machine was killed at 10s. The child now gets most of the test binary's remaining deadline as its `-test.timeout`, and the parent's context fires a little later. The assertions are unchanged | `pkg/application/signal_handler_desktop_test.go` | [PR #6552](https://github.com/wailsapp/wails/pull/6552), open, awaiting re-approval; rebased onto `master` on 2026-12-24; fixes a test from upstream's [#6098](https://github.com/wailsapp/wails/pull/6098) | `make test-wails-patches`, which runs it beside the rest of the suite | Yes |
| 14 | `fix(v3/runtime): arm window drag only from a mousedown in that window` | A draggable region starts a window drag only from a real `mousedown` in that window, as edge resize already did. Otherwise the runtime reads a held primary button on `mousemove` as a fresh press, so the pointer crossing a window mid-gesture (resizing an overlapping window, say) drags it. On macOS the drag that follows replays the window's last retained mouse-down, which a previous drag's tracking loop leaves uncleared, so the stray drag really moves the window | `internal/runtime/desktop/@wailsio/runtime/src/drag.ts`, `drag.test.js` (one case added to upstream's suite); `internal/assetserver/bundledassets/runtime{,.debug}.js` | Not yet offered | Every desktop window's `--wails-draggable` regions (`web/css/layout/window-chrome.css`) | Yes |
| 15 | `feat(v3): add the nobindings build tag` | An application that calls no Go methods from the frontend can compile method binding out. Binding looks methods up by index (`reflect.Type.Method`), and any such call keeps every exported method of every type the program reaches: the linker can no longer drop the ones nothing calls. Under `-tags nobindings`, `getMethods` binds nothing, and a service that still has methods to bind (counted with `NumMethod`, less the lifecycle interfaces it implements) fails `Bindings.Add` at startup. Services keep their lifecycle and HTTP routes. The binding loop moves unchanged into `bindings_methods.go`. On Linux, with or without the tag, the D-Bus objects (the single-instance handler, the tray's properties and introspection) are exported through godbus method tables, because godbus's `Conn.Export` and `prop.Export` enumerate methods the same way; `dbusProperties` reimplements `prop.Properties` for the tray, `Callback` aside | `pkg/application/bindings.go`, `bindings_methods.go`, `bindings_nobindings.go` (+test); `bindings_test.go` and `bindings_panic_internal_test.go` gain `//go:build !nobindings`; upstream's tests that bind methods (`headless_ipc_calls_test.go`, `headless_mgr_app_test.go`, and `marshal_json_test.go`'s setup) call `skipWithoutMethodBindings` (`bindings_methods_internal_test.go`); `single_instance_linux.go`, `systemtray_linux.go`, `systemtray_linux_props.go`, `systemtray_linux_update_test.go` | Not yet offered | `BUILD_TAGS` in `mk/build-flags.mk`, which every build passes; with it and `docs/genai-fork.md`'s change, the server's linker prunes uncalled methods again | Yes |
| 16 | `fix(v3/macos): let a window shown without Show() close` | `windowShouldClose:` ignores a close only while the window is ordered out (`!isVisible && !isMiniaturized`, `windowIgnoresCloseRequest`), not while its `Hidden` option is set. A window created hidden and ordered in natively, without `Show()`, otherwise refuses its close button and Cmd+W, and emits nothing. A `Hide()` still leaves the window ordered out, so #4389 stays fixed, and a minimised window is still asked | `pkg/application/webview_window_darwin.{h,m}`, `webview_window_darwin_purego.go`, `webview_window_close_darwin.go`, `webview_window_close_darwin_purego.go`, `close_request_darwin_test.go`, `close_request_darwin_purego_test.go`, `testdata/close_request/` | [PR #6674](https://github.com/wailsapp/wails/pull/6674), open, awaiting review; the patch is the PR branch's version (`fix/macos-close-window-shown-without-show`), rebased onto `master` on 2026-12-24, whose tests pass there, the purego one under `-tags purego`. Its predicate sits beside upstream's `windowDropsEscapeCommand` from [#6359](https://github.com/wailsapp/wails/pull/6359), which began as a patch here | `cmd/juggler-app/window_spaces_darwin.go` (`showWindowOnSpace` orders restored windows in without `Show()`) | Yes |
| 17 | `test(v3): wait for the ctrl+k binding before restoring the application` | Upstream's `TestProcessKeyBindingRunsOffTheCallersThread` (from the FluidUI port) left the goroutine running its ctrl+k binding unawaited; that goroutine reads `globalApplication`, which the test's cleanup restores, so `-race` reported the two racing (about 1 run in 300). The test now waits for that binding too | `pkg/application/key_binding_manager_add_test.go` | Not yet offered | `make test-wails-patches`, which runs the test under `-race` | Yes |

Upstream generates its v3 release notes from the merged PRs at release time
(its `AGENTS.md`, "Changelog ownership"), and has no `v3/UNRELEASED_CHANGELOG.md`
any more. A PR describes its change in its title. The patches here, and their
upstream PR branches, add no changelog line; the older implementation branches
named in the table that still add one to that file need it removed before
they are offered.

To refresh the Upstream column, run
`gh pr list -R wailsapp/wails --author <you> --state all`. Then match each PR's
head branch against the fork's branches. The submodule's `origin` fetches only
`master` and `juggler-changes`, so a plain `git fetch` leaves every other
`origin/<branch>` stale: read the branch tips with `git ls-remote origin` and
fetch the ones you compare by name.

## What tests the patches

The fork is its own Go module, so none of this repo's `./...` patterns reach
it, and lint skips `3rdparty/`. **`make test-wails-patches`** runs the fork's
own tests for the packages the patches touch. These are `WAILS_PATCH_PKGS` in
the `Makefile`, plus `pkg/w32` and `internal/webview2/pkg/edge` on Windows. On
other hosts it also vets the patched packages for `windows/amd64`, so a patch
that breaks the Windows build fails on any OS. It then tests and vets
`pkg/application` again under `-tags $(BUILD_TAGS)`, the tags Juggler builds
with, where patch 15's `nobindings` half compiles. `make test` includes the
target, and CI runs it on Linux, macOS and Windows.

Keep the list in step with the Files column: a patch that touches a new package
adds that package to `WAILS_PATCH_PKGS`, and a package no patch touches any
more leaves it, with upstream's CI trusted for its tests.

Builds compile only the default GTK4 backend on Linux. The `linux_cgo_gtk3.go`
halves of patches 4, 5, 6 and 7 compile only with `-tags gtk3`, which upstream's
CI builds but ours does not.

Nor do builds here use upstream's opt-in CGO-free backends (`-tags purego`, or
`WAILS_PUREGO=1`), and the patches were written against the CGo ones. On
macOS, patch 6 stops the purego backend compiling: its `macosWebviewWindow`
lacks `setEnableFileDrop`. Patches 1 and 7 compile there but do not take
effect. On Linux, the purego GTK4 backend shares `linux_gtk4_shared.go` (so
patch 5 reaches it) but has its own window code, which patch 7 does not
touch; patch 6 reaches it through `webview_window_linux.go`, but toggles its
own `enableDND`/`disableDND`, which were not written to be called repeatedly. Its GTK3 backend is generated from `linux_cgo_gtk3.go` by
`internal/puregogen`, which needs the GTK3 and WebKitGTK headers, and upstream's
CI fails when the generated file is stale; it has not been regenerated for
patches 5, 6 and 7. Each of these patches needs its purego half before it is
offered upstream. Patch 4 has both of its purego halves.

Windows has no GTK headers, so on this platform run the generator and the
purego tests in a container. The "Linux purego parity" job in the fork's
`.github/workflows/linux-purego-v3.yml` names the image, packages and Go
version; mount a `git archive` of the branch rather than a worktree, and set
`GOFLAGS=-buildvcs=false`.

## The bundled runtime

`/wails/runtime.js` is served from `cmd/juggler/webui/wails_runtime.js`, a
copy of the fork's committed bundle
`v3/internal/assetserver/bundledassets/runtime.js`. The `wails-runtime-embed`
step of every build makes that copy. Upstream's CI requires a PR's committed
bundle to equal a clean rebuild of its TypeScript, so `master` is consistent.
The bundle can only go stale through a change made here, and the step **fails
the build** when it can show that it has:

- the runtime source has uncommitted changes but the bundle doesn't;
- a commit to the runtime source (tests excluded) is newer than the last commit
  to the bundle;
- the bundle is missing (the submodule isn't checked out).

To fix it, run **`make wails-runtime-build`**. It runs `npm ci` and then the
same `scripts/build-embedded.mjs` commands as the fork's
`task runtime:build:assets`. Commit the regenerated bundle in the fork.
Patch 14 touches the runtime source, and carries its rebuilt bundle.

The runtime's TypeScript has its own vitest suite, which
`make test-wails-patches` does not run: after changing the runtime source, run
`npx vitest run` in `internal/runtime/desktop/@wailsio/runtime`.

## Rebasing onto upstream

Work inside `3rdparty/wails`.

1. **Get full history.** The submodule is cloned at depth 1. Run
   `git fetch --unshallow origin` once, then add upstream and fetch it:
   `git remote add upstream https://github.com/wailsapp/wails.git` and
   `git fetch upstream master --tags`.
2. **Find what upstream already has.** Run
   `git cherry -v upstream/master juggler-changes`. A line marked `-` is a
   patch upstream already carries: drop it in the rebase, and drop its row
   here. An upstream fix may also make a patch redundant without being
   identical to it, so read upstream's log for the files in the ledger:
   `git log upstream/master --not juggler-changes -- <files>`.
3. **Rebase on a new branch.** Run
   `git switch -c juggler-changes-rebase-<date> juggler-changes`, then
   `git rebase upstream/master`.
   - A patch adds no changelog line of its own: upstream writes its release
     notes from merged PRs.
   - For a real conflict, keep the patch upstream-ready: upstream's commit
     style, one concern per commit, and nothing specific to this project.
   - Upstream may also have changed a code path a patch relies on without
     conflicting with it. Before trusting a clean rebase, compare the patch's
     result with upstream's new code (`git diff upstream/master HEAD -- <file>`).
4. **Point this repo at it.** Set the `require github.com/wailsapp/wails/v3`
   version in `go.mod` to upstream's nearest tag (`git describe --tags
   upstream/master`). The `replace` makes the version a label, but it should
   say what's in the tree. Run `go mod tidy`; a fork dependency bump comes
   through here.
5. **Test.** Run `make test-wails-patches`, then `make test`. A stale-bundle
   failure from `wails-runtime-embed` means running `make wails-runtime-build`
   and committing the result in the fork.
6. **Update this ledger:** subjects, files, upstream status, and the "As of"
   line.
7. **Publish.** Pushing anything is a deliberate, reviewed step:
   - Push the new branch to the fork.
   - Before moving `juggler-changes`, tag its current tip
     (`git tag pin/<date> origin/juggler-changes && git push origin pin/<date>`).
     The rebase makes that tip unreachable, and older checkouts of this repo
     fetch their pinned SHA at depth 1, which GitHub only promises for
     reachable commits.
   - Then `git push --force-with-lease origin juggler-changes-rebase-<date>:juggler-changes`.
   - Commit the submodule pointer together with `go.mod` here.
   - Where a patch has an open upstream PR, force-push its rebased commit to
     that PR's branch as well. Where the PR branch has moved on in review (a
     fix the patch here lacks), take the PR's version into the stack, not the
     other way round.
