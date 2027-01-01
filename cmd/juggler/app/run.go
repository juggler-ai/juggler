//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package app is the importable entrypoint for the juggler server binary.
// The public cmd/juggler main is a thin shim over Run(Config{}); a wrapping
// distribution builds its own main that passes a Config carrying its extension
// points (asset overlay, extra routes) and performs its own registrations
// (ops.Register, registry.RegisterProvider) before calling Run. Everything
// else about startup — flags, phases, teardown — is identical between the two.
package app

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/extconfig"
	"juggler/cmd/juggler/gitaskpass"
	"juggler/cmd/juggler/machineserver"
	"juggler/cmd/juggler/mcp"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/parentwatch"
	"juggler/cmd/juggler/providers/accounts"
	"juggler/cmd/juggler/providers/acp"
	"juggler/cmd/juggler/providers/builtin"
	"juggler/cmd/juggler/providers/customprovider"
	"juggler/cmd/juggler/providers/streamidle"
	"juggler/cmd/juggler/server"
	"juggler/internal/enginehost"
	"juggler/internal/srcroot"
	"juggler/internal/webviewenv"
	"juggler/web"
)

// Config carries the optional extension points a wrapping distribution injects
// into the server. The zero value is the stock public binary. Pro-style
// add-ons register through these seams and through the public registries —
// they never edit files in this repository (see the additive-only contract in
// LICENSING.md).
type Config struct {
	// AssetOverlay, if set, is layered over the embedded web assets via
	// web.SetOverlay: lookups prefer the overlay, directory listings merge.
	// Extra extensions placed under extensions/<name>/ in the overlay are
	// discovered exactly like the built-in ones.
	AssetOverlay fs.FS
	// ExtraRoutes, if set, registers additional HTTP routes on the server's
	// router after the built-in ones (see server.Config.ExtraRoutes).
	ExtraRoutes func(r *mux.Router)
	// ExtraMachineRoutes, if set, registers additional routes on the machine
	// server's control API, /api/server, after the built-in ones, with the
	// sessions it supervises lent to them (see machineserver.ExtraRoutes).
	ExtraMachineRoutes machineserver.ExtraRoutes
}

