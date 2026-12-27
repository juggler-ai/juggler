//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/parentwatch"
	"juggler/cmd/juggler/tunnel"
	"juggler/cmd/juggler/tunnel/peer"
	"juggler/internal/binwatch"
	"juggler/internal/jlog"
	"juggler/internal/portbind"
	"juggler/internal/userpaths"
)

// DefaultPort is where the machine server listens unless told otherwise.
const DefaultPort = 3939

// PortStrictUsage is --port-strict's help, for both commands that take it
// (`juggler serve` and bare juggler).
const PortStrictUsage = "Fail to start if the port is busy, rather than move to the next free one: for a reverse proxy whose upstream names the port"

// listenAll listens on every interface at port, or the first free port after
// it, so the server's address stays one a person can remember; the LAN gate,
// not the bind, decides who gets in. Port 0 is any port the OS assigns. When
// strict (serve --port-strict), a busy port is an error instead: a reverse
// proxy's upstream names that port, and a server that moved off it would look
// healthy while every request through the proxy failed.
//
// A port something else holds on loopback alone is taken: on some systems
// (macOS) a bind on every interface succeeds beside it, and every client on
// this machine, which dials loopback (dialAddr), would reach that other thing.
// So loopback is tried first, and let go just before the real bind. Port 0
// takes its port from a loopback bind the same way.
//
// The real bind probes idle connections (portbind.KeepAlive): this is the
// listener a remote viewer's host connects to — over the LAN, or a tunnel's
// forwarder — so it is where a host that vanished without closing (a suspended
// laptop, a phone leaving wifi) leaves a half-open connection to be reaped.
func listenAll(port int, strict bool) (net.Listener, error) {
	if port == 0 {
		return listenAnyPort()
	}
	bind := portbind.FirstFree
	if strict {
		bind = portbind.Exactly
	}
	return bind("", port, func(addr string) (net.Listener, error) {
		_, p, _ := net.SplitHostPort(addr)
		probe, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", p))
		if err != nil {
			return nil, err
		}
		_ = probe.Close()
		return portbind.Listen(addr)
	})
}

// anyPortTries is how many ports listenAnyPort is given by loopback before it
// gives up: each one lost is a port taken in the moment between letting the
// loopback bind go and binding every interface.
const anyPortTries = 8

// listenAnyPort listens on every interface (the LAN gate decides who gets in)
// at a port the OS assigns to a loopback bind, which no loopback-only listener
// holds.
func listenAnyPort() (net.Listener, error) {
	var err error
	for range anyPortTries {
		var probe net.Listener
		probe, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		_, p, _ := net.SplitHostPort(probe.Addr().String())
		_ = probe.Close()
		var ln net.Listener
		if ln, err = portbind.Listen(net.JoinHostPort("", p)); err == nil {
			return ln, nil
		}
	}
	return nil, err
}

// dialAddr is where a client on this machine reaches ln: loopback, at its port.
func dialAddr(ln net.Listener) string {
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	return net.JoinHostPort("127.0.0.1", port)
}

// serveListening is called with the server once Serve is serving, before its
// lifetime checks start. A seam for the stand-in server in tests.
var serveListening = func(*Server) {}

