//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/machineserver"
	"juggler/cmd/juggler/msg"
	"juggler/internal/userpaths"
	"juggler/internal/webviewenv"
	"juggler/internal/windowgeom"
	"juggler/internal/windowstate"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// appWindowTitle is a window's title until its page reports one (controlTitle).
var appWindowTitle = msg.New("Juggler")

const (
	defaultWindowWidth  = windowgeom.DefaultWidth
	defaultWindowHeight = windowgeom.DefaultHeight
	minWindowWidth      = 800
	minWindowHeight     = 600
)

// resizeHandleEdgePx and resizeHandleCornerExtraPx size the edge-resize band of
// a frameless window. Dropping the native decorations also drops the invisible
// resize border a decorated window reserves outside its content, so the only
// thing left to grab is the Wails runtime's own pointer hit-test — and that
// falls back to 5px for the edges and 5+10px for the corners when the app
// publishes no flags. Five pixels against a layout whose content runs to the
// last pixel is close to ungrabbable; these match the ~8px a GTK
// client-side-decorated window reserves for the same job.
const (
	resizeHandleEdgePx        = 8
	resizeHandleCornerExtraPx = 8
)

// resizeHandleFlags publishes that band to the Wails runtime as frontend flags.
//
// The keys are FLAT and must stay that way. The runtime reads them with
// GetFlag("system.resizeHandleWidth"), which is a single map lookup and not a
// dotted path walk, so a nested {"system": {...}} value is never found — which
// is exactly why Wails' own Windows GetFlags, the only platform that populates
// these, silently gets the 5px fallback too.
//
// Published unconditionally: macOS gates its resize hit-test off entirely (it
// keeps a decorated frame, so AppKit resizes it), and never reads them.
func resizeHandleFlags() map[string]any {
	return map[string]any{
		"system.resizeHandleWidth":  resizeHandleEdgePx,
		"system.resizeHandleHeight": resizeHandleEdgePx,
		"resizeCornerExtra":         resizeHandleCornerExtraPx,
	}
}

// The close-requested handshake — a page putting its composer drafts on disk
// before its window closes or the app quits — is bounded by the page's
// liveness, never by how long the flush takes. The announcement hands the page
// closeFlushBeat (the one source of that interval: the page reads it from the
// announcement), and the page says it is still working that often, from the
// moment it receives the announcement until it answers. However long a slow
// machine or a busy worker makes the flush, a page that keeps saying so is
// waited for.
//
// closeFlushSilence is how long the app goes without hearing from a page before
// it counts the page as unable to answer: never reached (its renderer gone or
// reloading, the announcement lost) or held by one task for many beats, which
// is what a wedged renderer looks like from here. Either way there is nothing a
// wait could save, and closing goes ahead as if nothing were unsaved.
const (
	closeFlushBeat    = 250 * time.Millisecond
	closeFlushSilence = 32 * closeFlushBeat
)

// linuxGpuPolicy maps the resolved webviewenv GPU decision (see
// webviewenv.LinuxWebviewGpuAcceleration) to the Wails policy for the *visible*
// viewer windows: WebviewGpuPolicyAlways when there is positive evidence a
// working GL stack is present, so WebKitGTK composites the UI's continuous
// animations on the GPU instead of re-rasterising every frame on the main
// thread; WebviewGpuPolicyNever (software rendering) otherwise. Pure mapping —
// the decision itself is resolved once in newAppState and stored on
// appState.gpuPolicy. The engine window (off-screen, paints nothing) keeps its
// own hard-coded Never.
func linuxGpuPolicy(enabled bool) application.WebviewGpuPolicy {
	if enabled {
		return application.WebviewGpuPolicyAlways
	}
	return application.WebviewGpuPolicyNever
}

// windowView is what a window shows: what it is filed as, the page it loads,
// and the secret that page holds. A window's view changes as it goes — an empty
// window opens a session, a window that loses its server shows its stand-in and
// then the session again — and the fields change together, so they are kept
// together, owned by the registry goroutine (viewOf).
type windowView struct {
	// spec is what the window views (project or URL): its workspace identity.
	spec windowSpec
	// serverURL is where its page is served from, which it posts and reads its
	// geometry to: a session's project link on this machine's server, that
	// server's root for an empty window, or a server by URL. Empty for a
	// stand-in.
	serverURL string
	// server is the process of this machine's server the page is served by,
	// zero for a server by URL or a stand-in: an address alone does not tell a
	// server from the one started after it at the same port.
	server serverProc
	// standIn is set when the window stands in for spec, which it cannot show
	// (stand_in.go): its page is then a static one the app serves.
	standIn *standIn
	// secret is the control endpoint's secret for the page, in its ?nativeCtl=
	// (control.go): it authorises requests for this window and no other.
	// Minted for every page load, so it never outlives the page given it.
	secret string
	// framed is set when the window is on a server by URL and shows that
	// server's sessions page framed in this machine's server's own sessions
	// page: it is that server's origin, which the page frames at ?embed=1
	// (framedPageView). serverURL and server are then this machine's server's,
	// since that is what serves the page the window loads.
	framed string
	// framedName is the name the framed server gave its machine, which the
	// page shows it by (empty for none: the page shows its address).
	framedName string
	// frameSecret is the secret the framed page holds, handed to it through
	// the outer page's ?frameCtl= — never the window's own secret, which only
	// the outer page holds. A request holding it is judged as one from a
	// server by URL (windowBySecret). Minted with secret, for the same page
	// load.
	frameSecret string
	// framedPairs is whether the framed server pairs devices. The page it
	// frames, and a session opened from it, are then loaded on a ticket
	// (frameTicket), minted with the credential the app keeps under
	// framedMachine, the machine id it answered with (paired_servers.go). A
	// server that has paired nothing yet may name no machine id: framedMachine
	// is then empty until the app pairs with it, and the page asks for a code.
	framedPairs   bool
	framedMachine string
	// machine is, for a page a server by URL that pairs devices serves whole —
	// a session a framed window attached, a board popped out of one — the
	// machine id that server answered with, which the credential this app
	// keeps for it is kept under (paired_servers.go). The app's own requests
	// about the page carry that credential (authorizeFor), since the page's
	// cookie is the webview's, not the app's. Empty for any other page, and
	// for a server this app has not paired with.
	machine string
	// asking is the request to connect this window's page made of the framed
	// server (pair-request), until it is answered or withdrawn; nil for none.
	asking *serverAsk
	// returnTo is the page on the framed server a whole window was going to
	// when it landed on that server's pairing page (pair-window): once this
	// app pairs, the window goes back to it, on a ticket. "" for none.
	returnTo string
}

// remotePage is whether v's page is served by a server by URL — another
// machine's, as far as the app can know — rather than by this machine's server
// or by the app itself (a stand-in). A framed view's page is this machine's;
// the page framed in it is the server by URL's, and holds the frame secret.
func (v windowView) remotePage() bool {
	return v.standIn == nil && v.spec.isURL() && v.framed == ""
}

// winEntry tracks one open window and what it shows. Geometry is NOT stored
// here — it lives server-side in the session (see window_state_client.go); this
// only carries the window's view and the live frame state the save loop needs.
type winEntry struct {
	id  string
	win *application.WebviewWindow

	// view is what the window shows now. Owned by the registry goroutine.
	view windowView
	// fileDrop is whether native file drop is currently on for this window —
	// true while it shows no project. Tracked so a repeated report of the same
	// state does not keep adding and removing the macOS drag overlay.
	fileDrop bool

	// sizeDefaulted is whether this window opened at the default size rather
	// than one saved or inherited. The initial window is built before Wails
	// knows of any screens, so its default is the layout's bare minimum;
	// knowing the size was nobody's choice is what lets fitWindowToScreens
	// replace it with the one the display deserves, and leave every other
	// window's size alone. Immutable.
	sizeDefaulted bool

	// unplaced is whether this window still stands at a frame nobody kept for
	// it: it was built as a local window's stand-in (builtUnplaced), whose
	// session holds its frame and was not there to give it. The first session
	// it comes to show places it at the frame saved there (placeFromSession),
	// and clears this. Owned by the registry goroutine.
	unplaced bool

	// role is what this window is for — roleMain for the app, or this board's own
	// rolePinboardFor slot. It keys the geometry this window reads and writes,
	// and it is what keeps a board out of the restored workspace file (a board is
	// restored from its project's session instead). Immutable.
	role string

	// board is the pinboard composition this window is, for a detached board, and
	// empty for the app. It is what a board's own state is looked up by when the
	// window is closed for good.
	board string

	// openedBy is the id of the window a detached board was opened from, and
	// empty for everything else. It is how the app knows which boards to take
	// with a window when it closes: a board's own server cannot say, because two
	// main windows on one project share it. A window whose opener has already
	// gone keeps a dangling id, which matches nothing and is exactly right —
	// there is nobody left to be closed alongside.
	openedBy string

	// restoredAtLaunch is whether this window is one the launch reopened from
	// the workspace, still showing what it reopened: the boards it reopens go
	// back to their Spaces (launchSpace). Cleared when it shows something else
	// (showView). Owned by the registry goroutine.
	restoredAtLaunch bool

	// restoreSpace is the Space this window goes back to as it first shows
	// (launchSpace), or nil. Set by buildWindow and taken by showWindow, both on
	// the main thread, which owns it.
	restoreSpace *windowstate.Space

	// currentTheme is the last page-reported theme for this native window. It is
	// what showWindow paints the chrome in (through chromeTheme), and the theme
	// a window opened in this one's place starts in (connect_server.go). Owned by
	// the registry goroutine: setWindowTheme writes it there, from the control
	// endpoint's goroutines.
	currentTheme string

	// geom holds the frame this window persists, owned by the save loop. It
	// lets a maximised/fullscreen window still record a sane restore frame
	// alongside the maximised flag.
	geom *windowgeom.Tracker

	// saves debounces geometry writes (Wails fires move/resize many times per
	// drag); stopSave ends the per-window save loop when the window closes.
	saves    *windowgeom.Debouncer
	stopSave chan struct{}

	// settling is set while the close gate is running for this window, and
	// settled once it has finished and the close it re-issues may proceed to
	// teardown. They are separate because the gate can take seconds — a flush
	// waits on the page — and the window stays clickable throughout, so further
	// closes must be turned away without either starting a second gate or being
	// mistaken for a settled one. Owned by the registry goroutine.
	settling bool
	settled  bool

	// replaced holds the secrets of the pages showView has replaced in this
	// window since its current page last used its own (control.go): a replaced
	// page is still on screen, and in use, until its replacement loads, which a
	// stalled load may never do. Owned by the registry goroutine.
	replaced []replacedSecret

	// foreignToken is what the fallback bar offered to the window's latest
	// page load holds (foreign_page.go): the only bar whose buttons the app
	// answers. Owned by the registry goroutine.
	foreignToken string

	// retainBoard is set (via the registry goroutine) when this board window is
	// being taken down with the window that opened it, rather than closed on its
	// own. The difference is the whole of what the board keeps: a window put away
	// with its owner comes back with it, and one closed on its own is finished
	// with. Owned by the registry goroutine.
	retainBoard bool

	// closing is set once this window's teardown has been claimed, so only the
	// first WindowClosing for it runs one. Owned by the registry goroutine, and
	// kept on the entry rather than in the registry map because teardown removes
	// the entry from that map partway through.
	closing bool

	// flushSeq counts close-requested announcements to this window; flush is the
	// handshake awaiting the page's answer to the current one (nil between
	// handshakes). The page quotes the sequence number back, which is what stops
	// a reply to an earlier announcement from releasing a later one — the same
	// notification is issued for a quit and for an updater restart. Owned by the
	// registry goroutine.
	flushSeq int
	flush    *flushWait
}

