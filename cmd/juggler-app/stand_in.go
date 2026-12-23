//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"cmp"
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/machineserver"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/webui"
	"juggler/internal/logpaths"
	"juggler/internal/pagetmpl"
	"juggler/web"
)

// A window that cannot show what it is for shows a stand-in for it: a static
// page saying why, with buttons that post to this window's control endpoint. There is no server to serve it from — that is usually what is
// wrong — so the control endpoint serves it itself (serveStandIn), under the
// same window shell as the sessions page (web/shell/), whose header bar is
// what a frameless window is dragged, resized and closed by. The cases:
//
//   - a server by URL that does not answer (unreachable), or that answers but
//     whose window the user stopped reconnecting: Try again, or Cancel, which
//     shows this machine's own page instead — and, while macOS refuses this
//     app the local network, saying so, a way to the setting that lets it on;
//   - this machine's server, which could not be reached or started (failed):
//     Try again, or quit;
//   - this machine's server, or the window's session on it, gone under a live
//     window (lost): Try again, which finds or starts a server and reopens the
//     session — or, for a server this app did not start (one run in a
//     terminal), only finds it, with Start a server beside it;
//   - this machine's server running another version, in use — what a restart
//     would stop (machineserver.Occupancy) is listed (mismatch): Restart
//     server, or quit;
//   - the Juggler installed here broken: the server binary beside the app is
//     another version, or cannot be run (broken): Download Juggler, or quit
//     (and Try again, when the binary would not run).
//
// A stand-in is a view (windowView), not a window. A window opened onto
// something that cannot be shown is built showing its stand-in; a window that
// loses what it shows shows its stand-in in place (showView), and its answer —
// Try again, Start a server, Restart server, Cancel — shows what
// comes of it in that same window (retarget): the window keeps its id, its
// frame and its place in the workspace set throughout, filed under the spec
// it stands in for. Its frame is kept where that window's would be
// (frameHomeOf): on this machine for a server by URL, and nowhere for a local
// window, whose session is not there to keep it. A local window built as its
// stand-in opens at the default frame for that reason, and takes the one its
// session saved once it comes to show that session (placeFromSession).

// The kinds of stand-in.
const (
	standInUnreachable = "unreachable"
	standInFailed      = "failed"
	standInLost        = "lost"
	standInMismatch    = "mismatch"
	// standInIncompatible stands in for a window on a server by URL whose pages
	// and this app do not fit (incompatibleStandIn).
	standInIncompatible = "incompatible"
	// standInBroken stands in for a local window when the Juggler installed on
	// this computer is itself broken: its server binary is another version, or
	// cannot be run (brokenInstallStandIn, brokenBinaryStandIn).
	standInBroken = "broken"
	// standInRelaunch stands in for a local window whose session this
	// machine's server will not open until it is relaunched into the build
	// installed in its place (relaunchStandIn).
	standInRelaunch = "relaunch"
)

// appDownloadURL is where Juggler can be downloaded and installed again: the
// latest release of the official repo, whose installers repair an install in
// place and keep everything in the config directory.
const appDownloadURL = "https://github.com/juggler-ai/juggler/releases/latest"

var (
	failedWindowTitle       = msg.New("Server didn't start — Juggler")
	failedPageTitle         = msg.New("Couldn't reach the Juggler server")
	lostWindowTitle         = msg.New("Server stopped — Juggler")
	lostPageTitle           = msg.New("The Juggler server stopped")
	stillNotRunning         = msg.New("The Juggler server still isn't running")
	startServerLabel        = msg.New("Start a server")
	startingLabel           = msg.New("Starting…")
	sessionLostTitle        = msg.New("This session stopped")
	disconnectedWindowTitle = msg.New("Disconnected — Juggler")
	disconnectedPageTitle   = msg.New("This window stopped reconnecting")
	mismatchWindowTitle     = msg.New("Server version — Juggler")
	mismatchPageTitle       = msg.New("Another version of the Juggler server is running")
	restartServerLabel      = msg.New("Restart server")
	restartingLabel         = msg.New("Restarting…")
	quitLabel               = msg.New("Quit")
	incompatibleWindowTitle = msg.New("Update needed — Juggler")
	incompatiblePageTitle   = msg.New("This app and that Juggler server don’t fit")
	openInBrowserLabel      = msg.New("Open in browser")
	brokenWindowTitle       = msg.New("Reinstall needed — Juggler")
	brokenPageTitle         = msg.New("This Juggler installation needs to be installed again")
	downloadAppLabel        = msg.New("Download Juggler")
	reinstallKeepsData      = msg.New("Download Juggler and run its installer to repair it. Your conversations and settings are kept.")
	relaunchWindowTitle     = msg.New("Relaunch needed — Juggler")
	relaunchPageTitle       = msg.New("The Juggler server needs relaunching")
	relaunchServerLabel     = msg.New("Relaunch server")
	relaunchingLabel        = msg.New("Relaunching…")
)