// RunCommand runs `juggler serve` to completion and returns the process exit
// code, serving the sessions page from assets, answering a tunnel's WebRTC
// offers with peer, and serving extra's routes (nil for none) beside its own.
// One machine server per machine,
// enforced by the flock under ~/.juggler/; a second invocation reports the
// running one and exits. startupNotes are what the caller did before there was
// a log to say so in (a failed login-shell PATH probe); each is logged once
// there is.
func RunCommand(args []string, assets fs.FS, peer Peer, extra ExtraRoutes, startupNotes ...string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	port := fs.Int("port", DefaultPort, "Port for the machine server, or the first free one after it (0 = OS-assigned; the bound address is recorded in ~/.juggler/server.json)")
	portStrict := fs.Bool("port-strict", false, PortStrictUsage)
	verbose := fs.Bool("verbose", false, "Verbose logging (debug level)")
	fs.BoolVar(verbose, "v", false, "Verbose logging (debug level) (shorthand)")
	implicit := fs.Bool("implicit", false, "Mark this server as started on demand by a client (bare juggler, the desktop app) rather than by hand; recorded in ~/.juggler/server.json")
	startedBy := fs.Int("started-by", 0, "PID of the local client holding startup until it attaches or exits")
	testChildren := fs.Bool("test", false, "Test harness only: spawn session children as test servers driven through this server's proxy")
	exitWithParent := fs.Bool("exit-with-parent", false, "Stop, with every session, when the process that started this one exits (for a supervisor or test harness that owns the server)")
	dev := fs.Bool("dev", false, "Enable dev mode in every session: the web inspector and full right-click menu")
	lan := fs.Bool("lan", false, "Start with LAN access on: other devices on this network reach the server, and each pairs once (asking to connect, or with a code) before it can use it. Off unless this or Settings → Connectivity says to start it; this machine can switch it at any time (juggler server lan, the sessions page, or Settings → Connectivity)")
	openTunnel := fs.String("tunnel", "", "Start with a tunnel open in `mode`: anyone with its link reaches the server, and each device pairs once (asking to connect, or with a code) before it can use it. Over any tunnel Settings → Connectivity names; none unless one of them does. This machine can open or close one at any time (juggler server tunnel, the sessions page, or Settings → Connectivity)")
	assetsFromDisk := fs.Bool("assets-from-disk", false, "Developer flag: every session serves web assets from the on-disk web/ tree (requires a source checkout); implies --dev")
	var allowHosts []string
	fs.Func("allow-host", "Also accept requests for `name`: the name a reverse proxy on this machine (tailscale serve, caddy) serves Juggler under. Its callers count as remote. Repeatable; only name a host whose DNS you control", func(v string) error {
		allowHosts = append(allowHosts, v)
		return nil
	})
	basePath := fs.String("base-path", "", BasePathUsage)
	// Exported to the environment, which every session child inherits.
	fs.Func("updates-managed-by", "For packagers: the package manager (`name`, e.g. Nix) that installs Juggler's updates. Juggler then never updates itself, and points its update notices there. Same as setting "+core.UpdatesManagedByEnv, core.SetUpdatesManagedBy)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *portStrict && *port == 0 {
		fmt.Fprintln(os.Stderr, "serve: --port-strict needs a port to keep to; --port 0 lets the OS choose one")
		return 2
	}
	if *openTunnel != "" {
		if _, err := startableMode(tunnel.Mode(*openTunnel)); err != nil {
			fmt.Fprintf(os.Stderr, "serve: %v\n", err)
			return 2
		}
	}

	closeLog := sync.OnceFunc(InitLogging(*verbose))
	defer closeLog()
	for _, note := range startupNotes {
		jlog.Info("%s", note)
	}

	err := Serve(ServeOptions{Port: *port, StrictPort: *portStrict, Implicit: *implicit, StartedBy: *startedBy, TestChildren: *testChildren, ExitWithParent: *exitWithParent,
		Dev: *dev, AssetsFromDisk: *assetsFromDisk, AllowHosts: allowHosts, BasePath: *basePath, LAN: *lan, Tunnel: tunnel.Mode(*openTunnel), Assets: assets, Peer: peer, ExtraRoutes: extra})
	var held *LockHeldError
	switch {
	case err == nil:
		return 0
	case errors.Is(err, ErrRelaunch):
		// The lock is let go by now; the log is closed here, since an exec
		// runs no deferred call.
		closeLog()
		return relaunch(os.Stderr, *exitWithParent, relaunchHandoff(err))
	case errors.As(err, &held):
		if held.Existing != nil {
			fmt.Fprintf(os.Stderr, "A machine server is already running: pid %d at %s (version %s).\n",
				held.Existing.PID, held.Existing.Addr, held.Existing.Version)
		} else {
			fmt.Fprintln(os.Stderr, "A machine server is already running (holder unknown).")
		}
		return 1
	case errors.As(err, new(badFlagError)):
		fmt.Fprintf(os.Stderr, "serve: %v\n", err)
		return 2
	default:
		jlog.Error("serve: %v", err)
		return 1
	}
}

// InitLogging brings up the machine server's log: the console at Info (Debug
// when verbose) and serve.log. It returns the logger's Close.
func InitLogging(verbose bool) (closeLog func()) {
	level := jlog.LevelInfo
	if verbose {
		level = jlog.LevelDebug
	}
	jlog.Init(jlog.Options{
		ConsoleLevel: level,
		Colors:       true,
		Component:    "serve",
		MaxSizeMB:    10,
		MaxBackups:   5,
		LogFilePath:  serveLogPath(),
	})
	return jlog.Close
}