// flushWait is one close-requested handshake with one window's page. done
// closes when the page answers; report is what that answer said, written
// before done closes and read only after it has. heard closes at each sign of
// life from the page while it works on the answer, and is replaced by a fresh
// one, so every caller waiting on the handshake hears each; it is read and
// replaced only on the registry goroutine.
type flushWait struct {
	done   chan struct{}
	report flushReport
	heard  chan struct{}
}

func newFlushWait() *flushWait {
	return &flushWait{done: make(chan struct{}), heard: make(chan struct{})}
}

// nextSignOfLife is the channel that closes at fw's page's next sign of life.
func (a *appState) nextSignOfLife(fw *flushWait) <-chan struct{} {
	var heard chan struct{}
	a.reg(func(*regState) { heard = fw.heard })
	return heard
}

// flushReport is what pages answered a close-requested announcement with:
// unsaved, how many conversations they could not confirm on disk, and edits,
// the files they hold edits to that were never saved (a copy of each is kept,
// but the file itself does not have them).
type flushReport struct {
	unsaved int
	edits   []string
}

// add folds another page's answer into r.
func (r *flushReport) add(o flushReport) {
	r.unsaved += o.unsaved
	r.edits = append(r.edits, o.edits...)
}

// regState is the registry's owned data: the open windows, and what the next
// window built inherits.
type regState struct {
	windows map[string]*winEntry

	// lastTheme is the most recent page-reported theme across all windows. It
	// seeds the native background colour of the next window built without an
	// inherited theme (e.g. a restored window), so its bare frame matches the
	// theme instead of flashing the default before the page's first paint.
	lastTheme string

	// lastZoom is the most recent page-reported UI zoom (root font-size %) across
	// all windows. It seeds the ?zoom= hint of the next window built without an
	// inherited zoom (a restored, Finder-launched, or Cmd+N window), so it opens
	// at the last-active size instead of the default. Persisted across launches
	// via workspace.json; the per-project value lives in the session.
	lastZoom int

	// lastPickerDir is the folder the most recent native path chooser picked
	// from, and where the next one opens. It is the run's browsing position
	// rather than a setting, so it is deliberately not persisted: a fresh launch
	// starts from whatever the caller suggests again. Of the three platforms
	// only macOS and Windows remember this by themselves, and both forget it the
	// moment a start directory is named, which every file chooser here does.
	lastPickerDir string

	// quitting is set once an app-wide quit has been authorised (the quit guard
	// found no busy work, or the user confirmed the discard). While set, the
	// ShouldQuitLater hook grants termination and per-window close hooks stop
	// guarding, so teardown doesn't re-prompt window by window.
	quitting bool

	// quittingInto is set once a quit into what comes next — the staged update,
	// or this app relaunched — has started what comes next and is quitting
	// (authoriseQuitInto); a second is then answered as under way.
	quittingInto bool

	// confirmingQuit is set while a quit is being decided (confirmThenQuit):
	// its busy tally and, with work running, its dialog. A quit asked for
	// meanwhile is that one.
	confirmingQuit bool

	// nativeTable is the shortcut table in force for the commands the app
	// dispatches itself, and nativeKeys the app-wide key bindings it made of it,
	// by canonical accelerator (shortcuts.go).
	nativeTable map[string][]shortcutKey
	nativeKeys  map[string]nativeAction
}

// appState owns the single desktop process and its many windows. It runs one
// Wails application and manages WebviewWindows — each a viewer pointed at a
// server — through a channel-served registry (no mutex, per the project's
// concurrency rule: one goroutine owns the maps; everyone else sends ops).
type appState struct {
	app       *application.App
	devMode   bool
	ctlPort   int
	workspace *workspaceStore
	// remoteFrames keeps the frames of windows onto servers by URL on this
	// machine, rather than in a session another machine's windows share.
	remoteFrames *remoteFrames

	// gpuPolicy is the WebKitGTK hardware-acceleration policy applied to every
	// visible viewer window; gpuNote is the one-line reason to log at startup.
	// Both are resolved ONCE here in newAppState (webviewenv.LinuxWebviewGpuAcceleration
	// reads the env override and probes /dev/dri + /proc), so every window gets
	// the same policy and the logged reason provably matches what the windows
	// applied — instead of each window and the startup log independently
	// re-evaluating the decision (which also did that filesystem I/O on every
	// window open, on macOS/Windows too).
	gpuPolicy application.WebviewGpuPolicy
	gpuNote   string

	regOps chan func(*regState)
	ids    chan string

	// connOps serves the app's connection to this machine's server
	// (server_conn.go), found through connectOpts. onAttached, when set, is
	// told each time the app attaches; it is read on the connection's
	// goroutine, so set it there.
	connOps     chan func(*connState)
	connectOpts machineserver.ConnectOptions
	onAttached  func()
	// holdKick and holdSync drive the goroutine that holds the session each
	// window shows (window_holds.go).
	holdKick chan struct{}
	holdSync chan chan struct{}
	// retargets counts the retargets under way (retarget), each of which
	// reaches the registry after its caller has returned, so whatever ends the
	// registry can wait them out first.
	retargets sync.WaitGroup
	// serverBuild is the build of server the app uses (machineserver.BuildOf
	// its bundled server); "" is its own version.
	serverBuild string

	// locale is the shell's UI language and catalogue (see locale.go).
	locale atomic.Pointer[appLocale]
	// menuBar is the application menu, and menuLabels every item in it whose
	// label is a message, so a language change can relabel them. Both are
	// written while the menu is built, before any page can report a language,
	// and read on the main thread afterwards.
	menuBar    *application.Menu
	menuLabels []menuLabel
	// menuShortcuts is every menu item whose key is a shortcut-table command's,
	// by command id, and startupShortcuts the table the menu is built with
	// (shortcuts.go). Both are written before the menu is built and read on the
	// main thread afterwards.
	menuShortcuts    map[string]*application.MenuItem
	startupShortcuts map[string][]shortcutKey
	// launched is set once the app has started, before which there is no main
	// thread to relabel the menus on (relabelMenus).
	launched atomic.Bool
	// relaunchOffer is the relaunch on offer, while the binaries the app launched
	// from are another build now (binary_watch.go), or nil.
	relaunchOffer atomic.Pointer[relaunchOffer]

	// finder finds the servers other computers announce (discover.go).
	finder *lanFinder
}

func newAppState(devMode int) *appState {
	gpuEnabled, gpuNote := webviewenv.LinuxWebviewGpuAcceleration()
	a := &appState{
		devMode:      devMode != 0,
		workspace:    newWorkspaceStore(),
		remoteFrames: newRemoteFrames(),
		gpuPolicy:    linuxGpuPolicy(gpuEnabled),
		gpuNote:      gpuNote,
		regOps:       make(chan func(*regState), 32),
		ids:          make(chan string),
		connectOpts:  machineserver.ConnectOptions{Start: startServer},
		serverBuild:  bundledServerBuild(),
		finder:       newLANFinder(),
	}
	a.startConn()
	go func() {
		// Seed lastTheme from the persisted last-used theme so the very first
		// window built this launch (before any page has reported) paints its bare
		// frame to match instead of flashing the dark default (see workspace.go).
		st := &regState{windows: map[string]*winEntry{}, lastTheme: a.workspace.loadLastTheme(), lastZoom: a.workspace.loadLastZoom()}
		for op := range a.regOps {
			op(st)
		}
	}()
	go func() {
		for i := 1; ; i++ {
			a.ids <- "w" + strconv.Itoa(i)
		}
	}()
	return a
}

// reg runs fn against the registry on its owning goroutine and waits for it.
func (a *appState) reg(fn func(*regState)) {
	done := make(chan struct{})
	a.regOps <- func(st *regState) {
		fn(st)
		close(done)
	}
	<-done
}

// window returns the entry for id, or nil.
func (a *appState) window(id string) *winEntry {
	var e *winEntry
	a.reg(func(st *regState) { e = st.windows[id] })
	return e
}

// openerFrame is the live frame of the window that asked for a new one, or the
// zero frame when there is no longer such a window. What a panel measured in
// that window's page is relative to, so it is read at the moment the new window
// is built rather than when the request arrived.
//
// Must be called on the main thread: Position and Size read live native state.
func (a *appState) openerFrame(id string) core.WindowState {
	if id == "" {
		return core.WindowState{}
	}
	e := a.window(id)
	if e == nil || e.win == nil {
		return core.WindowState{}
	}
	x, y := e.win.Position()
	w, h := e.win.Size()
	return core.WindowState{X: x, Y: y, Width: w, Height: h, HasPos: true}
}

// singleInstanceID is the unique key for the single-instance lock. A second
// `juggler-app` launch fails to acquire it, hands its argv to the first
// instance (onSecondInstance), and exits — so one process owns all windows.
// Matches the .app bundle identifier (MAC_BUNDLE_ID in the Makefile).
const singleInstanceID = "studio.juggler.juggler"