// Run executes the juggler server: CLI dispatch, flag parsing, registrations,
// then the App startup phases, blocking until shutdown. It returns the
// process exit code — the caller owns os.Exit so its own defers run.
func Run(cfg Config) int {
	// Git or ssh, run by one of the git client's network writes, asking the
	// user a question through this binary (gitaskpass). First, so every server
	// binary built on Run answers it, and nothing else starts.
	if gitaskpass.Invoked(os.Args[1:], os.Getenv) {
		return gitaskpass.Main(os.Args[1:], os.Getenv, os.Stdout)
	}

	// `juggler acp-tools` is the MCP server an ACP agent starts to reach
	// Juggler's tools. Its stdout is the protocol, so nothing runs before it.
	if len(os.Args) > 1 && os.Args[1] == acp.ToolsCommand {
		return acp.ServeTools(os.Args[2:], os.Stdin, os.Stdout)
	}
	// `juggler acp-hook` is what a user's agent hook runs; its stdout is the
	// hook's answer.
	if len(os.Args) > 1 && os.Args[1] == acp.HookCommand {
		return acp.RunHook(os.Stdin, os.Stdout, os.Stderr)
	}

	// Install the asset overlay before anything reads web.Files — the machine
	// server (`serve`, below) serves its sessions page from it as a session
	// serves its app.
	if cfg.AssetOverlay != nil {
		web.SetOverlay(cfg.AssetOverlay)
	}

	// Developer CLI: `juggler ext …` is a self-contained tool (scaffold/link/add
	// an extension) that must NOT boot a server. Dispatch it before flag parsing
	// or the banner so it behaves like a plain command-line utility.
	if len(os.Args) > 1 && os.Args[1] == "ext" {
		return runExtCommand(os.Args[2:])
	}

	// `juggler doctor` prints the engine-host probe table (display, node, xvfb,
	// chosen mode) and the doctor checks that need no server, and exits without
	// booting one — the first thing to run when the app won't start. Like `ext`,
	// dispatch it before flag parsing and the banner so it behaves as a plain
	// utility.
	if len(os.Args) > 1 && os.Args[1] == "doctor" {
		return runDoctor(os.Args[2:])
	}

	// `juggler serve` runs the machine server: a project-less supervisor that
	// spawns per-project session children and proxies clients to them. It has
	// its own small flag set and must not boot the engine/webview path, so
	// dispatch it before flag parsing like the other subcommands. A server the
	// desktop app starts inherits a GUI launch's stripped PATH, and its tunnels
	// and session children look tools up on it (cloudflared), so it repairs
	// PATH as a GUI launch does.
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		// Before the PATH probe's login shell, which inherits the environment.
		machineserver.TakeRelaunchHandoff()
		repairPathForServe()
		var notes []string
		if pathRepairReport != "" {
			notes = append(notes, "[path] "+pathRepairReport)
		}
		return machineserver.RunCommand(os.Args[2:], web.Files, machinePeer(), cfg.ExtraMachineRoutes, notes...)
	}

	// `juggler server status|sessions|stop` and `juggler open <project>` are
	// clients of the machine server: they find it through server.json and
	// drive its control API. Neither starts a server.
	if len(os.Args) > 1 && (os.Args[1] == "server" || os.Args[1] == "open") {
		env := machineserver.CLIEnv{Stdin: os.Stdin, Stdout: os.Stdout, Stderr: os.Stderr, OpenBrowser: openInBrowser}
		if os.Args[1] == "server" {
			return machineserver.RunServerCommand(os.Args[2:], env)
		}
		return machineserver.RunOpenCommand(os.Args[2:], env)
	}

	// `juggler run "<prompt>"` runs one prompt to completion and exits with a
	// status. It is a client too: it spawns a session child of its own for the
	// project, runs the prompt there, and stops it (see one_shot.go).
	if len(os.Args) > 1 && os.Args[1] == "run" {
		return runOneShot(os.Args[2:])
	}

	// Determine terminal-vs-icon launch first, before anything writes to stdout.
	// On Windows an icon launch detaches the console Windows allocated for us as
	// a side effect (see launchedFromTerminal), so this must run early.
	hasTerminal := launchedFromTerminal()

	// Every launch takes what a spawner hands a session child (the ingress
	// secret, the API token, the machine server's address and control token)
	// out of its environment before it spawns anything, so no process it starts
	// — the login-shell probe below, node, a tool's shell — inherits them. Only
	// a session child keeps them, and a re-exec of itself (Xvfb, the main-thread
	// watchdog) hands them on explicitly (spawnerEnv.environ).
	taken := takeSpawnerEnv()

	flags, version := parseFlags(hasTerminal)
	if version {
		fmt.Printf("juggler %s (commit: %s, built: %s)\n",
			core.Version, core.Commit, core.BuildDate)
		return 0
	}
	if why := flags.refusal(); why != "" {
		fmt.Fprintln(os.Stderr, why)
		return 2
	}
	spawner, err := taken.keep(flags.sessionChild)
	if err != nil {
		fmt.Fprintf(os.Stderr, "juggler: %v\n", err)
		return 2
	}
	// A machine server spawns its children from the binary at its own path,
	// which a rebuild or an update may since have replaced: such a child
	// leaves before it starts anything, and its server reports the session
	// as needing a relaunch.
	if why := spawner.otherBuild(); why != "" {
		fmt.Fprintf(os.Stderr, "juggler: %s\n", why)
		return machineserver.ExitOtherBuild
	}

	// A GUI launch inherits a stripped PATH that omits everything the user's
	// shell adds (Homebrew, version managers, ~/go/bin, ~/.local/bin, rustup,
	// …). Repair PATH before any child process (bash tool, git, the claude CLI)
	// is spawned so they resolve tools the same way a terminal launch would.
	// No-op for a terminal launch and on Windows. A session child never has a
	// terminal and never probes: it inherits its spawner's PATH, which a
	// machine server repaired before spawning it (repairPathForServe) and a
	// `juggler run` has from wherever it was run, and a probe would cost every
	// session open a login shell's start-up.
	if !flags.sessionChild {
		repairPathForGUILaunch(hasTerminal)
	}

	// --assets-from-disk is a developer flag that serves the web/ tree off disk;
	// a stock binary shipped on its own has no such tree. Fail fast and clearly
	// here, before bare juggler hands it to a server's children, rather than
	// deep inside server startup with a cryptic template error.
	if flags.assetsFromDisk && !assetsFromDiskAvailable() {
		fmt.Fprintln(os.Stderr, assetsFromDiskUnavailableMsg)
		return 1
	}
	// Bare juggler rides the machine server; only a session child or the test
	// harness serves one project in this process (standaloneLaunch).
	if !flags.standaloneLaunch() {
		return runBare(flags, cfg.ExtraMachineRoutes)
	}

	// When Node is unavailable, retain the established WebKit fallback: a
	// headless Linux host can bring up the hidden engine webview under Xvfb. Node
	// hosts skip this relaunch entirely so auto mode is not forced back onto GTK.
	if runtime.GOOS != "linux" || os.Getenv(enginehost.EnvVar) == "webview" || !probeNode().OK {
		if note := webviewenv.MaybeRelaunchUnderXvfb(spawner.environ()...); note != "" {
			fmt.Fprintln(os.Stderr, note)
		}
	}

	ops.RegisterAll()
	mcp.Register()
	acp.RegisterOps()
	customprovider.RegisterOps()
	accounts.RegisterOps()
	extconfig.UpgradeExaToWebSearch()
	extconfig.UpgradeDuckDuckGoKey()
	if err := extconfig.RegisterOps(); err != nil {
		fmt.Fprintf(os.Stderr, "failed to register extension config: %v\n", err)
		return 1
	}
	server.RegisterProjectOps(spawner.supervisor)
	registerProviders()

	// Self-terminate if our parent dies, so a server spawned by `juggler run`
	// (or the test harness) never outlives its owner: `juggler run` passes
	// --exit-with-parent to its child; the test harness passes it or --test
	// (and `juggler serve --exit-with-parent` does the same for itself). A
	// machine server contains each child it spawns (childcontain: Pdeathsig on
	// Linux, its reaper on macOS, a kill-on-close Job Object on Windows), so the
	// child dies with its supervisor; on Windows the child watches its parent
	// as well.
	app := &App{flags: flags, config: cfg, spawner: spawner}
	if flags.testMode || flags.exitWithParent || (flags.sessionChild && runtime.GOOS == "windows") {
		startParentWatchdog(app.releaseResources)
	}

	printBanner()

	// Neither return below is reached when the launch owns the native app:
	// beginShutdown calls app.Quit(), and [NSApp terminate:] ends the process
	// without unwinding the stack. They serve the paths that do unwind.
	if err := app.Run(); err != nil {
		reportStartupFailure(os.Stderr, err)
		return 1
	}
	return 0
}