// ServeOptions is one run of the machine server (Serve).
type ServeOptions struct {
	// Port to listen on, or the first free one after it; 0 for one the OS
	// assigns.
	Port int
	// StrictPort makes a busy Port an error rather than a reason to move on
	// (serve --port-strict).
	StrictPort bool
	// Implicit marks a server a client started on demand: it exits without clients.
	Implicit bool
	// StartedBy holds startup while this pid lives, until it attaches.
	StartedBy int
	// handoff is what the server this one replaces handed on, when this start
	// is a relaunch (takeRelaunchHandoff); nil otherwise.
	handoff *handoff
	// TestChildren spawns every child as a test server (see Server.testChildren).
	TestChildren bool
	// ExitWithParent stops the server, as a signal would, once the process
	// that started it is gone (serve --exit-with-parent).
	ExitWithParent bool
	// Dev and AssetsFromDisk are passed to every child (--dev,
	// --assets-from-disk).
	Dev, AssetsFromDisk bool
	// AllowHosts are extra Host names to accept, beside the saved ones.
	AllowHosts []string
	// BasePath is the path the reverse proxy on this machine mounts the
	// server under, for a proxy that cannot say so (serve --base-path); ""
	// for none. It needs an allowed host, by which that proxy's callers are
	// told apart (Server.requestBase).
	BasePath string
	// LAN starts the server with LAN access on (serve --lan), whatever the
	// saved setting (launchExposure).
	LAN bool
	// Tunnel opens a tunnel in this mode once serving (serve --tunnel), over
	// the saved one (launchExposure).
	Tunnel tunnel.Mode
	// Assets is the web tree the sessions page is served from.
	Assets fs.FS
	// Peer answers a tunnel's WebRTC offers; nil answers none.
	Peer Peer
	// ExtraRoutes registers a distribution's routes on the control API; nil
	// registers none.
	ExtraRoutes ExtraRoutes
	// Signals delivers requests to stop. Nil listens for SIGINT and SIGTERM.
	Signals <-chan os.Signal
	// Foreground, when set, is the terminal this server serves in the
	// foreground of (RunTerminal).
	Foreground *Foreground
}

// Foreground is a machine server running in a terminal's foreground: bare
// juggler, run with no server running. It counts itself an attached client for
// its whole run, so it never exits idle under its own terminal; it opens the
// session for Project once serving; and when it is stopped it says which
// other sessions stop with it.
type Foreground struct {
	// Project is the folder to open a session for; "" opens none, leaving the
	// sessions page to choose one.
	Project string
	// Out is where it tells the person at the terminal what it is doing.
	Out io.Writer
	// Ready, when set, is told the URL to open once the session is running:
	// the session's, or with no Project the sessions page's.
	Ready func(url string)
}

// launchExposure is what a start opens: LAN access if --lan or the saved
// connectivity.lanOnLaunch says so, and the tunnel --tunnel names, else the
// saved connectivity.wanOnLaunch. Every start reads them, however it was
// started — the desktop app's, a terminal's, a service's — except under
// --test, so the harness never picks up a developer's real settings.json. A
// saved mode this build lacks, or that cannot start here, opens nothing; it
// stays saved, for the build or the helper that brings it back.
//
// A relaunched server opens instead what the server it replaced had open as
// it stopped (opts.handoff), whatever the flags and settings say.
func launchExposure(opts ServeOptions) (lan bool, mode tunnel.Mode) {
	if h := opts.handoff; h != nil {
		return h.LAN, h.Tunnel
	}
	lan, mode = opts.LAN, opts.Tunnel
	if opts.TestChildren {
		return lan, mode
	}
	gs, err := core.LoadGlobalSettings()
	if err != nil {
		jlog.Error("serve: settings load failed, opening only what the flags say: %v", err)
		return lan, mode
	}
	lan = lan || gs.Connectivity.LANOnLaunch
	if saved := tunnel.Mode(gs.Connectivity.WANOnLaunch); mode == "" && saved != "" {
		if _, err := startableMode(saved); err != nil {
			jlog.Info("serve: not opening the saved tunnel: %v", err)
		} else {
			mode = saved
		}
	}
	return lan, mode
}

// LockHeldError is Serve's answer when another machine server holds the lock.
// Existing is that server's info, when readable.
type LockHeldError struct {
	Existing *ServerInfo
}

func (e *LockHeldError) Error() string { return "a machine server is already running" }

// badFlagError is an option Serve refused: an allowed-host name, or a base path.
type badFlagError struct{ err error }

func (e badFlagError) Error() string { return e.err.Error() }
func (e badFlagError) Unwrap() error { return e.err }