// The Linux names a desktop shell matches a window by. GTK4 shows no icon a
// program sets itself: a shell finds the window's icon through the .desktop
// file packaging/linux/install.sh writes, named after linuxApplicationID and
// matching linuxProgramName (the Wayland app_id and X11 WM_CLASS) by
// StartupWMClass. The program name also names the directory WebKitGTK keeps
// the windows' storage in, so it stays "Juggler" rather than taking the id.
// install.sh and the Makefile's LINUX_APP_ID spell the same values
// (TestLinuxDesktopNamesAgree).
const (
	linuxApplicationID = "studio.juggler.Juggler"
	linuxProgramName   = "Juggler"
)

// singleInstanceOptions is the single-instance lock to ask Wails for, or none
// when the platform cannot provide one (unavailable, from
// singleInstanceUnavailable). Wails ends the launch on any failure to take the
// lock other than finding it held, so a lock that cannot be had is not asked
// for: the app starts without one, and a later launch is a second app rather
// than a hand-off to this one.
func singleInstanceOptions(unavailable error, onSecondInstance func(application.SecondInstanceData)) *application.SingleInstanceOptions {
	if unavailable != nil {
		logf("single instance: no lock (%v); a second launch will be a second app", unavailable)
		return nil
	}
	return &application.SingleInstanceOptions{
		UniqueID:               singleInstanceKey(),
		OnSecondInstanceLaunch: onSecondInstance,
		// What a launch that finds an app running tells it of itself, beside its
		// argv: its version, so a running app of another version can say so
		// (onSecondInstance). An older app ignores it.
		AdditionalData: map[string]string{launcherVersionKey: core.Version},
	}
}

// launcherVersionKey is the version a second launch hands the running app, in
// SecondInstanceData.AdditionalData.
const launcherVersionKey = "version"

// handOffNotice is what a window opened for a second launch says, when that
// launch was of another version than this running app: the user started one
// version and is looking at another, which only quitting this one changes.
// Empty when the versions are the same, or the launch did not say.
func (a *appState) handOffNotice(data application.SecondInstanceData) string {
	launched := data.AdditionalData[launcherVersionKey]
	if launched == "" || launched == core.Version {
		return ""
	}
	logf("second instance: launched version %s, handed to this running app, version %s", launched, core.Version)
	return a.tr(msg.New("Juggler {running} was already running, so it opened this window in place of Juggler {launched}. Quit Juggler and open it again to use {launched}.",
		"running", core.Version, "launched", launched))
}

// initApplication constructs the single Wails application with the
// single-instance guard installed. It MUST be called before the caller reaches
// for the server: if this is a second instance, application.New notifies the
// first instance with our argv and os.Exit()s from inside this call — doing it
// first means a redundant second launch never starts or attaches to anything.
// Also wires the quit-time hook and the native menu (neither needs a window).
func (a *appState) initApplication() {
	// Route Wails' own logger/errors/warnings/panics into jlog. Without this a
	// production build discards them (default logger is io.Discard, no
	// ErrorHandler), so a failed window launch — including Wails' internal
	// os.Exit(1) fatal path — produces no output at all. See wailsLogHandlers.
	wailsLogger, onWailsError, onWailsWarn, onWailsPanic := wailsLogHandlers()
	a.app = application.New(application.Options{
		Name:           "Juggler",
		Description:    "AI Code Agent",
		Logger:         wailsLogger,
		LogLevel:       slog.LevelDebug,
		ErrorHandler:   onWailsError,
		WarningHandler: onWailsWarn,
		PanicHandler:   onWailsPanic,
		SingleInstance: singleInstanceOptions(singleInstanceUnavailable(), a.onSecondInstance),
		Mac: application.MacOptions{
			// Many windows in one process: don't let Cocoa terminate us when a
			// single window closes. We quit explicitly when the last one goes
			// (handleWindowClosed) — there's no hidden engine window here to
			// keep the count above zero, so without that we'd linger invisibly.
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		// Guard every quit: if any window's server still has a turn in flight,
		// ask first (see busy_guard.go). The request is held open meanwhile, so
		// a logout waits for the answer instead of being cancelled.
		ShouldQuitLater: a.shouldQuitLater,
		// The same snapshot the macOS terminate hook takes, on the platforms that
		// have no such hook. Wails runs this first in its own teardown, before it
		// closes the windows — which is the last moment the open set is still the
		// set the user left.
		OnShutdown: a.onShutdown,
		// Widen the frameless window's edge-resize band (see resizeHandleFlags).
		Flags: resizeHandleFlags(),
		// A foreign page's fallback bar presses its buttons through the bridge
		// (foreign_page.go).
		RawMessageHandler: a.handleRawMessage,
		// What a shell matches the window's .desktop entry, and so its icon, by.
		Linux: application.LinuxOptions{ApplicationID: linuxApplicationID, ProgramName: linuxProgramName},
		Windows: application.WindowsOptions{
			AdditionalBrowserArgs: []string{"--disable-logging"},
			// Signing out or shutting down quits through the same shutdown as
			// Exit, so the whole window set is what comes back (busy_guard.go).
			WndProcInterceptor: a.interceptWndProc,
		},
	})

	// On quit: snapshot the still-open window set (so Cmd+Q with several windows
	// restores all of them, not just whatever survived a teardown race), then
	// let the server go. macOS terminate ([NSApp terminate:]) doesn't reliably
	// return from app.Run(), so the post-Run cleanup can be skipped on a Cmd+Q —
	// this hook fires first. A crash or kill that bypasses it ends the held
	// attachment with the process, which the server sees at once.
	a.app.Event.OnApplicationEvent(events.Mac.ApplicationWillTerminate, func(_ *application.ApplicationEvent) {
		// Mark teardown authoritatively: any termination path that reached here is
		// really quitting (not just the ShouldQuitLater-guarded ones). onSecondInstance
		// reads this to ignore a relaunch hand-off routed to us while we're dying —
		// servicing it would build a window against a collapsing Cocoa layer and
		// present the corrupt/blank frame seen on a quick quit-then-relaunch.
		a.reg(func(st *regState) { st.quitting = true })
		a.persistWorkspaceSync()
		a.saveAllWindowGeometry()
		a.detachServer()
	})

	// A folder dropped on the Dock icon, or sent here by Finder's "Open With".
	// macOS delivers these by Apple Event, so they never reach the launch flags
	// — this is the only place they arrive.
	a.app.Event.OnApplicationEvent(events.Common.ApplicationOpenedWithFile, func(event *application.ApplicationEvent) {
		var quitting bool
		a.reg(func(st *regState) { quitting = st.quitting })
		if quitting {
			return
		}
		a.openDroppedFolder(event.Context().Filename())
	})

	afterAppInit(a.host())
	a.loadStartupShortcuts()
	installAppMenu(a, a.devMode)
	a.startNativeShortcuts()
}

// run opens windows for the given specs and runs the event loop. Blocks on the
// calling (main) goroutine. initApplication must have run first.
//
// The first spec becomes the initial window, built BEFORE Run so the app never
// starts with zero windows (a zero-window launch makes Cocoa exit immediately).
// It is always built — as its stand-in when it cannot be shown. The rest are
// opened once the app has launched, unless the first stopped at a server of
// another version: no window can open until it is restarted, so the first
// window's stand-in holds their places and opens them once it is.
//
// restoring says the specs are the last launch's windows (startupSpecs), which
// then go back to the Spaces they were left on (launchSpace).
func (a *appState) run(specs []windowSpec, restoring bool) error {
	if len(specs) == 0 {
		specs = []windowSpec{{}}
	}
	launch := windowOpts{restoring: restoring}
	plan := a.planWindow(specs[0], launch)
	rest := specs[1:]
	if si := plan.view.standIn; si != nil && si.kind == standInMismatch {
		held := *si
		held.held = rest
		plan.view.standIn, rest = &held, nil
	}
	initial := a.buildPlanned(plan)

	// Take up the settings' UI language from the first window's session, ahead
	// of its page, which reports the same thing once it loads (controlLocale).
	// A stand-in's static page has no server and leaves this to the next window.
	if plan.view.serverURL != "" {
		go a.adoptLocale(plan.view.serverURL, startupLocale())
	}

	// Crash loudly if the initial window never becomes visible (e.g. the webview
	// fails to realise but reports no error), instead of lingering invisibly.
	// windowUp is closed once the window is confirmed visible; we consult it after
	// the loop returns to distinguish a real exit from a silent never-showed one.
	windowUp := make(chan struct{})
	go a.watchWindowStartup(initial, windowUp)
	a.watchBinaries()

	a.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
		// A language adopted before launch has not reached the menus yet.
		a.launched.Store(true)
		a.relabelMenus()
		// The initial window is materialised by Wails during startup in its own
		// goroutine (go window.Run()). A hidden initial window can be revealed
		// directly. On Windows the window is logically created visible, but the
		// vendored Wails version omits WS_VISIBLE at CreateWindowEx and waits for
		// WebView2 navigation before calling ShowWindow. Wait until the native frame
		// exists, then reveal it without racing Run into creating a second impl.
		if platformWindowHidden {
			application.InvokeAsync(func() {
				// A panic while showing the first window would otherwise die in this
				// Wails-owned callback goroutine; make it a visible crash instead.
				defer func() {
					if r := recover(); r != nil {
						fatalf("panic while showing initial window: %v", r)
					}
				}()
				if a.fitWindowToScreens(initial) {
					initial.triggerSave()
				}
				a.showWindow(initial)
			})
		} else {
			go a.revealInitialWindowWhenReady(initial, windowUp)
		}
		for _, s := range rest {
			a.openWindow(s, launch)
		}
	})

	err := a.app.Run()
	// The GTK loop has returned. If it did so before the initial window was ever
	// confirmed visible, this is the silent failure: the loop exits cleanly
	// (status 0) having presented nothing. Turn it into a loud crash rather than a
	// success. A window that showed at least once (windowUp closed) exiting is a
	// normal quit.
	select {
	case <-windowUp:
	default:
		fatalf("%s\n(the GUI event loop exited with err=%v)", webviewenv.UnavailableMessage(
			"the GUI event loop exited before the initial window ever became visible"), err)
	}
	return err
}

