//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/internal/lanfind"
)

// A main window on a server by URL shows that server's sessions page framed in
// this machine's server's own sessions page, whose header chooses the server
// the window is on (switch-server). The outer page is this machine's and holds
// the window's secret; the framed page is the other server's, at ?embed=1, and
// holds the frame secret (windowView.frameSecret), which reaches only what a
// remote window's does. A server that cannot be framed — one older than
// embedVersion — and a window whose machine's server cannot be had show the
// other server's page full-window instead, as a window on it always did.

// callerKey is the request context key under which handleControl records who
// a request came from (caller).
type callerKey struct{}

// caller is who a control request came from: a page a server by URL served
// (remote), and whether that page is the one framed in its window (frame).
type caller struct {
	remote, frame bool
}

// callerOf is who r came from, as handleControl recorded it; a request it did
// not record is taken for nobody's in particular.
func callerOf(r *http.Request) caller {
	c, _ := r.Context().Value(callerKey{}).(caller)
	return c
}

// embedProbeHTTP is the client the embed probe asks with. It follows no
// redirect: what is framed is the server at the window's address.
var embedProbeHTTP = &http.Client{
	Timeout: remoteReachBudget,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// serverInfo is what a server by URL says of itself in GET /api/version
// (machineserver's versionResponse): its version, the name it gives its
// machine, the embedded sessions page it serves, the window-control protocol
// of its pages (serverFit), and whether it pairs devices, with the machine id
// a credential for it is kept under (paired_servers.go) and whether it has a
// pairing password to pair on (pairByPassword).
type serverInfo struct {
	Version              string `json:"version"`
	Name                 string `json:"name"`
	EmbedVersion         int    `json:"embedVersion"`
	WindowProtocol       int    `json:"windowProtocol"`
	MinAppWindowProtocol int    `json:"minAppWindowProtocol"`
	Pairing              bool   `json:"pairing"`
	PairingPassword      bool   `json:"pairingPassword"`
	MachineID            string `json:"machineId"`
}

// probeServer asks the server at root for GET /api/version, and reports
// whether it answered with one. Its machine's name is cut to a name the page
// can show (lanfind.InstanceName); a server that states no window-control
// protocol speaks 1 (machineserver.WindowProtocol).
func probeServer(ctx context.Context, root string) (serverInfo, bool) {
	var v serverInfo
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, root+"/api/version", nil)
	if err != nil {
		return v, false
	}
	resp, err := embedProbeHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return v, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return v, false
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<12)).Decode(&v); err != nil {
		return serverInfo{}, false
	}
	if strings.TrimSpace(v.Name) != "" {
		v.Name = lanfind.InstanceName(v.Name)
	} else {
		v.Name = ""
	}
	v.WindowProtocol = max(v.WindowProtocol, 1)
	v.MinAppWindowProtocol = max(v.MinAppWindowProtocol, 1)
	return v, true
}

// The ways a server's pages and this app may not fit (serverFit).
const (
	fitsApp      = ""
	appTooOld    = "app-too-old"
	serverTooOld = "server-too-old"
)

// serverFit is whether this app can show the pages of a server that said info
// of itself: not when those pages rely on actions this app lacks (its
// minAppWindowProtocol is above windowProtocol), nor when they speak a
// protocol older than this app still serves (minServerWindowProtocol).
func serverFit(info serverInfo) string {
	switch {
	case info.MinAppWindowProtocol > windowProtocol:
		return appTooOld
	case info.WindowProtocol < minServerWindowProtocol:
		return serverTooOld
	}
	return fitsApp
}

// serverRoot is serverURL's origin when serverURL names a server's root, as
// a connected server's address does; a --url naming a page on it is shown as
// that page, never framed.
func serverRoot(serverURL string) (string, bool) {
	u, err := url.Parse(normalizeURL(serverURL))
	if err != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
		return "", false
	}
	return normaliseServerURL(serverURL)
}