// Serve runs the machine server until it is stopped — by a signal, the
// control API, or (implicit) losing its last local client — and returns nil once it has shut
// down cleanly. Another server holding the lock is a *LockHeldError.
func Serve(opts ServeOptions) error {
	// From here the tunnel registry is read from request handlers.
	tunnel.Seal()
	// Taken before anything is spawned, so nothing inherits it, if the launch
	// has not taken it already (TakeRelaunchHandoff).
	if opts.handoff == nil {
		opts.handoff = processHandoff()
	}
	allowed, err := resolveAllowedHosts(opts.AllowHosts, opts.TestChildren)
	if err != nil {
		return badFlagError{err}
	}
	fixedBase, err := checkBasePath(opts.BasePath)
	if err != nil {
		return badFlagError{err}
	}
	if fixedBase != "" && len(allowed.Names()) == 0 {
		return badFlagError{errors.New("--base-path applies to a reverse proxy on this machine, and needs an allowed host (--allow-host) naming the host that proxy serves Juggler under")}
	}

	token := mintToken()
	lock := NewMachineLock(userpaths.ServerDir())
	acquired, existing, err := lock.TryAcquire(ServerInfo{Version: core.Version, Token: token, Implicit: opts.Implicit})
	if err != nil {
		return err
	}
	if !acquired {
		return &LockHeldError{Existing: existing}
	}
	defer func() {
		if err := lock.Release(); err != nil {
			jlog.Error("serve: failed to release machine lock: %v", err)
		}
	}()

	bin, err := childBinPath()
	if err != nil {
		return err
	}
	// Read once: the children are checked against it, and when they come from
	// this server's own binary, watchInstalledBuild watches for another build
	// than it — so the two can never disagree over a swap between two reads.
	childBuild, err := binwatch.ReadID(bin)
	if err != nil {
		jlog.Info("[machineserver] session children go unchecked for their build: %v", err)
	}

	recents, err := core.NewRecentsStore()
	if err != nil {
		return err
	}

	s := &Server{
		reg:                 newRegistry(),
		recents:             recents,
		assets:              opts.Assets,
		uiLocale:            settingsUILocale,
		themeMode:           settingsThemeMode,
		lock:                lock,
		childBin:            bin,
		childBuild:          childBuild,
		startedAt:           time.Now(),
		shutdownReq:         make(chan struct{}, 1),
		token:               token,
		implicit:            opts.Implicit,
		starter:             opts.StartedBy,
		testChildren:        opts.TestChildren,
		childDev:            opts.Dev,
		childAssetsFromDisk: opts.AssetsFromDisk,
		allowedHosts:        allowed,
		fixedBase:           fixedBase,
		build:               ownBuild(),
		peer:                opts.Peer,
		extraRoutes:         opts.ExtraRoutes,
		tailscale:           launchTailscale(opts.TestChildren),
		devices:             newDeviceStore(filepath.Join(userpaths.ConfigDir(), "devices.json"), nil),
		identity: func(mint bool) (string, error) {
			return peer.IdentityFingerprint(peer.IdentityPath(), mint)
		},
		prover: func(message []byte) ([]byte, []byte, error) {
			return peer.SignWithIdentity(peer.IdentityPath(), message)
		},
	}

	s.devices.hostGone = hostGone
	s.passwordPath = filepath.Join(userpaths.ConfigDir(), passwordFileName)
	s.rememberLeaving()
	if h := opts.handoff; h != nil {
		s.appStarted = h.AppStarted
		s.holdFor(h.Holders)
	}

	// Listen for stop requests before anything can take long, so a Ctrl-C
	// while the first session spawns is a stop, not lost.
	sig := opts.Signals
	if sig == nil {
		ch := make(chan os.Signal, 4)
		signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
		defer signal.Stop(ch)
		sig = ch
	}
	// Nil, so never ready, unless the server is to die with its starter.
	var parentGone <-chan struct{}
	if opts.ExitWithParent {
		parentGone = parentwatch.Gone()
	}

	ln, err := listenAll(opts.Port, opts.StrictPort)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	s.addr = dialAddr(ln)
	if err := lock.UpdateAddr(s.addr); err != nil {
		jlog.Error("serve: failed to record server address: %v", err)
	}
	s.httpSrv = &http.Server{Handler: s.handler(), ReadHeaderTimeout: 10 * time.Second}

	fg := opts.Foreground
	if fg != nil {
		s.notice = fg.Out
	}
	if fg == nil {
		// Same startup handshake as a session child, so anything that can read
		// a spawned juggler's address can read the machine server's too.
		fmt.Printf("JUGGLER_ADDR=%s\n", s.addr)
	}
	jlog.Info("🚂 Machine server %s listening on http://%s/ (pid %d)", core.Version, s.addr, os.Getpid())
	if names := allowed.Names(); len(names) > 0 {
		jlog.Info("🔀 Also serving under %s (reverse proxy on this machine; its callers count as remote)", strings.Join(names, ", "))
	}
	if !opts.TestChildren {
		// The test harness's servers stay off the network's lists, and off
		// the LAN announcer's.
		s.advertise = advertiseLAN
		s.lookupName = lookupLANName
		s.lanNamePath = filepath.Join(userpaths.ConfigDir(), "lan-name.json")
	}
	s.unlisted = opts.TestChildren
	defer s.stopAdvertising()
	lan, openMode := launchExposure(opts)
	s.findable.Store(launchFindable(opts))
	s.setLAN(lan)

	errCh := make(chan error, 1)
	go func() { errCh <- s.httpSrv.Serve(ln) }()
	if openMode != "" {
		// Off the startup path: a tunnel can take seconds to come up, and the
		// server serves this machine meanwhile. A failure is logged. A
		// relaunched server opens it under the link the previous process's
		// had, when it can (startTunnelFrom).
		var resume string
		if h := opts.handoff; h != nil && h.Tunnel == openMode {
			resume = h.TunnelResume
		}
		go func() { _, _ = s.startTunnelFrom(openMode, resume) }()
	}

	// Why a foreground server's open for its terminal failed, if it did.
	fgErr := make(chan error, 1)
	if fg != nil {
		detach := s.attach()
		defer detach()
		opened := make(chan func(), 1)
		defer func() {
			if release := <-opened; release != nil {
				release()
			}
		}()
		go func() {
			release, err := s.openForeground(fg)
			opened <- release
			if err != nil {
				fgErr <- err
				s.requestShutdown()
			}
		}()
	}

	serveListening(s)
	go s.watchInstalledBuild()
	go s.watchTailscale()
	go s.autoRelaunch()

	beats := time.NewTicker(attachCheckEvery)
	defer beats.Stop()
	go s.watchAttachments(beats.C)

	var failed error
	// Whether this shutdown is a relaunch: decided once, here, and final but
	// for a stop that overrides it during the drain (stopDuringRelaunch).
	relaunch := false
	select {
	case got := <-sig:
		// A stop wins over a relaunch asked for but not yet begun.
		s.ending.stop()
		s.stopOnSignal(got, fg)
		go forceQuitOnThirdSignal(sig)
	case <-parentGone:
		s.ending.stop()
		s.stopOnParentGone()
	case <-s.shutdownReq:
		jlog.Info("serve: shutting down")
		relaunch = s.ending.settle()
		select {
		case failed = <-fgErr:
		default:
			switch {
			case fg == nil:
			case relaunch && s.autoRelaunching.Load():
				fmt.Fprintln(fg.Out, "Relaunching the Juggler server from the build installed now: nothing was running in it.")
			case relaunch:
				fmt.Fprintln(fg.Out, "Relaunching the Juggler server from the build installed now: another client asked it to.")
			default:
				fmt.Fprintln(fg.Out, "Stopping the Juggler server: another client asked it to stop.")
			}
		}
	case err := <-errCh:
		s.stopTunnel()
		s.closeIngress()
		s.stopAllChildren()
		return fmt.Errorf("http server failed: %w", err)
	}

	// Shutdown ordering per the supervisor contract: end the lifetime, so an
	// open whose child is in its handshake gives up rather than holding the
	// drain; stop accepting; drain the children and wait for their
	// supervisors; release the machine lock last (the deferred Release above).
	// A relaunch hands on what it holds first (stopToRelaunch).
	var carry handoff
	if relaunch {
		drained := make(chan struct{})
		defer close(drained)
		go s.stopDuringRelaunch(sig, parentGone, fg, drained)
		carry = s.stopToRelaunch()
	}
	s.endLifetime()
	s.stopTunnel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.httpSrv.Shutdown(ctx); err != nil {
		jlog.Error("serve: http shutdown: %v", err)
	}
	s.closeIngress()
	s.stopAllChildren()
	s.awaitLANAnnouncer()
	if failed == nil && relaunch && s.ending.relaunching() {
		jlog.Info("serve: all sessions stopped — relaunching")
		return &relaunchError{handoff: carry}
	}
	jlog.Info("serve: all sessions stopped — bye")
	return failed
}