// reportStartupFailure explains a launch that never got off the ground.
//
// The status code alone is not an explanation. Nothing between the failing
// phase and here prints the error, and the logging cleanup runs on the way out,
// so without this a startup failure reaches the terminal as a banner, silence,
// and an exit — indistinguishable from a session that ran and ended. A held
// project lock gets its recovery advice too, since that is the failure a person
// can actually do something about.
//
// The line it prints is also how the desktop app learns why a server it spawned
// never came up (core.StartupFailurePrefix), so its shape is a contract.
func reportStartupFailure(w io.Writer, err error) {
	fmt.Fprintf(w, "\n%s%v\n", core.StartupFailurePrefix, err)

	var locked *core.ProjectLockedError
	if errors.As(err, &locked) {
		fmt.Fprintf(w, "\n%s\n", locked.Advice())
	}
}

// registerProviders registers every built-in provider with the global registry.
// Called once at startup. Tests that want a subset compose their own calls.
func registerProviders() {
	builtin.Register()

	// The accounts the user added on top of each type's default, from
	// accounts.json. They register here, alongside the built-ins and ahead of
	// every credential reader, because a provider's key is resolved through the
	// ConfigKeyName its registration carries. Later edits re-register as they
	// are made.
	accounts.RegisterAll()

	// Not a provider: install the resolver for the user-configurable stream
	// idle timeout so every provider's watchdog reads the setting live.
	streamidle.Register()
}