// startupSpecs decides which windows to open at launch. An explicit --url or
// --project opens exactly that one window; with neither, it restores the last
// open set (falling back to a single window on the server's page when there's
// nothing saved). restoring reports the restored set.
func (a *appState) startupSpecs(rawURL, project string) (specs []windowSpec, restoring bool) {
	if u := strings.TrimSpace(rawURL); u != "" {
		return []windowSpec{{url: normalizeURL(u)}}, false
	}
	if strings.TrimSpace(project) != "" {
		return []windowSpec{{project: project}}, false
	}
	if specs := a.workspace.load(); len(specs) > 0 {
		return specs, true
	}
	return []windowSpec{{}}, false
}

// onSecondInstance handles a redundant `juggler-app` launch routed to us by the
// single-instance manager. It parses the second instance's argv for --url /
// --project, then raises the existing window for that identity if one is open,
// or opens a fresh window onto it. Runs on the single-instance listener
// goroutine; all window work is marshalled to the main thread.
func (a *appState) onSecondInstance(data application.SecondInstanceData) {
	// If we're already tearing down, do NOT service the hand-off. On a quick
	// quit-then-relaunch the new process can route its argv to us while our
	// Cocoa layer is collapsing; any window opened here comes up as a corrupt or
	// tiny blank frame. Ignore it — the second instance has already exited, so the
	// user's next launch starts a clean process once we're gone.
	var quitting bool
	a.reg(func(st *regState) { quitting = st.quitting })
	if quitting {
		logf("second instance: ignoring hand-off during shutdown")
		return
	}

	rawURL, project := parseLaunchArgs(data.Args)
	logf("second instance: url=%q project=%q", rawURL, project)
	// A window this opens says so when the launch was of another version; one
	// it only raises cannot.
	opts := windowOpts{notice: a.handOffNotice(data)}

	// A bare relaunch (no --url/--project — the exe or a shortcut opened again,
	// or the Windows taskbar's New Window task) asks for another window, so it
	// opens one, as Session ▸ New Window does, however many are already open.
	// macOS never gets here for a Dock or Finder open: LaunchServices activates
	// the running app instead of starting a second process. Its Dock menu's New
	// Window opens a window the same way (openWindowFromDockMenu).
	if rawURL == "" && project == "" {
		logf("second instance: opening a new window (bare relaunch)")
		openNewWindow(a, windowSpec{}, opts)
		return
	}

	var spec windowSpec
	if rawURL != "" {
		spec = windowSpec{url: normalizeURL(rawURL)}
	} else {
		spec = windowSpec{project: project}
	}
	// Raise an already-open window for this identity rather than duplicating it;
	// a project window's identity is independent of which server hosts it, so we
	// can match without resolving the server first.
	if e := a.windowBySpec(spec); e != nil {
		raiseWindow(e, "")
		logf("second instance: raised existing window for %+v", spec.entry())
		return
	}
	logf("second instance: opening new window for %+v", spec.entry())
	openNewWindow(a, spec, opts)
}

// focusWindowBySpec raises and focuses the open window viewing the given
// identity, returning true if one was found.
func (a *appState) focusWindowBySpec(spec windowSpec) bool {
	return focusEntry(a.windowBySpec(spec))
}

// windowBySpec is the open main window viewing the given identity, or nil.
func (a *appState) windowBySpec(spec windowSpec) *winEntry {
	var match *winEntry
	a.reg(func(st *regState) {
		for _, w := range st.windows {
			// A board shares its owner's identity but is not a window onto that
			// project in the sense a launch or a drop means.
			if isBoardRole(w.role) {
				continue
			}
			if w.view.spec.sameView(spec) {
				match = w
				break
			}
		}
	})
	return match
}

// focusEntry un-minimises, shows and focuses the given window entry, returning
// true when e is non-nil.
func focusEntry(e *winEntry) bool {
	if e == nil {
		return false
	}
	application.InvokeAsync(func() {
		e.win.Restore() // un-minimise if needed
		e.win.Show()
		e.win.Focus()
	})
	return true
}

// windowPlan is a window resolved and ready to show: the view it shows (with
// no secret yet — one is minted for each page load) and, for a window built
// for it, the frame it opens at.
type windowPlan struct {
	view     windowView
	opts     windowOpts
	saved    core.WindowState
	hasSaved bool
}

// planWindow resolves spec (resolveWindow) and reads the frame its window opens
// at. A server that cannot be had, and a server by URL that does not answer,
// plan the window's stand-in; a session the server will not open plans the
// server's own page, saying why. A window opened only on a server already
// running (opts.noStart) that finds none plans the stand-in for a server run
// elsewhere, still not running. Blocking, so never on the main thread.
func (a *appState) planWindow(spec windowSpec, opts windowOpts) windowPlan {
	p := windowPlan{view: windowView{spec: spec}, opts: opts}
	serverURL, server, err := a.resolveWindow(spec, !opts.noStart)
	var failed *openFailedError
	switch {
	case errors.As(err, &failed):
		logf("window for %+v: %v; showing the server's page", spec.entry(), err)
		p.view.spec = windowSpec{}
		p.opts.notice = failed.notice(a)
		serverURL, server = failed.serverURL, failed.server
	case err != nil && opts.noStart && errors.Is(err, machineserver.ErrNoServer):
		logf("window for %+v: %v; starting none", spec.entry(), err)
		return planStandIn(p, lostElsewhereStandIn(true))
	case err != nil:
		logf("window for %+v: %v", spec.entry(), err)
		return planStandIn(p, standInFor(err))
	}
	// A board on a server by URL is a view of a conversation in the session its
	// opener shows there, not of the server's sessions page at its address.
	if spec.isURL() && opts.isPinboard() && opts.sessionPage != "" {
		serverURL = opts.sessionPage
		p.view.machine = opts.sessionMachine
	}
	// The server records a project in the recents when it starts its session;
	// one found already running is recorded here, so a folder opened in its
	// own window always reaches the picker's recents.
	if p.view.spec.project != "" {
		a.rememberRecentProject(p.view.spec.project)
	}
	saved, hasSaved, reached := a.openingState(p.view.spec, serverURL, opts.role())
	if !reached {
		// Opened where a window onto that server was last left, as the window it
		// stands in for would have been.
		p = planStandIn(p, unreachableStandIn(spec.url, true))
		p.saved, p.hasSaved = a.remoteFrame(spec, roleMain)
		return p
	}
	p.view.serverURL, p.view.server, p.saved, p.hasSaved = serverURL, server, saved, hasSaved
	// A server by URL that answered is one the server chooser lists from now
	// on (lanFinder.remember); one that never has would cost every ask a probe.
	if spec.isURL() {
		a.finder.remember(spec.url, "")
	}
	// A main window on a server by URL shows its sessions page framed in this
	// machine's, where it can be; a board shows that server's own page.
	if spec.isURL() && p.opts.role() == roleMain {
		p.view = a.framedPageView(spec, serverURL, !opts.noStart)
		if si := p.view.standIn; si != nil {
			return planStandIn(p, si)
		}
	}
	return p
}

// planStandIn plans si in place of the window p was for. A stand-in is a main
// window whatever it stands in for, so it carries only the opener's appearance:
// what its Try again opens is a window onto the spec it is filed under.
func planStandIn(p windowPlan, si *standIn) windowPlan {
	p.view.standIn = si
	p.opts = windowOpts{theme: p.opts.theme, mode: p.opts.mode, zoom: p.opts.zoom}
	return p
}

// buildPlanned builds the window p plans, without showing it. Safe before
// app.Run() (the initial window) or, on the main thread, after it.
func (a *appState) buildPlanned(p windowPlan) *winEntry {
	return a.buildWindow(p.view, p.saved, p.hasSaved, p.opts)
}

// openWindow opens a new window onto spec: it resolves it and reads its frame
// off the main thread (planWindow), then builds and shows it on the main
// thread.
func (a *appState) openWindow(spec windowSpec, opts windowOpts) {
	opts.theme = normaliseTheme(opts.theme)
	opts.mode = normaliseMode(opts.mode)
	go func() {
		p := a.planWindow(spec, opts)
		why := "opened dynamically"
		if si := p.view.standIn; si != nil {
			why = "opened " + si.kind + " stand-in"
		}
		application.InvokeAsync(func() {
			e := a.buildPlanned(p)
			a.showWindow(e)
			// Don't let a dynamically-opened window fail to appear silently.
			go a.warnIfWindowNeverVisible(e, why)
		})
	}()
}

// openWindowForProject opens a window onto a project: a folder dropped with no
// window to take it, after openDroppedFolderInWindow has found none open on it
// to raise. A page's new window opens through the control endpoint
// (controlNewWindow, openNewWindow), which raises one open on the project the
// same way; a page's pick of a project in its own window attaches it
// (controlAttach).
func (a *appState) openWindowForProject(project string, opts windowOpts) {
	a.openWindow(windowSpec{project: project}, opts)
}

// openDroppedFolder handles a folder dropped on the Dock icon, or opened from
// Finder's "Open With" — macOS delivers those as an Apple Event rather than on
// the command line, so they arrive here and not through the launch flags. No
// window is implied by the gesture, so any empty one will do.
func (a *appState) openDroppedFolder(path string) {
	a.openDroppedFolderInWindow(a.emptyMainWindow(), []string{path})
}

// openDroppedFolderInWindow opens what was dropped, preferring the window it was
// dropped on. A nil window means the gesture named none.
//
// Three outcomes, in the order a user would expect:
//
//  1. A window is already on that project. Raise it: one project has one
//     window, and a second onto the same session is never what the gesture
//     meant.
//  2. The window that took the drop is empty. Fill it, by handing the page an
//     announcement — the server's page opens the folder's session and asks
//     for it in this window (controlAttach). Leaving a blank window next to a
//     new one is the shabbier answer.
//  3. Otherwise open a window for it.
func (a *appState) openDroppedFolderInWindow(e *winEntry, paths []string) {
	folder := droppedProjectFolder(paths)
	if folder == "" {
		return
	}
	if a.focusWindowBySpec(windowSpec{project: folder}) {
		return
	}
	if e != nil && e.win != nil {
		focusEntry(e)
		e.win.ExecJS("window.dispatchEvent(new CustomEvent('juggler:folder-dropped',{detail:{path:" +
			jsString(folder) + "}}))")
		return
	}
	a.openWindowForProject(folder, windowOpts{})
}