// stopOnSignal begins the stop a signal asks for.
func (s *Server) stopOnSignal(got os.Signal, fg *Foreground) {
	jlog.Info("serve: received %v — shutting down", got)
	if fg != nil {
		fmt.Fprintln(fg.Out, s.stopNotice(fg.Project))
	}
}

// stopOnParentGone begins the stop serve --exit-with-parent makes once the
// process that started the server is gone. Nobody is left to send a second
// signal, so a stop that wedges ends the process instead; the children die
// with it (childcontain).
func (s *Server) stopOnParentGone() {
	jlog.Info("serve: the process that started this server is gone — shutting down")
	time.AfterFunc(parentGoneStopLimit, func() {
		jlog.Error("serve: stop did not finish within %v of the parent's exit — exiting anyway", parentGoneStopLimit)
		os.Exit(1)
	})
}

// stopDuringRelaunch turns a relaunch under way into a stop when a signal or
// the parent's exit (serve --exit-with-parent) comes before it has drained,
// as either would have stopped the server before; the drain goes on, and
// Serve ends it as a stop. It returns once drained closes.
func (s *Server) stopDuringRelaunch(sig <-chan os.Signal, parentGone <-chan struct{}, fg *Foreground, drained <-chan struct{}) {
	select {
	case got := <-sig:
		s.ending.stop()
		s.stopOnSignal(got, fg)
		go forceQuitOnThirdSignal(sig)
	case <-parentGone:
		s.ending.stop()
		s.stopOnParentGone()
	case <-drained:
	}
}