// startParentWatchdog releases resources and self-terminates the process if the
// parent dies — e.g. the juggler-app desktop process that spawned this server
// quit or crashed, or the test harness was SIGKILL'd before it could signal the
// pool. This is what makes a spawned server never outlive its owner; the wait
// itself is parentwatch's.
//
// release is the teardown this exit path owes: see onParentGone.
func startParentWatchdog(release func()) {
	gone := parentwatch.Gone()
	if gone == nil {
		return
	}
	go func() {
		<-gone
		onParentGone(release, quitGraceTimeout, os.Exit)
	}()
}

// onParentGone releases this process's resources, then terminates.
//
// The release is not optional housekeeping: os.Exit runs no deferred cleanup,
// and the server owns provider subprocesses that outlive it by default (the
// claude CLI sits in its own process group, so it does not even receive the
// signals its owner does). Skipping teardown here left one orphan per live
// conversation every time the desktop app quit.
//
// It is bounded, because the watchdog's contract is that a spawned server never
// outlives its owner: a teardown that hangs must not be able to keep us alive.
func onParentGone(release func(), limit time.Duration, exit func(int)) {
	fmt.Fprintln(os.Stderr, "parent gone — self-terminating")
	if release != nil {
		released := make(chan struct{})
		go func() {
			defer close(released)
			release()
		}()
		select {
		case <-released:
		case <-time.After(limit):
			fmt.Fprintf(os.Stderr, "teardown did not finish within %v — exiting anyway\n", limit)
		}
	}
	exit(0)
}

func parseFlags(hasTerminal bool) (appFlags, bool) {
	verbose := flag.Bool("verbose", false, "Verbose logging (debug level)")
	flag.BoolVar(verbose, "v", false, "Verbose logging (debug level) (shorthand)")
	dev := flag.Bool("dev", false, "Enable dev mode: the web inspector and full right-click menu (no source checkout required)")
	assetsFromDisk := flag.Bool("assets-from-disk", false, "Developer flag: serve web assets from the on-disk web/ tree (requires a source checkout) instead of the embedded FS, disabling caching and reloading templates per request; implies --dev")
	version := flag.Bool("version", false, "Print version and exit")
	window := flag.Bool("window", false, "Test-mode only: show the test harness's debug lane window")
	project := flag.String("project", "", "Project folder to open a session for (default: none; open one from the server's page)")
	port := flag.Int("port", 0, "Port for the Juggler server, when this starts it, or the first free one after it (default 3939)")
	portStrict := flag.Bool("port-strict", false, machineserver.PortStrictUsage)
	testMode := flag.Bool("test", false, "Enable test API routes and print JUGGLER_ADDR to stdout")
	testIframes := flag.Int("test-iframes", 0, "Test-mode only: open the viewer window at /test-pool?n=N (tiled iframes acting as parallel test lanes) instead of the production UI")
	testWindowURL := flag.String("test-window-url", "", "Test-mode only: the URL the test window loads instead of this server's own (set by `juggler serve --test` to the session's proxied URL)")
	var allowHosts []string
	flag.Func("allow-host", "Also accept requests for `name`: the name a reverse proxy on this machine (tailscale serve, caddy) serves Juggler under. Its callers count as remote. Repeatable; only name a host whose DNS you control", func(v string) error {
		allowHosts = append(allowHosts, v)
		return nil
	})
	basePath := flag.String("base-path", "", machineserver.BasePathUsage)
	flag.Func("updates-managed-by", "For packagers: the package manager (`name`, e.g. Nix) that installs Juggler's updates. Juggler then never updates itself, and points its update notices there. Same as setting "+core.UpdatesManagedByEnv, core.SetUpdatesManagedBy)
	sessionChild := flag.Bool("session-child", false, "Run as a machine-server session child (spawned by `juggler serve`; not a user-facing mode)")
	exitWithParent := flag.Bool("exit-with-parent", false, "Self-terminate if the parent process dies (set by `juggler run` for the session child it spawns)")
	logFile := flag.String("log-file", "", "Explicit log file path, overriding the centrally-derived per-platform log path (set by the machine server per session child)")
	flag.Usage = usage
	flag.Parse()

	projectSet := false
	portSet := false
	logFileSet := false
	flag.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "project":
			projectSet = true
		case "port":
			portSet = true
		case "log-file":
			logFileSet = true
		}
	})
	// The server never opens a window on its own. The visible UI is the separate
	// juggler-app desktop process; this binary is the headless engine + server.
	// This is what stops the server impersonating the app on a Windows
	// double-click. hasTerminal still distinguishes a shell launch from an icon
	// launch, for the PATH repair and whether keys are read from the terminal.

	return appFlags{
		verbose:        *verbose,
		dev:            *dev,
		assetsFromDisk: *assetsFromDisk,
		window:         *window,
		project:        *project,
		projectSet:     projectSet,
		hasTerminal:    hasTerminal,
		port:           *port,
		portSet:        portSet,
		portStrict:     *portStrict,
		testMode:       *testMode,
		testIframes:    *testIframes,
		testWindowURL:  *testWindowURL,
		allowHosts:     allowHosts,
		basePath:       *basePath,
		sessionChild:   *sessionChild,
		exitWithParent: *exitWithParent,
		logFile:        *logFile,
		logFileSet:     logFileSet,
		args:           flag.Args(),
	}, *version
}