// standInButton is one of a stand-in page's buttons: a form post to this
// window's control action.
type standInButton struct {
	label   msg.Message
	action  string
	primary bool
	// busy, when set, is what the button says once pressed, while the window
	// that answers it is on its way.
	busy *msg.Message
	// blocked is a button shown only while macOS refuses this app the local
	// network (standIn.localNetwork).
	blocked bool
}

// standIn is what a stand-in window says in place of the window it stands in
// for. Immutable: a window that says something else shows another view
// (showView), and the pointer is what tells one stand-in from the next
// (standingIn).
type standIn struct {
	kind        string
	windowTitle msg.Message
	title       msg.Message
	// message is the explanation, one message per paragraph.
	message []msg.Message
	buttons []standInButton
	// held are the windows this one also holds the place of, opened once it
	// is answered: the rest of a launch that stopped at a version mismatch.
	held []windowSpec
	// mismatch is a version mismatch's: the servers, and what the page says a
	// restart stops — all the restart may stop (restartServer).
	mismatch *versionMismatchError
	// relaunch is a relaunch's: the build installed, and what the page says a
	// relaunch stops — all it may stop (relaunchServer).
	relaunch *relaunchNeededError
	// startedElsewhere is a stand-in for a window onto a server this app did
	// not start — one run in a terminal. Its Try again only looks for that
	// server (windowOpts.noStart); starting one is the page's other button.
	startedElsewhere bool
	// keepTrying is an unreachable stand-in whose page keeps asking whether
	// its server answers yet (controlCheckServer), and shows it once it does.
	keepTrying bool
	// localNetwork is an unreachable stand-in, whose page says so while macOS
	// refuses this app the local network (localNetworkDenied) — read when the
	// page is drawn, and again at each of its checks — with a way to the
	// setting that lets it on (controlOpenNetworkSettings).
	localNetwork bool
}

func retryButton() standInButton {
	return standInButton{label: unreachableRetry, action: "retry-server", primary: true, busy: &unreachableTrying}
}

// cancelButton is a server by URL's stand-in's way out: the window leaves that
// server for this machine's own page (controlOpenLocal).
func cancelButton() standInButton {
	return standInButton{label: cancelLabel, action: "open-local"}
}

// unreachableStandIn stands in for a window on serverURL, a server by URL that
// does not answer. One that keeps trying is a window that could not be opened
// on it: its page goes on asking (controlCheckServer), for a server that is
// there but not yet reachable — just after launch, macOS refuses this app the
// local network for several seconds, longer than remoteReachBudget waits. One
// the user stopped reconnecting (controlServerLost ?now) waits for a click.
func unreachableStandIn(serverURL string, keepTrying bool) *standIn {
	message := []msg.Message{unreachableMessage(serverURL)}
	if keepTrying {
		message = append(message, unreachableKeepTrying)
	}
	return &standIn{
		kind:        standInUnreachable,
		windowTitle: unreachableWindowTitle,
		title:       unreachablePageTitle,
		message:     message,
		buttons: []standInButton{
			retryButton(),
			{label: openNetworkSettingsLabel, action: "open-network-settings", blocked: true},
			cancelButton(),
		},
		keepTrying:   keepTrying,
		localNetwork: true,
	}
}