// parentGoneStopLimit bounds the stop that serve --exit-with-parent begins when
// its parent exits: the HTTP drain (10s) and the children's interrupt and kill
// graces, with room to spare.
const parentGoneStopLimit = 45 * time.Second

// forceQuitOnThirdSignal follows the stop a first signal began: a second says
// the stop is still going, and a third ends the process at once, for a stop
// that has wedged.
func forceQuitOnThirdSignal(sig <-chan os.Signal) {
	n := 1
	for range sig {
		n++
		if n == 2 {
			jlog.Info("Still stopping. Press Ctrl-C again to force quit.")
			continue
		}
		os.Exit(130)
	}
}

// openForeground opens the session for fg.Project and tells the terminal
// where it is. With no Project it points the terminal at the sessions page.
// Its returned viewer hold belongs to Serve, which releases it on exit.
func (s *Server) openForeground(fg *Foreground) (release func(), err error) {
	page := "http://" + s.addr + "/"
	fmt.Fprintf(fg.Out, "Started the Juggler server at %s\n", page)
	url := page
	if fg.Project == "" {
		fmt.Fprintln(fg.Out, "Open a project from its page.")
	} else {
		res := s.openSession(s.lifetime(), fg.Project, true)
		if res.refusal != nil {
			return nil, fmt.Errorf("open the session for %s: %s", fg.Project, res.refusal)
		}
		if res.sess.State != SessionRunning {
			return nil, fmt.Errorf("open the session for %s: %s", fg.Project, nonEmpty(res.sess.Error, string(res.sess.State)))
		}
		var ok bool
		release, ok = s.reg.holdViewer(res.sess.ID)
		if !ok {
			return nil, fmt.Errorf("open the session for %s: session is not running", fg.Project)
		}
		url = strings.TrimSuffix(page, "/") + res.sess.Link
		fmt.Fprintf(fg.Out, "Session for %s: %s\n", fg.Project, url)
	}
	fmt.Fprintln(fg.Out, "Ctrl-C stops the server and every session on it.")
	if fg.Ready != nil {
		fg.Ready(url)
	}
	return release, nil
}

// stopNotice is what a foreground server says as Ctrl-C stops it: which
// sessions, beside the one for its own project, stop with it.
func (s *Server) stopNotice(project string) string {
	var others []string
	for _, sess := range s.reg.snapshot() {
		if sess.Project != project {
			others = append(others, sess.Project)
		}
	}
	switch len(others) {
	case 0:
		return "Stopping the Juggler server."
	case 1:
		return "Stopping the Juggler server and its 1 other session: " + others[0]
	default:
		return fmt.Sprintf("Stopping the Juggler server and its %d other sessions: %s", len(others), strings.Join(others, ", "))
	}
}

// nonEmpty returns s, or fallback when s is empty.
func nonEmpty(s, fallback string) string {
	if s == "" {
		return fallback
	}
	return s
}