// emptyMainWindow returns an open app window showing no project — this
// machine's server's page — or nil. A board is not a candidate: it is a view of
// a conversation, with nowhere to put a project; nor is a stand-in, whose page
// opens nothing.
func (a *appState) emptyMainWindow() *winEntry {
	var match *winEntry
	a.reg(func(st *regState) {
		best := -1
		for _, w := range st.windows {
			if v := w.view; isBoardRole(w.role) || v.standIn != nil || v.spec.isURL() || v.spec.project != "" {
				continue
			}
			if n := winNum(w.id); n > best {
				best, match = n, w
			}
		}
	})
	return match
}

func normaliseTheme(theme string) string {
	if _, ok := themeColours[theme]; ok {
		return theme
	}
	return ""
}

// normaliseMode validates a theme *mode* hand-off value. Unlike normaliseTheme
// (which only accepts concrete paintable themes), 'system' is a valid mode: it
// is what lets an 'auto' opener hand its mode to a child window. Anything else,
// including an empty value, yields "".
func normaliseMode(mode string) string {
	switch mode {
	case "system", "light", "dark":
		return mode
	default:
		return ""
	}
}

// startupPrefs decides the theme, mode and zoom a window opens with, from the
// two things that can have an opinion:
//
//   - opts: the opener's hand-off (Session ▸ New Window, the page's open-in-new-
//     window, a detach). It wins.
//   - lastTheme/lastZoom: the freshest values any window of this app reported,
//     this session or a previous launch. The fallback for a launch with no
//     opener at all (Finder, restore).
//
// Both are per machine, as the theme mode and zoom themselves are (the machine
// realm of the server's settings.json): every window wears the same ones, and
// these only seed the frames painted before the page has read them.
//
// theme is a colour to paint the bare frame with before the page's first paint;
// mode is the user's selection, so a 'system' opener hands 'system' on rather
// than collapsing the child to a concrete colour. Empty/zero results mean "say
// nothing", which leaves a first-ever launch following the OS and the default
// size.
func startupPrefs(opts windowOpts, lastTheme string, lastZoom int) (theme, mode string, zoom int) {
	theme = normaliseTheme(opts.theme)
	if theme == "" {
		theme = lastTheme
	}
	mode = normaliseMode(opts.mode)
	zoom = opts.zoom
	if zoom <= 0 {
		zoom = lastZoom
	}
	return theme, mode, zoom
}

func (a *appState) setWindowTheme(e *winEntry, theme string) (application.RGBA, bool) {
	theme = normaliseTheme(theme)
	if theme == "" {
		return application.RGBA{}, false
	}
	changed, quitting := false, false
	a.reg(func(st *regState) {
		quitting = st.quitting
		if e != nil {
			e.currentTheme = theme
		}
		// Remember the freshest theme so the next window built without an
		// inherited one paints its bare frame to match (see buildWindow's bgTheme).
		if st.lastTheme != theme {
			st.lastTheme = theme
			changed = true
		}
	})
	// Persist across launches so a restored window's first frame matches, too.
	// Only on an actual change — the page reports its theme on every load — and
	// never once a quit is authorised (see persistThemeOrZoom).
	if persistThemeOrZoom(changed, quitting) {
		a.workspace.saveTheme(theme)
	}
	return themeColours[theme], true
}

// pickerDirectory returns where the last native path chooser picked from, or ""
// if none has yet this run.
func (a *appState) pickerDirectory() string {
	var dir string
	a.reg(func(st *regState) { dir = st.lastPickerDir })
	return dir
}

// setPickerDirectory records where a native path chooser just picked from, so
// the next one opens there. It is one position for the whole app, not one per
// window or per project: a chooser is a place you were, and the window you
// happened to open it from is not what you remember about it.
func (a *appState) setPickerDirectory(dir string) {
	if dir == "" {
		return
	}
	a.reg(func(st *regState) { st.lastPickerDir = dir })
}

// setWindowZoom records the freshest page-reported UI zoom, so the next window
// built without an inherited zoom opens at the last-active size. Unlike theme it
// touches no native window (zoom is a web-only root font-size); it just tracks
// the inheritance seed and persists it across launches. A non-positive value is
// ignored. The zoom itself is a machine preference in the server's settings.json;
// this is only the seed a new window's first frame is painted at.
func (a *appState) setWindowZoom(zoom int) {
	if zoom <= 0 {
		return
	}
	changed, quitting := false, false
	a.reg(func(st *regState) {
		quitting = st.quitting
		if st.lastZoom != zoom {
			st.lastZoom = zoom
			changed = true
		}
	})
	// Only on an actual change — the page reports its zoom on every load — and
	// never once a quit is authorised (see persistThemeOrZoom).
	if persistThemeOrZoom(changed, quitting) {
		a.workspace.saveZoom(zoom)
	}
}

// persistThemeOrZoom reports whether a page-reported theme or zoom is saved to
// the workspace. Pages keep reporting as teardown begins, after the quit's own
// synchronous snapshot (persistWorkspaceSync) is written. These saves are
// fire-and-forget, so one started then is cut short by the process exiting:
// the value is lost anyway, and the write's temp file is stranded beside the
// workspace.
func persistThemeOrZoom(changed, quitting bool) bool {
	return changed && !quitting
}

// cascadeStep is the down-right nudge applied when a new window would open
// exactly on top of an existing one.
const cascadeStep = 30

// cascadeFrom offsets (x, y) down-right until it no longer coincides with an
// already-open window's top-left, so a new window doesn't perfectly cover an
// existing one (e.g. a second window for the same project, which shares the
// session's saved geometry). It reads each open window's LIVE position — never a
// cached snapshot, which would drift the moment the user moved a window and let
// the new one stack exactly on top. Bounded so it can't march a window
// off-screen.
//
// Must run on the main thread, since reading native window positions does;
// buildWindow's dynamic-window path (the only caller that can collide) already
// runs there, and the very first window has no peers to collide with.
func (a *appState) cascadeFrom(x, y int) (int, int) {
	return cascade(x, y, a.openWindowOrigins())
}

// cascade is cascadeFrom against a given set of taken top-left corners.
func cascade(x, y int, taken map[[2]int]bool) (int, int) {
	for i := 0; i < 10 && taken[[2]int{x, y}]; i++ {
		x += cascadeStep
		y += cascadeStep
	}
	return x, y
}

// openWindowOrigins returns the current top-left of every open window, keyed for
// O(1) collision lookup. The registry snapshot is taken first (off the window
// objects) so the registry goroutine isn't held while the native Position()
// calls run. Caller must be on the main thread.
func (a *appState) openWindowOrigins() map[[2]int]bool {
	var wins []*application.WebviewWindow
	a.reg(func(st *regState) {
		for _, w := range st.windows {
			if w.win != nil {
				wins = append(wins, w.win)
			}
		}
	})
	origins := make(map[[2]int]bool, len(wins))
	for _, w := range wins {
		x, y := w.Position()
		origins[[2]int{x, y}] = true
	}
	return origins
}

// takesFolderDrops is whether a window showing v has native folder drop on:
// only one showing this machine's server's page, where a dropped folder opens
// its project — not one framing another server's, whose projects are there. A project's window leaves drops to its composer; a window on a
// server by URL is on another machine, where this machine's paths mean nothing;
// a stand-in's page opens nothing.
func takesFolderDrops(v windowView) bool {
	return v.standIn == nil && !v.spec.isURL() && strings.TrimSpace(v.spec.project) == ""
}

// syncFileDrop keeps native file drop as takesFolderDrops says for v, what the
// window shows, deduped against what the window was last told.
func (a *appState) syncFileDrop(e *winEntry, v windowView) {
	if e == nil || e.win == nil {
		return
	}
	want := takesFolderDrops(v)
	changed := false
	a.reg(func(st *regState) {
		if e.fileDrop == want {
			return
		}
		e.fileDrop = want
		changed = true
	})
	if changed {
		// Does its own main-thread hop.
		e.win.SetEnableFileDrop(want)
	}
}

// droppedProjectFolder picks the folder to open from what was dropped.
//
// One item only: a multi-item drop names no single project, and picking the
// first would be a guess the user cannot see being made. A dropped FILE is read
// as its containing folder — dragging a file from a project you want to open is
// a near miss, not a mistake worth refusing.
func droppedProjectFolder(paths []string) string {
	if len(paths) != 1 {
		return ""
	}
	path := strings.TrimSpace(paths[0])
	if path == "" {
		return ""
	}
	info, err := os.Stat(path)
	if err != nil {
		return ""
	}
	if info.IsDir() {
		return path
	}
	return filepath.Dir(path)
}

// jsString renders s as a JavaScript string literal for an ExecJS payload. A
// path can hold quotes and backslashes, and JSON's escaping is JavaScript's.
func jsString(s string) string {
	encoded, err := json.Marshal(s)
	if err != nil {
		return `""`
	}
	return string(encoded)
}

// rememberRecentProject records an opened project folder in the user-level
// recents list the sessions page offers. The machine server records a project
// when it starts its session; a window onto one already running is recorded
// here. The path is expanded and absolutised to dedupe against the absolute
// paths the server stores. Best-effort: a failure only costs a missing recents
// entry, so errors are ignored.
func (a *appState) rememberRecentProject(project string) {
	project = strings.TrimSpace(project)
	if project == "" {
		return
	}
	abs, err := filepath.Abs(userpaths.ExpandHome(project))
	if err != nil {
		return
	}
	store, err := core.NewRecentsStore()
	if err != nil {
		return
	}
	_ = store.Add(abs)
}

// pageOf is the page window id loads to show v, and the title the window
// wears until that page reports its own: a stand-in's page, which the control
// endpoint serves, or the page v's server serves, told what opts say.
func (a *appState) pageOf(id string, v windowView, opts windowOpts) (pageURL, title string) {
	if v.standIn != nil {
		return a.standInPageURL(id, v.secret), a.tr(v.standIn.windowTitle)
	}
	opts.external = v.remotePage()
	if v.framed != "" {
		opts.server, opts.serverName, opts.frameCtl = v.framed, v.framedName, a.controlBase(id, v.frameSecret)
	}
	page := windowPageURL(v.serverURL, a.controlBase(id, v.secret), opts)
	if opts.enterTicket != "" {
		page = enterPageURL(page, opts.enterTicket)
	}
	return page, a.tr(appWindowTitle)
}