// controlOpenNetworkSettings is an unreachable stand-in's "Open Privacy &
// Security settings", shown while macOS refuses this app the local network:
// System Settings, one click from Local Network. The window stays as it is.
func (a *appState) controlOpenNetworkSettings(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.standIn == nil || !v.standIn.localNetwork {
		w.WriteHeader(http.StatusConflict)
		return
	}
	if !isOpenableURL(localNetworkSettingsURL, runtime.GOOS) {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if err := openInBrowser(localNetworkSettingsURL); err != nil {
		logf("open %s: %v", localNetworkSettingsURL, err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// remoteDisconnectedStandIn stands in for a window on a server by URL whose
// reconnect the user stopped while that server still answers the app — it is
// running, and only the window's page lost its way to it — so it says that,
// not that the server cannot be reached.
func remoteDisconnectedStandIn(serverURL string) *standIn {
	return &standIn{
		kind:        standInLost,
		windowTitle: disconnectedWindowTitle,
		title:       disconnectedPageTitle,
		message: []msg.Message{msg.New("The Juggler server at {url} is running, but this window stopped trying to reconnect to it. Try again reconnects it.",
			"url", serverURL)},
		buttons: []standInButton{retryButton(), cancelButton()},
	}
}

// failedStandIn stands in for a local window when this machine's server could
// not be reached or started, for whatever reason err gives: the error itself,
// and where the server's log is. The error is the app's own English, passed as
// a parameter rather than translated, as a log line would be.
func failedStandIn(err error) *standIn {
	return &standIn{
		kind:        standInFailed,
		windowTitle: failedWindowTitle,
		title:       failedPageTitle,
		message: []msg.Message{msg.New("Juggler could not reach or start the Juggler server on this computer.\n\n{error}\n\nIts log is in:\n{dir}",
			"error", err.Error(), "dir", logpaths.LogDir())},
		buttons: []standInButton{retryButton(), {label: quitLabel, action: "quit"}},
	}
}

// lostServerStandIn stands in for a local window whose server has gone.
func lostServerStandIn() *standIn {
	return &standIn{
		kind:        standInLost,
		windowTitle: lostWindowTitle,
		title:       lostPageTitle,
		message:     []msg.Message{msg.New("The Juggler server on this computer has stopped, and this window's session with it. Try again starts the server and opens the session again.")},
		buttons:     []standInButton{retryButton()},
	}
}

// lostElsewhereStandIn stands in for a local window whose server has gone when
// this app did not start it — someone ran it in a terminal — so Try again only
// looks for it, and starting one of the app's own is the user's choice. again
// is a Try again that found none.
func lostElsewhereStandIn(again bool) *standIn {
	title := lostPageTitle
	if again {
		title = stillNotRunning
	}
	return &standIn{
		kind:        standInLost,
		windowTitle: lostWindowTitle,
		title:       title,
		message:     []msg.Message{msg.New("This window's Juggler server was started outside this app, from a terminal, and is no longer running. Start it again there and press Try again, or press Start a server to have this app run one.")},
		buttons: []standInButton{
			retryButton(),
			{label: startServerLabel, action: "start-server", busy: &startingLabel},
		},
		startedElsewhere: true,
	}
}

// lostServerStandInFor is the stand-in for a local window whose server, proc,
// has gone: Try again starts the server again only if this app started it.
func lostServerStandInFor(proc serverProc) *standIn {
	if proc.appStarted {
		return lostServerStandIn()
	}
	return lostElsewhereStandIn(false)
}

// lostSessionStandIn stands in for a window whose session has stopped on a
// server that is still running, which this app started or (startedElsewhere)
// did not.
func lostSessionStandIn(project string, startedElsewhere bool) *standIn {
	return &standIn{
		kind:             standInLost,
		windowTitle:      lostWindowTitle,
		title:            sessionLostTitle,
		message:          []msg.Message{msg.New("The session for {project} has stopped. Try again opens it again.", "project", project)},
		buttons:          []standInButton{retryButton()},
		startedElsewhere: startedElsewhere,
	}
}

// disconnectedStandIn stands in for a local window whose reconnect the user
// stopped while its server and session, as far as the app can tell, are still
// there — or the server would not say. Try again only looks for a server this
// app did not start (startedElsewhere), as the other stand-ins' does.
func disconnectedStandIn(startedElsewhere bool) *standIn {
	return &standIn{
		kind:             standInLost,
		windowTitle:      disconnectedWindowTitle,
		title:            disconnectedPageTitle,
		message:          []msg.Message{msg.New("This window stopped trying to reconnect to the Juggler server on this computer. Try again reconnects it.")},
		buttons:          []standInButton{retryButton()},
		startedElsewhere: startedElsewhere,
	}
}

// mismatchStandIn stands in for a local window when this machine's server is
// another version than this app and in use: it says both versions and
// everything a restart stops, and offers the restart.
func mismatchStandIn(e *versionMismatchError) *standIn {
	message := []msg.Message{
		msg.New("This app is version {app}, and the Juggler server running on this computer is version {server}. Juggler uses a server only of its own version.",
			"app", e.app, "server", e.server),
	}
	if stops := e.occ.Stops(); len(stops) > 0 {
		message = append(message, msg.New("Restarting the server stops:"))
		message = append(message, stops...)
	}
	return &standIn{
		kind:        standInMismatch,
		windowTitle: mismatchWindowTitle,
		title:       mismatchPageTitle,
		message:     message,
		buttons: []standInButton{
			{label: restartServerLabel, action: "restart-server", primary: true, busy: &restartingLabel},
			{label: quitLabel, action: "quit"},
		},
		mismatch: e,
	}
}

// relaunchStandIn stands in for a local window whose session this machine's
// server will not open until it is relaunched into the build installed in its
// place, while work runs in it: it says which build, and everything a relaunch
// stops, and offers the relaunch.
func relaunchStandIn(e *relaunchNeededError) *standIn {
	first := msg.New("Another build of Juggler is installed, and the Juggler server running on this computer is still the build before it. It opens no sessions until it is relaunched.")
	if e.installed != "" {
		first = msg.New("Juggler {version} is installed, and the Juggler server running on this computer is still the build before it. It opens no sessions until it is relaunched.",
			"version", e.installed)
	}
	message := []msg.Message{first}
	if stops := e.occ.Stops(); len(stops) > 0 {
		message = append(message, msg.New("Relaunching the server stops:"))
		message = append(message, stops...)
	}
	return &standIn{
		kind:        standInRelaunch,
		windowTitle: relaunchWindowTitle,
		title:       relaunchPageTitle,
		message:     message,
		buttons: []standInButton{
			{label: relaunchServerLabel, action: "relaunch-server", primary: true, busy: &relaunchingLabel},
			{label: quitLabel, action: "quit"},
		},
		relaunch: e,
	}
}

// incompatibleStandIn stands in for a window on the server by URL at origin
// whose pages and this app do not fit (serverFit), saying which wants
// updating; nil when they fit.
func incompatibleStandIn(origin string, info serverInfo) *standIn {
	server := cmp.Or(info.Name, hostOf(origin))
	version := cmp.Or(info.Version, "?")
	var message msg.Message
	switch serverFit(info) {
	case appTooOld:
		message = msg.New("The Juggler server on {server} is version {version}, which needs a newer app than this one (version {app}). Update the Juggler app to show it here, or open it in your browser, which works with any version.",
			"server", server, "version", version, "app", core.Version)
	case serverTooOld:
		message = msg.New("The Juggler server on {server} is version {version}, too old for this app (version {app}). Update Juggler on {server} to show it here, or open it in your browser.",
			"server", server, "version", version, "app", core.Version)
	default:
		return nil
	}
	return &standIn{
		kind:        standInIncompatible,
		windowTitle: incompatibleWindowTitle,
		title:       incompatiblePageTitle,
		message:     []msg.Message{message},
		buttons: []standInButton{
			{label: openInBrowserLabel, action: "open-in-browser", primary: true},
			retryButton(),
			cancelButton(),
		},
	}
}

// hostOf is serverURL's host, for naming a server that gave its machine no
// name.
func hostOf(serverURL string) string {
	if u, err := url.Parse(serverURL); err == nil && u.Host != "" {
		return u.Host
	}
	return serverURL
}

// controlOpenInBrowser is the incompatible stand-in's "Open in browser": the
// server the window is filed under, in the system browser, whose page needs no
// app at all. The window stays as it is.
func (a *appState) controlOpenInBrowser(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.standIn == nil || v.standIn.kind != standInIncompatible || !v.spec.isURL() {
		w.WriteHeader(http.StatusConflict)
		return
	}
	target := normalizeURL(v.spec.url)
	if !isOpenableURL(target, runtime.GOOS) {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if err := openInBrowser(target); err != nil {
		logf("open %s in the browser: %v", target, err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// standInFor is the stand-in for a local window whose server could not be
// had: a version mismatch's when that is what err is, and otherwise a failed
// start's. Every failure gets one, so no window ever fails to open in silence.
func standInFor(err error) *standIn {
	if r, ok := asRelaunchNeeded(err); ok {
		return relaunchStandIn(r)
	}
	if m, ok := asVersionMismatch(err); ok {
		if m.ownBinary {
			logf("this Juggler installation is broken: its server binary is %s, the app %s; offering the download", m.server, m.app)
			return brokenInstallStandIn(m)
		}
		return mismatchStandIn(m)
	}
	if serverBinaryFault(err) {
		logf("this Juggler installation is broken: its server binary will not run (%v); offering the download", err)
		return brokenBinaryStandIn(err)
	}
	return failedStandIn(err)
}

// brokenInstallStandIn stands in for a local window when the server binary
// installed beside this app is another version (versionMismatchError.ownBinary):
// typically an update that stopped part-way, having replaced the app but not
// the server. Restart server would only start that same server again, so the
// way on it offers is installing Juggler again.
func brokenInstallStandIn(e *versionMismatchError) *standIn {
	return &standIn{
		kind:        standInBroken,
		windowTitle: brokenWindowTitle,
		title:       brokenPageTitle,
		message: []msg.Message{
			msg.New("This app is version {app}, but the Juggler server installed with it is version {server}. This happens when an update stops part-way.",
				"app", e.app, "server", e.server),
			reinstallKeepsData,
		},
		buttons: []standInButton{
			{label: downloadAppLabel, action: "download-app", primary: true},
			{label: quitLabel, action: "quit"},
		},
	}
}

// brokenBinaryStandIn stands in for a local window when the server binary
// cannot be found or run at all (serverBinaryFault): missing, cut short by an
// update that stopped part-way, or refused by the system. Try again stays,
// for a binary something held only for a moment; installing again is the way
// on that does not depend on it.
func brokenBinaryStandIn(err error) *standIn {
	return &standIn{
		kind:        standInBroken,
		windowTitle: brokenWindowTitle,
		title:       brokenPageTitle,
		message: []msg.Message{
			msg.New("The Juggler server installed with this app can't be started.\n\n{error}", "error", err.Error()),
			reinstallKeepsData,
		},
		buttons: []standInButton{
			{label: downloadAppLabel, action: "download-app", primary: true},
			retryButton(),
			{label: quitLabel, action: "quit"},
		},
	}
}

// controlDownloadApp is a broken install's "Download Juggler": the latest
// release, in the system browser. The window stays as it is.
func (a *appState) controlDownloadApp(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.standIn == nil || v.standIn.kind != standInBroken {
		w.WriteHeader(http.StatusConflict)
		return
	}
	if err := openInBrowser(appDownloadURL); err != nil {
		logf("open %s in the browser: %v", appDownloadURL, err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// asVersionMismatch finds a versionMismatchError in err's chain.
func asVersionMismatch(err error) (*versionMismatchError, bool) {
	var e *versionMismatchError
	ok := errors.As(err, &e)
	return e, ok
}

// trParagraphs is the stand-in's explanation in the shell's UI language, a
// paragraph of its page per message.
func (a *appState) trParagraphs(ms []msg.Message) []string {
	parts := make([]string, 0, len(ms))
	for _, m := range ms {
		parts = append(parts, a.tr(m))
	}
	return parts
}

// pageSpecOf reports what the page in window id actually shows. A stand-in's
// page shows nothing it may act for — not the server by URL or the project it
// is filed under — so it is the zero spec with ok false. What a page may ask
// for is decided by this, not by the registry entry's spec.
func (a *appState) pageSpecOf(id string) (spec windowSpec, ok bool) {
	a.reg(func(st *regState) {
		if e := st.windows[id]; e != nil && e.view.standIn == nil {
			spec, ok = e.view.spec, true
		}
	})
	return spec, ok
}

// standInPageData is what a stand-in's page template (web/shell/stand-in.html)
// is drawn from: what the page says, in the UI language, and the window
// shell's fields (web/shell/window-shell.html).
type standInPageData struct {
	HTMLLang, UILocale string
	UICatalog          map[string]string
	Title              string
	Message            []string
	Buttons            []standInPageButton
	// CheckAction, when set, is the control path the page asks, again and
	// again, whether its server answers yet (controlCheckServer).
	CheckAction string
	// Blocked, when set, is what the page says while macOS refuses this app
	// the local network (standIn.localNetwork); BlockedHidden is whether it is
	// drawn hidden, macOS allowing the app now. The page shows or hides it,
	// and the buttons marked Blocked, as its checks say.
	Blocked       string
	BlockedHidden bool

	AssetBase, WailsBase, CSPNonce, Theme string
	// ThemeMode is always empty: a stand-in paints its window's current
	// colour (Theme), and reports no mode to the window, whose own mode it
	// does not know.
	ThemeMode string
	IsWindow  bool
	// OwnsTheme is always false: a stand-in keeps no theme or zoom of its own.
	OwnsTheme bool
}

// standInPageButton is one of the page's buttons: a form posting to Action,
// this window's control path for its action. Blocked is one shown only while
// macOS refuses this app the local network, and Hidden one drawn hidden.
type standInPageButton struct {
	Label, Action, Busy      string
	Primary, Blocked, Hidden bool
}

// standInPageTemplates are the page's template and the window shell it shares
// with the sessions page, in web.Shell.
var standInPageTemplates = []string{"shell/stand-in.html", "shell/window-shell.html"}

// standInPageURL is the URL window id, holding secret, opens its stand-in
// page on: the control endpoint's, as a window onto a server is given it.
func (a *appState) standInPageURL(id, secret string) string {
	base := a.controlBase(id, secret)
	return base + "/page?window=1&nativeCtl=" + url.QueryEscape(base) + windowHostQuery()
}

// serveStandIn answers a stand-in window's GETs, under the window's control
// path: its page (page), the window shell's files (shell/…, web.Shell, no
// templates), and the Wails runtime its header drags the window by. A page
// has no other server to load them from — that is usually what is wrong.
func (a *appState) serveStandIn(w http.ResponseWriter, r *http.Request, e *winEntry, si *standIn, sub string) {
	switch {
	case sub == "page":
		a.serveStandInPage(w, r, e, si)
	case sub == "wails/runtime.js":
		webui.ServeWailsRuntime(w, r)
	case strings.HasPrefix(sub, "shell/"):
		serveShellFile(w, r, strings.TrimPrefix(sub, "shell/"))
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// serveShellFile serves rel from web.Shell: a file, never a directory or one
// of the templates the page is drawn from.
func serveShellFile(w http.ResponseWriter, r *http.Request, rel string) {
	if strings.HasSuffix(rel, ".html") || !fs.ValidPath(rel) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if info, err := fs.Stat(web.Shell, rel); err != nil || info.IsDir() {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	// A type of its own for each web asset, not the host's MIME database's.
	if ct := webui.ContentType(rel); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFileFS(w, r, web.Shell, rel)
}

// serveStandInPage draws si's page for window e, in the shell's UI language
// and the window's theme.
func (a *appState) serveStandInPage(w http.ResponseWriter, r *http.Request, e *winEntry, si *standIn) {
	tmpl, err := pagetmpl.ParseFS(web.Shell, standInPageTemplates...)
	if err != nil {
		logf("stand-in page template: %v", err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	base := controlPath(e.id, a.viewOf(e).secret)
	// The secret is random hex, which makes a nonce as good as any.
	nonce := mintControlSecret()
	data := standInPageData{
		HTMLLang:  sourceLocale,
		Title:     a.tr(si.title),
		Message:   a.trParagraphs(si.message),
		AssetBase: base + "/shell",
		WailsBase: base,
		CSPNonce:  nonce,
		Theme:     normaliseTheme(a.windowTheme(e)),
		IsWindow:  r.URL.Query().Has("window"),
	}
	if si.keepTrying {
		data.CheckAction = base + "/check-server"
	}
	if si.localNetwork {
		data.Blocked = a.tr(localNetworkBlockedMessage(machineserver.LocalNetworkListRemovable()))
		data.BlockedHidden = !localNetworkDenied()
	}
	if cur := a.locale.Load(); cur != nil && cur.locale != sourceLocale {
		data.HTMLLang, data.UILocale, data.UICatalog = cur.locale, cur.locale, cur.catalog
	}
	for _, b := range si.buttons {
		pb := standInPageButton{Label: a.tr(b.label), Action: base + "/" + b.action, Primary: b.primary,
			Blocked: b.blocked, Hidden: b.blocked && (!si.localNetwork || data.BlockedHidden)}
		if b.busy != nil {
			pb.Busy = a.tr(*b.busy)
		}
		data.Buttons = append(data.Buttons, pb)
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	// The page carries its window's secret.
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'nonce-"+nonce+"'; "+
		"style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; "+
		"object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
	if err := tmpl.Execute(w, data); err != nil {
		logf("stand-in page: %v", err)
	}
}

// standInView is the view of a window standing in for spec with si.
func standInView(spec windowSpec, si *standIn) windowView {
	return windowView{spec: spec, standIn: si}
}

// standingIn is the showView guard for a stand-in's answer: the window still
// shows si, the stand-in that was answered.
func standingIn(si *standIn) func(windowView) bool {
	return func(now windowView) bool { return now.standIn == si }
}

// controlRetryServer is a stand-in's "Try again": another attempt at the window
// it stands in for, shown in its place — another stand-in if it still cannot
// be shown. For a server this app did not start, the attempt only looks for
// it. The page posts a form, which any reply with a body would replace, so it
// is answered 204.
func (a *appState) controlRetryServer(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.standIn == nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	a.retarget(e, standingIn(v.standIn), v.spec, windowOpts{noStart: v.standIn.startedElsewhere})
	w.WriteHeader(http.StatusNoContent)
}

// serverCheckBudget is how long one of an unreachable stand-in's checks waits
// for its server to answer. The page asks again after each (stand-in.html),
// so this bounds only how long an ask that is never answered holds it.
const serverCheckBudget = 3 * time.Second

// controlCheckServer is an unreachable stand-in's page asking whether its
// server answers yet, which it does for as long as it is shown, backing off
// between asks. When the server answers, the window does what Try again does
// and is answered {answered: true}; else {answered: false}, changing nothing,
// with localNetworkDenied saying whether macOS still refuses this app the
// local network, for the page to say so or stop saying it. Only a stand-in
// that keeps trying asks (unreachableStandIn); any other answers 409.
func (a *appState) controlCheckServer(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	si := v.standIn
	if si == nil || !si.keepTrying || !v.spec.isURL() {
		w.WriteHeader(http.StatusConflict)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), serverCheckBudget)
	defer cancel()
	if probeRemote(ctx, originOf(normalizeURL(v.spec.url)), "") == remoteSilent {
		writeJSON(w, http.StatusOK, map[string]bool{"answered": false, "localNetworkDenied": si.localNetwork && localNetworkDenied()})
		return
	}
	logf("window %s: %s answers now; opening it", e.id, v.spec.url)
	a.retarget(e, standingIn(si), v.spec, windowOpts{})
	writeJSON(w, http.StatusOK, map[string]bool{"answered": true})
}

// controlStartServer is "Start a server" on the stand-in for a server this app
// did not start: the window shows its session in the stand-in's place, on
// whatever server is running or on one this app starts. Answered 204, as Try
// again is.
func (a *appState) controlStartServer(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.standIn == nil || !v.standIn.startedElsewhere {
		w.WriteHeader(http.StatusConflict)
		return
	}
	a.retarget(e, standingIn(v.standIn), v.spec, windowOpts{})
	w.WriteHeader(http.StatusNoContent)
}

// controlRestartServer is a version mismatch's "Restart server": the server of
// the other version is stopped, every session with it, and the window shows
// its session in the stand-in's place, on the server this app starts — and the
// rest of the windows the stand-in held the place of open. A server that has
// come to hold more than the page said it would stop is left running, and the
// page is drawn again saying what it holds now.
func (a *appState) controlRestartServer(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	si := v.standIn
	if si == nil || si.kind != standInMismatch || si.mismatch == nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	theme := a.windowTheme(e)
	go func() {
		err := a.restartServer(si.mismatch)
		if now, ok := asVersionMismatch(err); ok {
			again := mismatchStandIn(now)
			again.held = si.held
			a.showView(e, standingIn(si), standInView(v.spec, again), windowOpts{})
			return
		}
		if err != nil {
			logf("restart server: %v", err)
		}
		a.retarget(e, standingIn(si), v.spec, windowOpts{})
		for _, h := range si.held {
			a.openWindow(h, windowOpts{theme: theme})
		}
	}()
	w.WriteHeader(http.StatusNoContent)
}

// controlRelaunchServer is the relaunch stand-in's "Relaunch server": this
// machine's server is relaunched into the build installed in its place, every
// session stopping with it, and the window shows its session in the
// stand-in's place, on the server that replaced it — and the rest of the
// windows the stand-in held the place of open. A server that has come to hold
// more than the page said a relaunch would stop is left running, and the page
// is drawn again saying what it holds now.
func (a *appState) controlRelaunchServer(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	si := v.standIn
	if si == nil || si.kind != standInRelaunch || si.relaunch == nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	theme := a.windowTheme(e)
	go func() {
		err := a.relaunchServer(si.relaunch)
		if now, ok := asRelaunchNeeded(err); ok {
			again := relaunchStandIn(now)
			again.held = si.held
			a.showView(e, standingIn(si), standInView(v.spec, again), windowOpts{})
			return
		}
		if err != nil {
			logf("relaunch server: %v", err)
		}
		a.retarget(e, standingIn(si), v.spec, windowOpts{})
		for _, h := range si.held {
			a.openWindow(h, windowOpts{theme: theme})
		}
	}()
	w.WriteHeader(http.StatusNoContent)
}

// controlServerLost is a window's page saying it has been reconnecting for
// long enough to stop (see web/js/services/server-lost.js). The page's word is
// not taken for it, and the window moves on only when what it shows has
// certainly gone:
//
//   - onto a server by URL, only when the server answers, within
//     remoteReachBudget, that it has forgotten the window's session
//     (probeRemote) — retired, as one left with no viewer is, or lost with a
//     server restarted under the window. Nothing the page reconnects to will
//     bring the session back, so the window shows the server's page instead,
//     still filed with the session's project, which that page opens there
//     again (controlReopen), as a launch would. A server that does not answer
//     is never given up on: it may yet, and the page, still reconnecting,
//     comes back with it;
//   - onto this machine's server, the session must be missing from the list of
//     the server process the window's page is served by (windowView.server),
//     or that process gone: no server there, one on its way out, or another in
//     its place. A server that is there but does not answer has not gone. A
//     session missing because its project's folder was moved is followed
//     instead: the window shows the project where it went (followMove).
//
// With ?now, it is the user stopping the reconnect (the overlay's Stop
// trying), and the window shows its stand-in whatever the check finds — a
// server that answers the app is no use to a page it does not answer — except
// that a forgotten session on a server by URL still goes back to the server's
// page, which opens it again. What the stand-in says is what the app found:
// a server by URL that answers is said to be running, never unreachable. A
// remote page can ask this too, which moves only its own window.
//
// Answered {replaced}: false leaves the page to its own reconnect. A stand-in
// already is one, a page the window no longer shows has been moved on already,
// and a board goes with the window that opened it; those are answered 409.
func (a *appState) controlServerLost(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	spec := v.spec
	if v.standIn != nil || e.role != roleMain {
		w.WriteHeader(http.StatusConflict)
		return
	}
	now := r.URL.Query().Has("now")
	var lost *standIn
	// A framed view's outer page is this machine's server's; the page framed
	// in it is the server by URL's, and asks on the frame secret.
	if spec.isURL() && (v.framed == "" || callerOf(r).frame) {
		if !now && v.framed != "" {
			writeJSON(w, http.StatusOK, map[string]bool{"replaced": false})
			return
		}
		page := v.serverURL
		if v.framed != "" {
			page = v.framed
		}
		ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
		defer cancel()
		answer := probeRemote(ctx, page, v.machine)
		switch {
		case answer == remoteForgotten:
			logf("window %s: %s has gone from its server; showing the server's page", e.id, v.serverURL)
			replaced := a.showView(e, showing(v), a.framedPageView(spec, spec.url, true), windowOpts{}) != ""
			writeJSON(w, http.StatusOK, map[string]bool{"replaced": replaced})
			return
		case !now:
			writeJSON(w, http.StatusOK, map[string]bool{"replaced": false})
			return
		case answer == remoteAnswered:
			lost = remoteDisconnectedStandIn(spec.url)
		default:
			lost = unreachableStandIn(spec.url, false)
		}
	} else {
		lost = lostServerStandInFor(v.server)
		c, gone := a.serverOfWindow(v.server)
		if !gone {
			running, answered, relaunch := a.sessionRunning(c, v.serverURL)
			switch {
			case answered && !running && a.followMove(e, v, c):
				writeJSON(w, http.StatusOK, map[string]bool{"replaced": true})
				return
			case relaunch:
				if r, ok := asRelaunchNeeded(relaunchNeededOf(c, nil)); ok {
					lost = relaunchStandIn(r)
				} else {
					lost = lostSessionStandIn(spec.project, !v.server.appStarted)
				}
			case answered && !running:
				lost = lostSessionStandIn(spec.project, !v.server.appStarted)
			case !now:
				writeJSON(w, http.StatusOK, map[string]bool{"replaced": false})
				return
			default:
				lost = disconnectedStandIn(!v.server.appStarted)
			}
		}
	}
	logf("window %s: %s lost; showing its stand-in", e.id, v.serverURL)
	if a.showView(e, showing(v), standInView(spec, lost), windowOpts{}) == "" {
		w.WriteHeader(http.StatusConflict)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"replaced": true})
}

// followMove shows, in local window e, the project v's session was on where
// that project has moved to, when it has: the machine server retired the
// session to move the project's folder, and opened it again at the new path
// (machineserver/relocate.go). A move still under way is waited for. Reports
// whether the window was moved on; false leaves it to its stand-in.
func (a *appState) followMove(e *winEntry, v windowView, c *machineserver.Client) bool {
	if v.spec.project == "" {
		return false
	}
	dest, moved, err := c.MovedTo(v.spec.project)
	if err != nil || !moved {
		return false
	}
	sess, err := a.openSessionFor(c, dest)
	if err != nil {
		logf("window %s: %s moved to %s, which could not be opened: %v", e.id, v.spec.project, dest, err)
		return false
	}
	logf("window %s: %s moved to %s; following it", e.id, v.spec.project, dest)
	next := windowView{spec: windowSpec{project: dest}, serverURL: strings.TrimSuffix(c.SessionURL(sess), "/"), server: v.server}
	return a.showView(e, showing(v), next, windowOpts{}) != ""
}

// serverOfWindow finds proc, the server process a local window's page is
// served by: a client of it, or gone true when it has gone — no server there, one on its
// way out, or another process in its place. A server that cannot be told
// either way (it was reached but did not answer) is reported there, with a
// nil client whose sessions sessionRunning cannot read.
func (a *appState) serverOfWindow(proc serverProc) (c *machineserver.Client, gone bool) {
	if c := a.attachedClient(); c != nil && procOf(c) == proc {
		return c, false
	}
	found, err := machineserver.Connect(machineserver.ConnectOptions{ConfigDir: a.connectOpts.ConfigDir})
	switch {
	case err == nil:
		if procOf(found) == proc {
			return found, false
		}
		return nil, true
	case machineserver.ServerGoing(err):
		return nil, true
	default:
		return nil, false
	}
}

// sessionRunning reports whether the session serverURL shows (its project's
// link) is running on c's server, and whether the server answered (never, for
// a nil c). The server's own page is always there while the server is. The
// session is whichever the project has: one opened since the window's was is
// the window's too, as its page will find when it reconnects. relaunch is a
// session that stopped and opens again only once the server is relaunched
// (machineserver.Session.RelaunchNeeded).
func (a *appState) sessionRunning(c *machineserver.Client, serverURL string) (running, answered, relaunch bool) {
	mount, ok := sessionMountOf(serverURL)
	if !ok {
		return true, true, false
	}
	if c == nil {
		return false, false, false
	}
	list, err := c.ListSessions()
	if err != nil {
		return false, false, false
	}
	for _, s := range list {
		if strings.TrimSuffix(s.Link, "/") == mount {
			return s.State == machineserver.SessionRunning || s.State == machineserver.SessionRestarting, true, s.RelaunchNeeded
		}
	}
	return false, true, false
}

// sessionMountPath matches the end of a window's server URL that shows a
// session: its project's link, /p/<key>, or, on a server by URL older than
// project links, /s/<id>.
var sessionMountPath = regexp.MustCompile(`/(p/[a-z0-9-]+|s/[A-Za-z0-9_-]+)/?$`)

// sessionMountOf is where in a window's server URL its session is served,
// without the trailing slash, if the URL shows one.
func sessionMountOf(serverURL string) (string, bool) {
	u, err := url.Parse(serverURL)
	if err != nil {
		return "", false
	}
	m := sessionMountPath.FindString(u.Path)
	if m == "" {
		return "", false
	}
	return strings.TrimSuffix(m, "/"), true
}

// controlOpenLocal is a server by URL's stand-in's Cancel: the window shows this
// machine's server's page in the stand-in's place, and is filed as that from
// then on rather than as the server it stood in for.
func (a *appState) controlOpenLocal(w http.ResponseWriter, _ *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.standIn == nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	a.retarget(e, standingIn(v.standIn), windowSpec{}, windowOpts{})
	w.WriteHeader(http.StatusNoContent)
}