// framedPageView is the view a main window on spec, a server by URL, shows
// for that server's sessions page: the incompatible stand-in when the server
// says its pages and this app do not fit (serverFit); else framed in this
// machine's server's page when the server can be framed and this machine's
// server is found or (with start) started, else the server's own page at
// fullURL. A server that does not answer the probe is shown as it is: an old
// enough server answers none, and the page is all there is to show. Blocking,
// so never on the main thread.
func (a *appState) framedPageView(spec windowSpec, fullURL string, start bool) windowView {
	full := windowView{spec: spec, serverURL: fullURL}
	ctx, cancel := context.WithTimeout(context.Background(), remoteReachBudget)
	defer cancel()
	origin := originOf(normalizeURL(spec.url))
	info, answered := probeServer(ctx, origin)
	if answered {
		if info.Pairing {
			full.machine = info.MachineID
		}
		if si := incompatibleStandIn(origin, info); si != nil {
			logf("window on %s: server %s (window protocol %d, needs %d) does not fit this app %s (%d, needs %d)",
				origin, info.Version, info.WindowProtocol, info.MinAppWindowProtocol,
				core.Version, windowProtocol, minServerWindowProtocol)
			return standInView(spec, si)
		}
	}
	root, ok := serverRoot(spec.url)
	if !ok {
		return full
	}
	c, err := a.serverClient(start)
	if err != nil {
		logf("window on %s: no server here to frame it in (%v); showing it whole", root, err)
		return full
	}
	if !answered || info.EmbedVersion < 1 {
		return full
	}
	a.finder.remember(root, info.Name)
	v := windowView{spec: spec, serverURL: "http://" + c.Addr(), server: procOf(c), framed: root, framedName: info.Name}
	if info.Pairing {
		v.framedPairs, v.framedMachine = true, info.MachineID
	}
	return v
}

// pairServerNoCode is pair-server asked with no code.
var pairServerNoCode = msg.New("Enter the pairing code.")

// pairServerUnreachable is why a framed server could not be asked for a
// ticket or paired with: it did not answer as one that pairs does.
func pairServerUnreachable(serverURL string) msg.Message {
	return msg.New("Juggler could not reach {url} to pair with it.", "url", serverURL)
}