// enterPageURL is page, a page of a server by URL, reached on ticket: by that
// server's /pair/enter, which spends the ticket, gives the window the device's
// cookie, and goes on to page's path and query.
func enterPageURL(page, ticket string) string {
	u, err := url.Parse(page)
	if err != nil {
		return page
	}
	return u.Scheme + "://" + u.Host + "/pair/enter?ticket=" + url.QueryEscape(ticket) + "&next=" + url.QueryEscape(u.RequestURI())
}

// buildWindow constructs a WebviewWindow showing view, and registers it,
// without showing it. Safe to call before app.Run() (initial window) or, on the
// main thread, after it (dynamic windows). Show it with showWindow once the app
// has launched. What it shows changes in place from then on (showView).
func (a *appState) buildWindow(view windowView, saved core.WindowState, hasSaved bool, opts windowOpts) *winEntry {
	id := <-a.ids
	view.secret = mintControlSecret()
	if view.framed != "" {
		view.frameSecret = mintControlSecret()
	}

	// Resolve the startup appearance before building the URL/options, from what
	// this window inherits (see startupPrefs).
	var lastTheme string
	var lastZoom int
	a.reg(func(st *regState) { lastTheme, lastZoom = st.lastTheme, st.lastZoom })
	startupTheme, startupMode, startupZoom := startupPrefs(opts, lastTheme, lastZoom)

	resolved := opts
	resolved.theme, resolved.mode, resolved.zoom = startupTheme, startupMode, startupZoom
	fullURL, title := a.pageOf(id, view, resolved)

	// Resolve the native background colour to paint before the page's first
	// frame. On Windows the window is created visible (platformWindowHidden is
	// false), so Wails fills the bare frame with options.BackgroundColour on
	// WM_ERASEBKGND until WebView2 paints; left unset that fill is black, which
	// shows as a flash. Match it to the theme startupPrefs resolved — the
	// opener's, else the app's last — so a restored window comes up in the colour
	// it was left in; the app's dark default covers a first-ever launch that has
	// neither.
	bgTheme := startupTheme
	if bgTheme == "" {
		bgTheme = "dark"
	}

	// Place the window at the geometry saved in this project's session (passed in
	// by the caller, read from the server), else over the panel a board was
	// popped out of, else at a centred default (see openingFrame). The opener's
	// frame is read live, which is why this is on the main thread.
	//
	// Wails fills its screen cache inside Run(), so the initial window — built
	// before Run — is placed against no screens at all and PlaceVisible cannot
	// judge it — neither for reachability nor for size. fitWindowToScreens
	// re-checks the live frame once the app is up, before the window is
	// revealed; this log line is what says which of the two decided the outcome.
	screens := a.app.Screen.GetAll()
	frame := openingFrame(saved, hasSaved, opts, a.openerFrame(opts.openedBy), screens)
	place := windowgeom.PlaceVisible(frame, screens)
	logf("placing window %s: saved=%s screens=%s → %s", id, describeFrame(frame), describeScreens(screens), describePlacement(place))
	width, height := place.Width, place.Height
	posX, posY := place.X, place.Y
	initialPos, startState := place.Position, place.State
	// Don't stack a new window exactly on top of an open one (e.g. a second
	// window for the same project, which shares the session's geometry): nudge it
	// down-right until its top-left no longer coincides with another window.
	if initialPos == application.WindowXY {
		posX, posY = a.cascadeFrom(posX, posY)
		place.X, place.Y = posX, posY
	}

	win := a.app.Window.NewWithOptions(application.WebviewWindowOptions{
		// Startup placeholder only — the page reports its session path via the
		// loopback control endpoint (action=title) once loaded, so the macOS
		// "Window" menu names each window by the project it views.
		Title:           title,
		URL:             fullURL,
		Width:           width,
		Height:          height,
		MinWidth:        minWindowWidth,
		MinHeight:       minWindowHeight,
		X:               posX,
		Y:               posY,
		InitialPosition: initialPos,
		Screen:          place.Screen,
		StartState:      startState,
		Hidden:          platformWindowHidden,
		Frameless:       platformFrameless,
		// Theme-matched bare-frame fill (see bgTheme above) so a window shown
		// before its first paint doesn't flash black. On macOS applyWindowChrome
		// repaints the NSWindow too; this covers Windows/Linux where it's a no-op.
		BackgroundColour: themeColours[bgTheme],
		// File drop is on for a window showing this machine's server's page and
		// off otherwise (takesFolderDrops), and syncFileDrop keeps it that way as
		// the window changes state.
		//
		// The two drag mechanisms cannot coexist. Native drop is the only way to
		// learn a dropped folder's PATH — WebKit withholds it from the page for
		// every file drag, so text/uri-list and text/plain both come back empty —
		// but on macOS it works by putting a drag destination above the webview,
		// and a drag has exactly one destination: what that overlay takes, the
		// page never sees.
		//
		// Off is therefore the right default, and what makes it safe to switch on
		// here is that the two states want opposite things and never overlap. With
		// no project there is no composer, so nothing in the page wants a file
		// drag, and a dropped folder is the fastest way into a project. With a
		// project open, HTML5 drop reaches the page again and the composer's own
		// dragover/drop listeners handle image and file drops as before. (The
		// Wails runtime cancels the drop while the flag is off; the composer
		// re-enables it — see installFileDropGuard in composer.js.)
		//
		// What the overlay catches arrives back here through the page: the native
		// side hands the paths to window._wails.handlePlatformFileDrop, which the
		// server's page (web/machine/sessions-page.js) implements and reports to
		// the "folder-dropped" window-control action.
		EnableFileDrop: takesFolderDrops(view),
		Mac: application.MacWindow{
			// An empty unified toolbar, transparent and full-size, so the page
			// draws the whole window: AppKit insets the traffic lights from the
			// corner, clear of a project border, and centres them in a title bar
			// as tall as the page's header. The gutter the header leaves for them
			// is --window-traffic-light-gutter (web/css/tokens/scale.css).
			TitleBar: application.MacTitleBar{
				AppearsTransparent:   true,
				HideTitle:            true,
				HideToolbarSeparator: true,
				FullSizeContent:      true,
				UseToolbar:           true,
				ToolbarStyle:         application.MacToolbarStyleUnified,
			},
			// Escape belongs to the page. Left to AppKit, a fullscreen window
			// drops out of fullscreen on the same press that stops a turn or
			// closes a menu — through cancelOperation:, or, with the message box
			// focused, through the command WebKit runs for the key. The page
			// leaves fullscreen itself, through the control endpoint's
			// "unfullscreen", only when nothing else wanted the key
			// (escape-behaviour.js).
			DisableEscapeExitsFullscreen: true,
		},
		// WebviewGpuPolicy: hardware-accelerated compositing when a working GL
		// stack is detected, else software (Never) — resolved once and stored on
		// appState.gpuPolicy (see newAppState). Forcing acceleration on a
		// broken/absent GL stack (VM software GL, no DRI, headless) fails during
		// webview realisation, the native window never comes up, and the startup
		// watchdog FATALs — so the decision only returns Always on positive
		// evidence (a usable DRI render node + display; only a machine whose sole
		// render node is the NVIDIA proprietary driver stays software), and
		// JUGGLER_WEBVIEW_GPU overrides it. Software rendering re-rasterises the
		// UI's continuous animations (the busy spinner) on the main thread every
		// frame, pinning a CPU core while work is in flight; acceleration
		// composites them on the GPU and frees the main thread.
		Linux: application.LinuxWindow{
			WebviewGpuPolicy: a.gpuPolicy,
		},
		Windows: application.WindowsWindow{DisableFramelessWindowDecorations: false},
	})
	if win == nil {
		fatalf("Window.NewWithOptions returned nil for %s (url=%s) — the native window could not be created", id, fullURL)
	}

	// The recent-conversation switcher's ⌃Tab and the ⌘1–9 that raise the app's
	// Nth window are bound app-wide, not here, so moving one in Settings moves
	// it in every window at once (shortcuts.go). They are claimed natively
	// rather than by the page, so they reach every window whatever it shows and
	// wherever focus is in it — a page framed in another, a pin's own frame, a
	// stand-in, another machine's page — and WKWebView swallows ⌃Tab before page
	// JS on macOS.

	openerRestored := false
	if opts.openedBy != "" {
		a.reg(func(st *regState) {
			if opener := st.windows[opts.openedBy]; opener != nil {
				openerRestored = opener.restoredAtLaunch
			}
		})
	}
	standIn := view.standIn != nil
	e := &winEntry{
		id:               id,
		win:              win,
		view:             view,
		role:             opts.role(),
		board:            opts.board,
		openedBy:         opts.openedBy,
		restoredAtLaunch: opts.restoring && !opts.isPinboard() && !standIn,
		restoreSpace:     launchSpace(saved, hasSaved, opts, openerRestored, standIn),
		fileDrop:         takesFolderDrops(view), // matches EnableFileDrop in the options above
		sizeDefaulted:    frame.Width <= 0 || frame.Height <= 0,
		unplaced:         builtUnplaced(view),
		geom:             windowgeom.NewTracker(windowgeom.Seed(place), a.app.Screen.GetAll),
		saves:            windowgeom.NewDebouncer(),
		stopSave:         make(chan struct{}),
		currentTheme:     startupTheme,
	}
	a.reg(func(st *regState) { st.windows[id] = e })
	a.kickWindowHolds()
	// The open set changed — remember it so a launch with neither --url nor --project restores it.
	a.persistWorkspace()

	// Persist geometry on every move/resize (debounced) so the window reopens
	// where the user left it, regardless of how the app exits.
	go a.saveLoop(e)
	win.OnWindowEvent(events.Common.WindowDidMove, func(_ *application.WindowEvent) { e.triggerSave() })
	win.OnWindowEvent(events.Common.WindowDidResize, func(_ *application.WindowEvent) { e.triggerSave() })

	// A page that is not Juggler's gets a bar to move the window by, and on
	// Windows and Linux to close it by (foreign_page.go).
	if loaded, ok := pageLoadedEvent(); ok {
		win.OnWindowEvent(loaded, func(_ *application.WindowEvent) { a.offerForeignPageBar(e) })
	}

	// Settle the close before the window can be torn down: flushing the page's
	// drafts needs a live webview, and this hook is the last point in the close
	// that still has one. It cancels, settles on its
	// own goroutine, and re-issues the close — which then falls straight through
	// here. See close_gate.go.
	win.RegisterHook(events.Common.WindowClosing, func(ev *application.WindowEvent) {
		if a.closeReady(e) {
			return
		}
		ev.Cancel()
		if a.claimSettle(e) {
			go a.settleThenClose(e)
		} else {
			logf("window %s: close ignored: its close gate is still running", e.id)
		}
	})
	win.OnWindowEvent(events.Common.WindowClosing, func(_ *application.WindowEvent) {
		a.handleWindowClosed(e)
	})

	return e
}