// hiddenFlags are registered and functional but omitted from --help: developer,
// test-harness, and internal flags an end user has no reason to set. Several are
// load-bearing (the test harness passes --test/--assets-from-disk; the machine
// server passes --session-child/--log-file to its children, and `juggler run`
// --exit-with-parent to its own), so they must keep working — they're just
// undocumented.
var hiddenFlags = map[string]bool{
	"window":           true,
	"assets-from-disk": true,
	"test":             true,
	"test-iframes":     true,
	"test-window-url":  true,
	"session-child":    true,
	"exit-with-parent": true,
	"log-file":         true,
}

// usage prints a curated --help listing: only the user-facing flags, formatted
// like flag.PrintDefaults. Hidden flags are left out.
func usage() {
	out := flag.CommandLine.Output()
	fmt.Fprintf(out, "Juggler — AI code agent\n\nUsage: %s [options]\n\nOptions:\n", filepath.Base(os.Args[0]))
	flag.VisitAll(func(f *flag.Flag) {
		if hiddenFlags[f.Name] {
			return
		}
		dash := "--"
		if len(f.Name) == 1 {
			dash = "-"
		}
		name, help := flag.UnquoteUsage(f)
		left := "  " + dash + f.Name
		if name != "" {
			left += " " + name
		}
		if f.DefValue != "" && f.DefValue != "false" && f.DefValue != "0" {
			help += fmt.Sprintf(" (default %q)", f.DefValue)
		}
		const col = 26
		if len(left) < col {
			left += strings.Repeat(" ", col-len(left))
		} else {
			left += "\n" + strings.Repeat(" ", col)
		}
		fmt.Fprintln(out, left+help)
	})
}

// assetsFromDiskAvailable reports whether a juggler source checkout (a directory
// tree containing web/) can be located, which --assets-from-disk requires.
func assetsFromDiskAvailable() bool {
	_, err := srcroot.Find("")
	return err == nil
}

// assetsFromDiskUnavailableMsg is shown when --assets-from-disk is requested but
// no source checkout is present — the usual case for a stock standalone binary.
const assetsFromDiskUnavailableMsg = "--assets-from-disk needs to run from a Juggler source checkout " +
	"(a directory tree containing web/), and this binary isn't inside one, so there are no on-disk assets to serve.\n" +
	"  • Remove --assets-from-disk to use the built-in assets.\n" +
	"  • Use --dev to open the web inspector without on-disk assets."

func printBanner() {
	fmt.Printf(`
    ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
    ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄
  ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██

  AI Code Agent • %s

`, core.Version)
}