// controlFrameTicket answers the outer sessions page of a framed window with
// what to load the framed server's page on: {"ticket": …}, minted with the
// credential kept for it (mintTicket); {"pair": true} when it lets this app in
// on no credential held here, which the page then asks the user for a code
// for (controlPairServer) — with "password": true when the server has a
// pairing password, which the page asks for first (controlPairPassword),
// as the server says now; or {} for a server that does not pair, framed with
// no ticket. A fresh ticket for every frame loaded: each works once.
//
// Only the outer page may ask (windowActions), and only in a framed window
// (409 otherwise).
func (a *appState) controlFrameTicket(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.framed == "" {
		w.WriteHeader(http.StatusConflict)
		return
	}
	if !v.framedPairs {
		writeJSON(w, http.StatusOK, map[string]any{})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
	defer cancel()
	ticket, err := mintTicket(ctx, v.framed, v.framedMachine)
	switch {
	case errors.Is(err, errNotPaired):
		answer := map[string]any{"pair": true}
		if info, ok := probeServer(ctx, v.framed); ok && info.PairingPassword {
			answer["password"] = true
		}
		writeJSON(w, http.StatusOK, answer)
	case err != nil:
		writeServerTrouble(w, e, v.framed, err)
	default:
		writeJSON(w, http.StatusOK, map[string]any{"ticket": ticket})
	}
}

// pairServerUnproven is why the app sent a server nothing: it claimed to be a
// machine this app is paired with, and could not prove it.
func pairServerUnproven(serverURL string) msg.Message {
	return msg.New("Juggler could not confirm that {url} is the computer it paired with, so it sent nothing to it.", "url", serverURL)
}

// writeServerTrouble answers a page whose server could not be asked, or did
// not prove itself (errUnproven), with why: 502, never a cue to ask for a
// code or to load the page with no ticket.
func writeServerTrouble(w http.ResponseWriter, e *winEntry, root string, err error) {
	logf("window %s: %s: %v", e.id, root, err)
	m := pairServerUnreachable(root)
	if errors.Is(err, errUnproven) {
		m = pairServerUnproven(root)
	}
	writeJSON(w, http.StatusBadGateway, map[string]any{"error": m.English(), "message": m})
}

// controlPairServer pairs this app with the framed server on ?code=, the
// code the user typed into the outer sessions page, and keeps the credential
// it is handed (pairedServers) under the machine id the server answered with.
// A code the server refuses is answered as the server answered, saying why.
//
// Only the outer page may ask (windowActions), and only in a framed window
// (409 otherwise).
func (a *appState) controlPairServer(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.framed == "" {
		w.WriteHeader(http.StatusConflict)
		return
	}
	code := strings.TrimSpace(r.URL.Query().Get("code"))
	if code == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": pairServerNoCode.English(), "message": pairServerNoCode})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
	defer cancel()
	cred, machine, err := redeemCode(ctx, v.framed, code)
	var refused *pairRefusal
	switch {
	case errors.As(err, &refused):
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(refused.status)
		if len(refused.body) > 0 {
			_, _ = w.Write(refused.body)
		}
		return
	case err != nil:
		logf("window %s: pairing with %s: %v", e.id, v.framed, err)
		m := pairServerUnreachable(v.framed)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": m.English(), "message": m})
		return
	}
	if err := a.keepPairing(r.Context(), e, v, cred, machine); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// pairPasswordNone is pair-password asked with no password.
var pairPasswordNone = msg.New("Enter the pairing password.")

// pairPasswordWrong is a password the framed server's confirmation showed is
// not its pairing password. The server's pairing page says the same.
var pairPasswordWrong = msg.New("That password is wrong. Check it, then try again.")

// maxPairPasswordBytes bounds the body pair-password reads.
const maxPairPasswordBytes = 1 << 10

// controlPairPassword pairs this app with the framed server on its pairing
// password, the request's body as the user typed it into the outer sessions
// page (pairByPassword), and keeps the credential it is handed as
// controlPairServer does. The password travels in the body, never the URL.
// A wrong password is 400 saying so; any other refusal is answered as the
// server answered it (too many tries, paused, no password).
//
// Only the outer page may ask (windowActions), and only in a framed window
// (409 otherwise).
func (a *appState) controlPairPassword(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.framed == "" {
		w.WriteHeader(http.StatusConflict)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPairPasswordBytes+1))
	if err != nil || len(body) > maxPairPasswordBytes {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	password := string(body)
	if strings.TrimSpace(password) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": pairPasswordNone.English(), "message": pairPasswordNone})
		return
	}
	cred, machine, err := pairByPassword(r.Context(), v.framed, v.framedMachine, password)
	var refused *pairRefusal
	switch {
	case errors.Is(err, errWrongPassword):
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "wrong-password", "message": pairPasswordWrong})
		return
	case errors.As(err, &refused):
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(refused.status)
		if len(refused.body) > 0 {
			_, _ = w.Write(refused.body)
		}
		return
	case err != nil:
		logf("window %s: pairing with %s by password: %v", e.id, v.framed, err)
		m := pairServerUnreachable(v.framed)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": m.English(), "message": m})
		return
	}
	if err := a.keepPairing(r.Context(), e, v, cred, machine); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// keepPairing keeps the credential the framed server of v handed this app,
// under the machine id it answered with, and goes on: to the page the window
// was going to when it landed on the pairing page (windowView.returnTo), on
// a ticket, else to the framed page, which its page reloads.
func (a *appState) keepPairing(ctx context.Context, e *winEntry, v windowView, cred, machine string) error {
	if err := newPairedServers().save(machine, pairedServer{Credential: cred, LastURL: v.framed, Name: v.framedName}); err != nil {
		logf("window %s: keeping the credential for %s: %v", e.id, v.framed, err)
		return err
	}
	a.reg(func(*regState) {
		if e.view.framed == v.framed {
			e.view.framedMachine, e.view.asking = machine, nil
		}
	})
	logf("window %s: paired with %s (machine %s)", e.id, v.framed, machine)
	if v.returnTo != "" {
		a.enterWhole(ctx, e, v, v.framed, v.returnTo, machine)
	}
	return nil
}