// triggerSave wakes the window's save loop. Non-blocking — coalesces a burst
// of move/resize events into one debounced write.
func (e *winEntry) triggerSave() {
	e.saves.Trigger()
}

// saveLoop writes this window's settled geometry after each burst of
// move/resize events. It returns when stopSave is closed; handleWindowClosed
// performs the authoritative final save before closing it, so there's nothing
// left to flush here. Runs on its own goroutine for the window's lifetime.
func (a *appState) saveLoop(e *winEntry) {
	e.saves.Run(e.stopSave, func() {
		if s, ok := a.currentWindowState(e); ok {
			a.storeFrame(context.Background(), e, s)
		}
	})
}

// currentWindowState reads the window's geometry/state, marshalling onto the
// main thread because that is the only place Wails answers the native getters
// correctly. Returns (zero, false) when there is nothing worth writing — see
// windowgeom.Tracker.Capture — so a good saved frame is never overwritten with
// junk from a window that isn't ready or has already gone. The frame carries the
// Space the window is on (window_spaces.go), read at the same moment.
func (a *appState) currentWindowState(e *winEntry) (core.WindowState, bool) {
	type res struct {
		s  core.WindowState
		ok bool
	}
	done := make(chan res, 1)
	application.InvokeAsync(func() {
		s, ok := e.geom.Capture(e.win)
		if ok {
			s.Space = windowSpaceNow(e.win)
		}
		done <- res{s, ok}
	})
	r := <-done
	return r.s, r.ok
}

// showWindow makes a built window visible and paints its native chrome. Must
// run on the main thread, after the application has finished launching.
func (a *appState) showWindow(e *winEntry) {
	if !a.showOnSavedSpace(e) {
		e.win.Show()
	}
	// In dev mode, enable the WKWebView inspector so the native right-click menu
	// (which the web layer only lets through in dev — see context-menu-service.js)
	// carries "Inspect Element". Done here, once the window has a native handle.
	// No-op off macOS. Outside dev mode the page suppresses the native menu
	// entirely, so a half-populated menu can never appear.
	if a.devMode {
		enableWebInspector(e.win)
	}
	applyWindowChrome(e.win, themeColours[a.chromeTheme(e)])
	// Once shown it has its native frame, whose corners say how round the
	// next window's border is drawn (windowHostQuery).
	noteWindowCornerRadius(e.win)
}

// windowTheme is the last theme e's page reported, or "" before any has. Read on
// the registry goroutine, which owns the field — the page's reports write it
// from the control endpoint's HTTP goroutines while the main thread paints.
func (a *appState) windowTheme(e *winEntry) string {
	var theme string
	a.reg(func(*regState) { theme = e.currentTheme })
	return theme
}

// chromeTheme is the theme to paint e's native chrome in: the last one its page
// reported, else dark.
func (a *appState) chromeTheme(e *winEntry) string {
	theme := a.windowTheme(e)
	if theme == "" {
		theme = "dark"
	}
	return theme
}

// claimClose gives exactly one caller the right to tear e down, reporting
// whether this one won it. Claimed on the registry goroutine, which owns
// winEntry's shared fields.
func (a *appState) claimClose(e *winEntry) bool {
	first := false
	a.reg(func(*regState) {
		first = !e.closing
		e.closing = true
	})
	return first
}

// onShutdown records the workspace and lets the server go as the app goes
// down. Wails runs it first in its own teardown, before it closes the
// windows — which is the last moment the open set is still the set the user
// left, and the last moment a window's own teardown could still be racing the
// process.
//
// It does the same work as the macOS terminate hook, and both are registered
// because neither covers the other: [NSApp terminate:] does not reliably return
// through Wails' teardown, and Linux and Windows have no terminate event at all.
// Running twice costs a second snapshot of a set that has not changed.
func (a *appState) onShutdown() {
	a.reg(func(st *regState) { st.quitting = true })
	a.persistWorkspaceSync()
	a.saveAllWindowGeometry()
	a.detachServer()
}

// quitGeometryBudget bounds how long a quit waits for the windows' final
// geometry writes. Each goes to a local server that answers in milliseconds; the
// budget only stops one that has gone quiet from holding up the quit.
const quitGeometryBudget = time.Second

// saveAllWindowGeometry records every open window's frame (see storeFrame) and
// waits for the writes. It runs at quit, before the app lets the server go,
// because nothing later can: a window's own final write in handleWindowClosed
// never happens on a quit — Wails drops its windows before their close events
// reach them. Without it the frame a window reopens at is whatever its last
// move or resize wrote, however long ago.
func (a *appState) saveAllWindowGeometry() {
	var wins []*winEntry
	a.reg(func(st *regState) {
		for _, e := range st.windows {
			// Only a frame with somewhere to go.
			if frameHomeOf(e.view) != frameKeptNowhere {
				wins = append(wins, e)
			}
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), quitGeometryBudget)
	defer cancel()
	var wg sync.WaitGroup
	for _, e := range wins {
		s, ok := a.currentWindowState(e)
		if !ok {
			continue
		}
		wg.Go(func() { a.storeFrame(ctx, e, s) })
	}
	wg.Wait()
}

// markBoardsClosingWith works out what a window closing means for the boards
// around it, and marks them. Runs on the registry goroutine, which owns every
// field it reads and writes.
//
// It answers with the board windows this one opened, which go down with it: a
// board is a view of a conversation, and one whose window has gone has nothing
// left to reveal into. Marking them is what tells each one, when its own close
// arrives, that it is being put away rather than finished with — see
// boardFinishedWith, which reads the mark.
//
// Ownership is by opener, never by server. Two main windows on one project share
// a server URL, so a server match cannot tell one window's boards from the
// other's — it would take both down and leave the surviving window without the
// board it was using.
//
// Nothing happens while the app is quitting: at quit the boards are going anyway,
// and the window teardowns race the process, so a board taken down by the window
// that happened to close first would be indistinguishable from one closed on
// purpose.
func markBoardsClosingWith(st *regState, e *winEntry) (boards []*winEntry) {
	if st.quitting {
		return nil
	}
	for _, w := range st.windows {
		if w.openedBy != e.id || w.board == "" {
			continue
		}
		w.retainBoard = true
		boards = append(boards, w)
	}
	// A settled order, so a test and a user get the same one.
	sort.Slice(boards, func(i, j int) bool { return boards[i].id < boards[j].id })
	return boards
}

// boardFinishedWith reports whether the window closing is a detached board the
// user is done with, which is the one case where what it holds is discarded.
//
// A board closed on its own is finished with. Every other way a board window
// ends — the window it came from closing, the app quitting — is it being put
// away, and it keeps its tabs and its frame so it comes back as it was. Both of
// those are already marked by the time a board's own close runs:
// markBoardsClosingWith sets retainBoard before it closes the boards going down
// with their opener, and a quit sets st.quitting before any window tears down.
func (a *appState) boardFinishedWith(e *winEntry) bool {
	if e == nil || e.board == "" {
		return false
	}
	finished := false
	a.reg(func(st *regState) { finished = !st.quitting && !e.retainBoard })
	return finished
}

// forgetFinishedBoard drops what a board window held, when the window closing
// is one the user is finished with (boardFinishedWith): its tabs, from the
// session, and its frame. A board onto a server by URL has its frame on this
// machine, so it goes here.
func (a *appState) forgetFinishedBoard(e *winEntry) {
	if !a.boardFinishedWith(e) {
		return
	}
	v := a.viewOf(e)
	forgetBoard(v.serverURL, v.machine, e.board)
	if v.spec.isURL() {
		a.remoteFrames.forget(remoteFrameSlot(v.spec), e.role)
	}
}

// handleWindowClosed removes the closed window, takes its boards with it, and
// quits the app when no windows remain. Closing a window stops nothing on the
// server: a session lives while it has viewers. Runs on the Wails
// WindowClosing goroutine.
func (a *appState) handleWindowClosed(e *winEntry) {
	// WindowClosing can arrive more than once for the same window: the close gate
	// re-issues the close it cancelled, and both of this window's listener
	// registrations answer the same event. Only the first tears the window down —
	// a repeat would close stopSave twice, which panics.
	if !a.claimClose(e) {
		return
	}
	// Authoritative final geometry write, while the window is still readable
	// (its native getters work until Wails' built-in listener destroys it). A
	// pending debounced write may not have fired yet, so capture and post now;
	// then stop the save loop. currentWindowState no-ops if the window is already gone, leaving the
	// last good write intact.
	if s, ok := a.currentWindowState(e); ok {
		a.storeFrame(context.Background(), e, s)
	}
	// Waited on rather than left to a goroutine, and kept up here beside the
	// geometry write: everything this window still owes the session is written
	// before anything below can take the process down.
	a.forgetFinishedBoard(e)
	close(e.stopSave)

	remaining := -1
	// The boards this window opened, which go with it.
	var boards []*winEntry
	a.reg(func(st *regState) {
		delete(st.windows, e.id)
		remaining = len(st.windows)
		boards = markBoardsClosingWith(st, e)
	})
	a.kickWindowHolds()
	for _, b := range boards {
		win := b.win
		application.InvokeAsync(func() { win.Close() })
	}
	// Persist the shrunken set (so a closed window doesn't reappear next launch).
	// When this was the last window the set is now empty; persistWorkspace skips
	// the empty write, preserving the previous set for restore.
	a.persistWorkspace()
	if remaining == 0 {
		// The last window already passed its own close gate, which asked what a
		// quit asks (confirmCloseEndingTheApp), so the quit it triggers must
		// not re-prompt: authorise it up front.
		a.reg(func(st *regState) { st.quitting = true })
		application.InvokeAsync(func() { a.app.Quit() })
	}
}

// armFlushWait registers a close-requested handshake for e and returns the token
// the page must quote back, plus the handshake its answer completes. Returns an
// empty token, and nothing to wait on, when the window is no longer registered
// or its page cannot answer (cannotAnswerFlush) — so a quit with a stand-in
// open costs no timeout.
//
// A handshake already awaiting a reply is joined rather than replaced. Two
// callers can want the same window flushed at once — the gate closing that one
// window, and a quit sweeping every window — and the page can only answer what
// it was last told. Re-arming would raise the sequence number under the reply
// already on its way, so the answer would be refused as stale, and the page's
// signs of life with it, and the first waiter would wait out a silence for a
// reply that had already come. Sharing the handshake releases both on that one
// reply.
func (a *appState) armFlushWait(e *winEntry) (string, *flushWait) {
	fresh := newFlushWait()
	token := ""
	var fw *flushWait
	a.reg(func(st *regState) {
		w := st.windows[e.id]
		if w == nil || cannotAnswerFlush(w) {
			return
		}
		if w.flush == nil {
			w.flushSeq++
			w.flush = fresh
		}
		fw = w.flush
		token = strconv.Itoa(w.flushSeq)
	})
	if token == "" {
		return "", nil
	}
	return token, fw
}

// releaseFlushWait completes the handshake for e when token names the current
// announcement, recording what the page reported, and unblocking whoever is
// waiting to close or quit. Anything else — a stale sequence number, a repeat
// of one already answered — is ignored: the waiter keeps waiting, for the
// page's answer to the current announcement or its silence.
func (a *appState) releaseFlushWait(e *winEntry, token string, report flushReport) {
	a.reg(func(st *regState) {
		w := st.windows[e.id]
		if w == nil || w.flush == nil || token != strconv.Itoa(w.flushSeq) {
			logf("window %s: ignored a draft-flush reply (token %q) that answers no pending close", e.id, token)
			return
		}
		report.unsaved = max(report.unsaved, 0)
		w.flush.report = report
		close(w.flush.done)
		w.flush = nil
	})
}

// noteFlushAlive records the page's sign of life on the handshake for e — it
// received the announcement token names and is still working on its answer —
// so whoever waits on it keeps waiting. One quoting any other announcement is
// ignored, quietly: beats cross the answer in flight as a matter of course.
func (a *appState) noteFlushAlive(e *winEntry, token string) {
	a.reg(func(st *regState) {
		w := st.windows[e.id]
		if w == nil || w.flush == nil || token != strconv.Itoa(w.flushSeq) {
			return
		}
		close(w.flush.heard)
		w.flush.heard = make(chan struct{})
	})
}

// notifyWindowCloseRequested tells one webview that its native window is about to
// close, giving page-owned state a chance to flush before teardown. It returns
// the handshake the page's report completes; the caller does the waiting, so
// several windows can flush concurrently.
//
// Nothing here can be inferred from ExecJS returning: it only schedules the
// script (ExecJS → InvokeSync → InvokeAsync → an async WKWebView evaluate), so
// the page's replies — /drafts-flushing as it works, /drafts-flushed when done
// — are the only real evidence it received the announcement and flushed.
func (a *appState) notifyWindowCloseRequested(e *winEntry) *flushWait {
	if e == nil || !canAnnounceClose(e) {
		return nil
	}
	token, fw := a.armFlushWait(e)
	if token == "" {
		return nil
	}
	announceCloseRequested(e, token)
	return fw
}

// canAnnounceClose reports whether e has a webview to announce a close to;
// announceCloseRequested dispatches the announcement to e's page, which says it
// is working on /drafts-flushing every beatMs and answers on /drafts-flushed,
// quoting token on both. Variables so a test can stand a page in.
var (
	canAnnounceClose       = func(e *winEntry) bool { return e.win != nil }
	announceCloseRequested = func(e *winEntry, token string) {
		script := "window.dispatchEvent(new CustomEvent('juggler:window-close-requested'," +
			"{detail:{ackToken:'" + token + "',beatMs:" + strconv.FormatInt(closeFlushBeat.Milliseconds(), 10) + "}}))"
		application.InvokeAsync(func() { e.win.ExecJS(script) })
	}
)

// notifyAllWindowsCloseRequested dispatches the close-requested lifecycle event
// to every live window and waits for them all to report back before returning,
// so app-wide termination can't outrun a page still writing its drafts to disk.
// It returns what the pages reported across every window: the conversations
// they could not confirm on disk, and the files they hold unsaved edits to, in
// window order.
//
// Every window is notified first, then all are waited on at once: the flushes
// are independent, so N silent windows cost one silence rather than N.
func (a *appState) notifyAllWindowsCloseRequested() flushReport {
	var wins []*winEntry
	a.reg(func(st *regState) { wins = sortedWindows(st) })

	waits := make([]*flushWait, len(wins))
	for i, e := range wins {
		waits[i] = a.notifyWindowCloseRequested(e)
	}

	reports := make([]flushReport, len(wins))
	var wg sync.WaitGroup
	for i, fw := range waits {
		wg.Go(func() { reports[i] = a.awaitFlush(wins[i].id, fw) })
	}
	wg.Wait()
	var report flushReport
	for _, r := range reports {
		report.add(r)
	}
	return report
}

// flushSilence starts one wait for a page's next sign of life: expired fires
// once closeFlushSilence has passed, and stop ends the wait early. A variable
// so a test decides when a page has been silent too long.
var flushSilence = func() (expired <-chan time.Time, stop func()) {
	t := time.NewTimer(closeFlushSilence)
	return t.C, func() { t.Stop() }
}

// awaitFlush blocks until the page answers the handshake fw, and returns what
// the answer reported. A nil fw means there was nothing to notify.
//
// It waits as long as the page shows it is alive and working (noteFlushAlive),
// however long that is: a flush is slow on a loaded machine or behind a busy
// worker, and its answer is the only word on whether the user's typing is on
// disk. The page bounds its own waits on its workers, by their silence, and one
// whose worker is wedged or whose disk is full answers with the conversations
// it could not save.
//
// Only a page silent for closeFlushSilence — never reached, or gone or wedged
// since — counts as nothing unsaved, and is only logged. There is nothing a
// question could save then: keeping the window would hold up every close and
// quit on a page that can never answer.
func (a *appState) awaitFlush(id string, fw *flushWait) flushReport {
	if fw == nil {
		return flushReport{}
	}
	for {
		heard := a.nextSignOfLife(fw)
		select {
		case <-fw.done:
			return fw.report
		default:
		}
		expired, stop := flushSilence()
		select {
		case <-fw.done:
			stop()
			return fw.report
		case <-heard:
			stop()
		case <-expired:
			logf("window %s went %s without a sign of life during its draft flush; closing anyway", id, closeFlushSilence)
			return flushReport{}
		}
	}
}

// sortedWindows returns the open window entries in stable open order
// (ascending window number). Must run on the registry goroutine, inside a reg
// op.
func sortedWindows(st *regState) []*winEntry {
	ids := make([]string, 0, len(st.windows))
	for id := range st.windows {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return winNum(ids[i]) < winNum(ids[j]) })
	wins := make([]*winEntry, 0, len(ids))
	for _, id := range ids {
		wins = append(wins, st.windows[id])
	}
	return wins
}

// persistWorkspace records the current open-window set asynchronously.
func (a *appState) persistWorkspace() { a.persistWorkspaceTo(false) }

// persistWorkspaceSync records it and waits for the write (used at quit).
func (a *appState) persistWorkspaceSync() { a.persistWorkspaceTo(true) }

// restorableSpecs is the open windows, in open order, that a next launch should
// bring back.
//
// Three kinds are left out. A --url window points at an externally-supplied or
// ephemeral address that won't be valid next launch (see windowSpec; load()
// ignores them too) — a server the user connected to is kept. An empty window
// views no session (windowSpec.restorable). And a window is
// remembered as the project it views, which is not what a detached board is:
// two boards on two conversations of one project are one entry, and neither of
// them is the pin it was opened on. There is nothing here to restore a board
// from, rather than a preference not to. A stand-in holding the places of
// windows a launch has yet to open (standIn.held) keeps them, after its own.
//
// Must run on the registry goroutine.
func restorableSpecs(st *regState) []windowSpec {
	var specs []windowSpec
	for _, w := range sortedWindows(st) {
		if isBoardRole(w.role) || !w.view.spec.restorable() {
			continue
		}
		specs = append(specs, w.view.spec)
		if w.view.standIn != nil {
			specs = append(specs, w.view.standIn.held...)
		}
	}
	return specs
}

// persistWorkspaceTo snapshots the open windows (in open order) and writes them
// as the workspace set. An empty set is never written — that keeps the last
// non-empty set on disk so closing the final window (which quits the app) still
// restores it next launch.
//
// Once a quit is authorised only the synchronous snapshot taken at quit writes.
// Teardown closes every window one by one, and each close would otherwise queue
// a save of a smaller set behind the whole one.
func (a *appState) persistWorkspaceTo(sync bool) {
	var specs []windowSpec
	quitting := false
	a.reg(func(st *regState) {
		quitting = st.quitting
		specs = restorableSpecs(st)
	})
	if quitting && !sync {
		return
	}
	if len(specs) == 0 {
		return
	}
	entries := make([]workspaceEntry, len(specs))
	for i, s := range specs {
		entries[i] = s.entry()
	}
	if sync {
		a.workspace.flush(entries)
	} else {
		a.workspace.save(entries)
	}
}

// winNum extracts the monotonic counter from a "wN" window id, for stable
// open-order sorting of the workspace set.
func winNum(id string) int {
	n, _ := strconv.Atoi(strings.TrimPrefix(id, "w"))
	return n
}

// viewOf is what window e shows now (windowView).
func (a *appState) viewOf(e *winEntry) windowView {
	var v windowView
	a.reg(func(*regState) { v = e.view })
	return v
}