// enterWhole shows path on the server at root in e, whole, entered on a
// fresh ticket (enterPageURL) — the window's cookie for that server comes
// with it — in place of what v shows. A ticket that cannot be had leaves the
// window as it is, reporting whether it went.
func (a *appState) enterWhole(ctx context.Context, e *winEntry, v windowView, root, path, machine string) bool {
	tctx, cancel := context.WithTimeout(ctx, remoteReachBudget)
	ticket, err := mintTicket(tctx, root, machine)
	cancel()
	if err != nil {
		logf("window %s: no ticket to go back to %s%s on: %v", e.id, root, path, err)
		return false
	}
	next := windowView{spec: v.spec, serverURL: root + strings.TrimSuffix(path, "/"), machine: machine}
	return a.showView(e, showing(v), next, windowOpts{enterTicket: ticket}) != ""
}

// controlPairRequest asks the framed server to let this computer in
// (askToConnect), for the outer sessions page to show the number its owner
// approves it with: {"number": "47", "expiresAt": …}. The request is the
// window's (windowView.asking) until answered or withdrawn; a new one
// replaces it. A server's refusal (too many asking) is answered as it said.
//
// Only the outer page may ask (windowActions), and only in a framed window
// (409 otherwise).
func (a *appState) controlPairRequest(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.framed == "" {
		w.WriteHeader(http.StatusConflict)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
	defer cancel()
	ask, number, err := askToConnect(ctx, v.framed)
	var refused *pairRefusal
	switch {
	case errors.As(err, &refused):
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(refused.status)
		if len(refused.body) > 0 {
			_, _ = w.Write(refused.body)
		}
		return
	case err != nil:
		writeServerTrouble(w, e, v.framed, err)
		return
	}
	a.reg(func(*regState) {
		if e.view.framed == v.framed {
			e.view.asking = ask
		}
	})
	logf("window %s: asked %s to let this computer in", e.id, v.framed)
	writeJSON(w, http.StatusOK, number)
}

// controlPairRequestWait waits for the framed server to answer the window's
// request (awaitAnswer), and says how it went: {"state": "pending"} when the
// server's wait ran out first, which the page asks again on; "approved" once
// this app has paired on the code it was given (keepPairing, which goes on
// to the page the window was going to, if any); "declined" or "expired",
// which end the request. 409 with no request.
//
// Only the outer page may ask (windowActions).
func (a *appState) controlPairRequestWait(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.framed == "" || v.asking == nil || v.asking.root != v.framed {
		w.WriteHeader(http.StatusConflict)
		return
	}
	state, code, err := awaitAnswer(r.Context(), v.asking)
	if err != nil {
		writeServerTrouble(w, e, v.framed, err)
		return
	}
	if state == askApproved {
		ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
		cred, machine, err := redeemCode(ctx, v.framed, code)
		cancel()
		if err == nil {
			err = a.keepPairing(r.Context(), e, v, cred, machine)
		}
		if err != nil {
			logf("window %s: pairing on the approved code from %s: %v", e.id, v.framed, err)
			state = askExpired
		}
	}
	if state != askPending {
		a.reg(func(*regState) {
			if e.view.asking == v.asking {
				e.view.asking = nil
			}
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"state": state})
}

// controlPairRequestCancel withdraws the window's request, telling the server
// as far as it can be reached.
//
// Only the outer page may ask (windowActions).
func (a *appState) controlPairRequestCancel(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.asking == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	a.reg(func(*regState) {
		if e.view.asking == v.asking {
			e.view.asking = nil
		}
	})
	ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
	defer cancel()
	withdrawAsk(ctx, v.asking)
	w.WriteHeader(http.StatusNoContent)
}

// pairWindowFromBoard is why a board on the pairing page is not paired from
// there: a board shows a conversation, and has no sessions page to ask in.
var pairWindowFromBoard = msg.New("Pair this computer from a Juggler window on that server, then open this again.")

// controlPairWindow takes pairing over from a whole window on a server by URL
// whose page landed on that server's pairing page: the server's own page
// would pair only that window's webview, by cookie, and is written for a
// phone. ?next= is the page the window was going to (its path is kept). With
// a credential the server takes, the window goes there at once, on a ticket
// (enterWhole). With none, a main window shows the server framed
// (framedPageView), whose page asks to connect, and goes back to next once
// this app has paired (windowView.returnTo); a board is told to pair from a
// main window (409). A server that cannot be reached or does not prove itself
// is 502, saying why.
//
// Any window may ask, a remote one included (windowActions): it moves only
// itself, and only to its own server.
func (a *appState) controlPairWindow(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if v.framed != "" || !v.spec.isURL() || v.serverURL == "" {
		w.WriteHeader(http.StatusConflict)
		return
	}
	root := originOf(v.serverURL)
	path := "/"
	if u, err := url.Parse(r.URL.Query().Get("next")); err == nil && strings.HasPrefix(u.Path, "/") && !strings.HasPrefix(u.Path, "//") && !strings.Contains(u.Path, `\`) {
		path = u.Path
	}
	ctx, cancel := context.WithTimeout(r.Context(), remoteReachBudget)
	info, answered := probeServer(ctx, root)
	cancel()
	if !answered {
		writeServerTrouble(w, e, root, errors.New("no answer to GET /api/version"))
		return
	}
	if !info.Pairing {
		w.WriteHeader(http.StatusConflict)
		return
	}
	tctx, tcancel := context.WithTimeout(r.Context(), remoteReachBudget)
	ticket, err := mintTicket(tctx, root, info.MachineID)
	tcancel()
	switch {
	case err == nil:
		next := windowView{spec: v.spec, serverURL: root + strings.TrimSuffix(path, "/"), machine: info.MachineID}
		a.showView(e, showing(v), next, windowOpts{enterTicket: ticket})
		w.WriteHeader(http.StatusNoContent)
		return
	case !errors.Is(err, errNotPaired):
		writeServerTrouble(w, e, root, err)
		return
	case e.role != roleMain:
		writeJSON(w, http.StatusConflict, map[string]any{"error": pairWindowFromBoard.English(), "message": pairWindowFromBoard})
		return
	}
	framed := a.framedPageView(v.spec, root, true)
	if framed.framed == "" {
		writeServerTrouble(w, e, root, errors.New("no server on this computer to frame it in"))
		return
	}
	if path != "/" {
		framed.returnTo = path
	}
	logf("window %s: %s asks this computer to pair; showing it framed, to go back to %s", e.id, root, path)
	a.showView(e, showing(v), framed, windowOpts{})
	w.WriteHeader(http.StatusNoContent)
}

// controlSwitchServer is the outer sessions page's server chooser: the window
// shows ?url='s server's sessions page, in place — framed where it can be,
// and as the unreachable stand-in when that server does not answer, as
// opening a window onto it would — or, with no ?url, this machine's. The
// window is filed as what it shows from then on, so the workspace keeps it.
//
// Only a main window showing a sessions page may ask: an empty local window
// or a framed one (409 otherwise). A page another server sent is refused
// before it gets here (windowActions): if it could name another host, any
// server ever connected to could put this window anywhere it liked, with a
// place in the workspace set. An address that is not a server's is 400.
func (a *appState) controlSwitchServer(w http.ResponseWriter, r *http.Request, e *winEntry) {
	v := a.viewOf(e)
	if e.role != roleMain || v.standIn != nil || (v.spec != (windowSpec{}) && v.framed == "") {
		w.WriteHeader(http.StatusConflict)
		return
	}
	spec := windowSpec{}
	if raw := strings.TrimSpace(r.URL.Query().Get("url")); raw != "" {
		serverURL, ok := normaliseServerURL(raw)
		if !ok {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error":   connectBadAddress.English(),
				"message": connectBadAddress,
			})
			return
		}
		spec = windowSpec{url: serverURL, connected: true}
	}
	logf("window %s: switching to %+v", e.id, spec.entry())
	a.retarget(e, showing(v), spec, windowOpts{})
	w.WriteHeader(http.StatusNoContent)
	if err := http.NewResponseController(w).Flush(); err != nil {
		logf("window %s: the page asking to switch was not told it had: %v", e.id, err)
	}
}
