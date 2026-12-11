//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/machineserver"
	"juggler/internal/apipaths"
	"juggler/internal/userpaths/userpathstest"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// stubMachineServer stands in for this machine's Juggler server: it answers the
// control API the app uses, records what it was asked, and publishes itself in
// server.json under dir, where Connect looks.
type stubMachineServer struct {
	t       *testing.T
	dir     string
	version string
	// build is what the stand-in reports as its build (machineserver.BuildOf).
	build string
	srv   *httptest.Server

	attaches atomic.Int32
	// holding counts the attachments it is holding now, which its status
	// counts among its clients, as a server counts the app attached to it.
	holding   atomic.Int32
	shutdowns atomic.Int32
	// drop closes to end every held attachment while the server stays up
	// (dropAttachments); stopped closes when the server goes.
	drop     atomic.Pointer[chan struct{}]
	stopped  chan struct{}
	stopOnce sync.Once
	// list is what GET /sessions answers; opened records each POST /sessions,
	// and openedFor the attachment the latest one named ("" for none).
	list      atomic.Pointer[[]machineserver.Session]
	opened    chan string
	openedFor atomic.Pointer[string]
	// refuseOpen, set, refuses every open with it, with refuseStatus (zero is
	// 400).
	refuseOpen   atomic.Pointer[string]
	refuseStatus atomic.Int32
	// moved, set, is where GET /relocations says each project in it has moved
	// to; any other project has not moved.
	moved atomic.Pointer[map[string]string]
	// shutdownAsked is told of each shutdown asked for; linger, set, holds the
	// stand-in up after one until it closes, as a server slow to drain is.
	shutdownAsked chan struct{}
	linger        atomic.Pointer[chan struct{}]
	// attaching is told of each attach as it arrives; holdAttach, set, holds
	// its answer until it closes, as a busy server does.
	attaching  chan struct{}
	holdAttach atomic.Pointer[chan struct{}]
	// refuseAttach, set, refuses every attach with that status, as a server
	// that is up but will not take the attachment does.
	refuseAttach atomic.Int32
	// What its status reports beyond its sessions: started by hand, other
	// clients attached, LAN access on, a running tunnel's mode.
	handStarted atomic.Bool
	// appStarted is a server the desktop app started (serve --started-by).
	appStarted atomic.Bool
	attached   atomic.Int32
	lan        atomic.Bool
	tunnel     atomic.Pointer[string]
	// refusals counts the conditional shutdowns it refused (409).
	refusals atomic.Int32
	// frame, set, is the window frame every session it serves has saved, as
	// its sessions' window-state answers it; unset, none has one.
	frame atomic.Pointer[core.WindowState]
	// relaunching, set as it goes, ends each attachment it holds saying so,
	// as a server that stops to be relaunched does (relaunchStub).
	relaunching atomic.Bool
	// relaunchNeeded, set, refuses every open as a server does whose binary is
	// another build now: 502, with the errored session's record saying so.
	relaunchNeeded atomic.Bool
	// installedBuild is what its status says is installed in its place.
	installedBuild atomic.Pointer[string]
	// running, set, is the work a quiet relaunch is refused for.
	running atomic.Pointer[machineserver.BusyWork]
	// relaunches counts the relaunches it began; each starts the stand-in
	// that replaces it (relaunchStub), successor.
	relaunches atomic.Int32
	successor  atomic.Pointer[stubMachineServer]
	// app is the app whose config directory it publishes itself in.
	app *appState
	// token is the control token it publishes and requires, stubToken until
	// it plays an exec (reexec).
	token atomic.Pointer[string]
	// holds are the window holds standing (HoldProject), each hold's key by
	// its id; holdIDs mints their ids.
	holds   sync.Map
	holdIDs atomic.Int32
}

// heldKeys is the project key of each window hold standing, sorted.
func (s *stubMachineServer) heldKeys() []string {
	keys := []string{}
	s.holds.Range(func(_, key any) bool {
		keys = append(keys, key.(string))
		return true
	})
	slices.Sort(keys)
	return keys
}

// controlToken is the control token the stand-in requires now.
func (s *stubMachineServer) controlToken() string {
	if p := s.token.Load(); p != nil {
		return *p
	}
	return stubToken
}

// reexec plays a relaunch on Unix, which execs: the process that replaces the
// stand-in keeps its pid and address, and only its control token is new.
func (s *stubMachineServer) reexec(token string) {
	s.token.Store(&token)
	s.publish()
}

// relaunchStub stops s as a server that relaunches does — each attachment
// ending with its relaunching line — and starts the stand-in that replaces
// it, another server process, published where a looks. It is s's successor
// before it is published: once it is, the app can reach it and return, and a
// test reading the successor then must find it.
func relaunchStub(t *testing.T, a *appState, s *stubMachineServer) *stubMachineServer {
	t.Helper()
	s.relaunching.Store(true)
	s.gone()
	next := makeStubMachineServer(t, a, s.version, s.build, true)
	s.successor.Store(next)
	next.publish()
	return next
}

// occupancy is what stopping the stand-in would end.
func (s *stubMachineServer) occupancy() machineserver.Occupancy {
	o := machineserver.Occupancy{Sessions: *s.list.Load(), Clients: int(s.attached.Load() + s.holding.Load()), LAN: s.lan.Load(), HandStarted: s.handStarted.Load()}
	if t := s.tunnel.Load(); t != nil {
		o.Tunnel = *t
	}
	return o
}

const stubToken = "stub-token"

// newStubMachineServer starts a stand-in of version where a looks for its
// server, and publishes it. The app lets it go before it stops, as an app that
// quits does, so its going is not taken for the server's.
func newStubMachineServer(t *testing.T, a *appState, version string) *stubMachineServer {
	t.Helper()
	return newStubMachineServerBuild(t, a, version, version)
}

// newStubMachineServerBuild is newStubMachineServer for a stand-in that
// reports build as its build: one build from source of version among others.
func newStubMachineServerBuild(t *testing.T, a *appState, version, build string) *stubMachineServer {
	t.Helper()
	return startStubMachineServer(t, a, version, build, false)
}

// startStubMachineServer is newStubMachineServerBuild for a stand-in that is,
// with successor, the process replacing one that relaunched (relaunchStub). The
// app's follow of that relaunch waits for a server to come back while the old
// process lives (machineserver.Client.AwaitRelaunched), and the old process is
// this test's, which lives on: so a successor stays up, once the app has let
// it go, until the flight following it has landed — on it, which it does once
// it reaches it — or a follow still looking would never find it.
func startStubMachineServer(t *testing.T, a *appState, version, build string, successor bool) *stubMachineServer {
	t.Helper()
	s := makeStubMachineServer(t, a, version, build, successor)
	s.publish()
	return s
}

// makeStubMachineServer is startStubMachineServer without the publishing, for
// a caller that must record the stand-in before the app can find it.
func makeStubMachineServer(t *testing.T, a *appState, version, build string, successor bool) *stubMachineServer {
	t.Helper()
	s := &stubMachineServer{t: t, app: a, dir: a.connectOpts.ConfigDir, version: version, build: build, stopped: make(chan struct{}), opened: make(chan string, 16), shutdownAsked: make(chan struct{}, 16), attaching: make(chan struct{}, 16)}
	d := make(chan struct{})
	s.drop.Store(&d)
	empty := []machineserver.Session{}
	s.list.Store(&empty)
	s.srv = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.gone)
	t.Cleanup(func() {
		a.detachServer()
		if successor {
			a.awaitFlight()
		}
	})
	return s
}

// stubLink is the link the stand-in serves project's session at, as a server
// serves each project's session at a link of its own.
func stubLink(project string) string {
	return "/p/stub" + strings.ReplaceAll(project, "/", "-") + "/"
}

// addr is the stand-in's host:port.
func (s *stubMachineServer) addr() string { return s.srv.Listener.Addr().String() }

// publish writes server.json naming the stand-in.
func (s *stubMachineServer) publish() {
	s.t.Helper()
	data, _ := json.Marshal(machineserver.ServerInfo{PID: os.Getpid(), Addr: s.addr(), Version: s.version, Token: s.controlToken()})
	if err := os.WriteFile(filepath.Join(s.dir, "server.json"), data, 0o600); err != nil {
		s.t.Fatal(err)
	}
}

// recordedAddr is the address server.json in dir names, or "" for none.
func recordedAddr(dir string) string {
	data, err := os.ReadFile(filepath.Join(dir, "server.json"))
	if err != nil {
		return ""
	}
	var info machineserver.ServerInfo
	if json.Unmarshal(data, &info) != nil {
		return ""
	}
	return info.Addr
}

// gone stops the stand-in and removes server.json if it still names the
// stand-in, as a server that exits does. The record goes before the listener:
// once the stand-in stops answering, the app may start a successor, whose
// record this must never take with it.
func (s *stubMachineServer) gone() {
	s.stopOnce.Do(func() {
		close(s.stopped)
		if recordedAddr(s.dir) == s.addr() {
			_ = os.Remove(filepath.Join(s.dir, "server.json"))
		}
		s.srv.Close()
	})
}

// dropAttachments ends every attachment held now, as a server does with one
// that stopped beating, and stays up.
func (s *stubMachineServer) dropAttachments() {
	d := make(chan struct{})
	close(*s.drop.Swap(&d))
}

func (s *stubMachineServer) status() map[string]any {
	o := s.occupancy()
	st := map[string]any{"status": "ok", "pid": os.Getpid(), "addr": s.addr(), "version": s.version, "build": s.build, "sessions": len(o.Sessions),
		"implicit": !o.HandStarted, "appStarted": s.appStarted.Load(), "attached": o.Clients, "lan": o.LAN, "tunnel": o.Tunnel}
	if b := s.installedBuild.Load(); b != nil {
		st["installedBuild"] = *b
	}
	return st
}

func (s *stubMachineServer) serve(w http.ResponseWriter, r *http.Request) {
	// Read the body to its end first, so the server notices a caller going.
	body, _ := io.ReadAll(r.Body)
	// A session's own API, as a session served at its link answers it, which
	// the server's control token has no part in.
	if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, apipaths.SessionWindowState) {
		ws := s.frame.Load()
		if ws == nil {
			ws = &core.WindowState{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"windowState": ws, "hasState": s.frame.Load() != nil})
		return
	}
	if r.Header.Get(machineserver.TokenHeader) != s.controlToken() {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	path := strings.TrimPrefix(r.URL.Path, "/api/server")
	switch {
	case r.Method == http.MethodGet && path == "/status":
		writeJSON(w, http.StatusOK, s.status())
	case r.Method == http.MethodPost && path == "/attach":
		s.attaches.Add(1)
		s.attaching <- struct{}{}
		if status := s.refuseAttach.Load(); status != 0 {
			writeJSON(w, int(status), map[string]string{"error": "not now"})
			return
		}
		if hold := s.holdAttach.Load(); hold != nil {
			select {
			case <-*hold:
			case <-r.Context().Done():
				return
			case <-s.stopped:
				return
			}
		}
		drop := *s.drop.Load()
		s.holding.Add(1)
		defer s.holding.Add(-1)
		// Its window holds end with it, as a server's do.
		defer s.holds.Clear()
		st := s.status()
		st["attachment"] = "att"
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(st)
		_ = http.NewResponseController(w).Flush()
		select {
		case <-r.Context().Done():
		case <-drop:
		case <-s.stopped:
			if s.relaunching.Load() {
				_, _ = io.WriteString(w, `{"relaunching":true}`+"\n")
				_ = http.NewResponseController(w).Flush()
			}
		}
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/beat"):
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPost && path == "/attach/att/holds":
		var req struct{ Key string }
		_ = json.Unmarshal(body, &req)
		id := fmt.Sprintf("hold%d", s.holdIDs.Add(1))
		s.holds.Store(id, req.Key)
		writeJSON(w, http.StatusOK, map[string]string{"hold": id})
	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/attach/att/holds/"):
		s.holds.Delete(strings.TrimPrefix(path, "/attach/att/holds/"))
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodGet && path == "/sessions":
		writeJSON(w, http.StatusOK, *s.list.Load())
	case r.Method == http.MethodPost && path == "/sessions":
		var req struct{ Project, Attachment string }
		_ = json.Unmarshal(body, &req)
		s.openedFor.Store(&req.Attachment)
		s.opened <- req.Project
		if msg := s.refuseOpen.Load(); msg != nil {
			writeJSON(w, cmp.Or(int(s.refuseStatus.Load()), http.StatusBadRequest), map[string]string{"error": *msg})
			return
		}
		if s.relaunchNeeded.Load() {
			writeJSON(w, http.StatusBadGateway, machineserver.Session{ID: "s1", Project: req.Project, Link: stubLink(req.Project), State: machineserver.SessionError,
				Error: "Another build of Juggler is installed in place of the one this server runs.", RelaunchNeeded: true})
			return
		}
		writeJSON(w, http.StatusCreated, machineserver.Session{ID: "s1", Project: req.Project, Link: stubLink(req.Project), State: machineserver.SessionRunning})
	case r.Method == http.MethodGet && path == "/relocations":
		project := r.URL.Query().Get("project")
		if m := s.moved.Load(); m != nil && (*m)[project] != "" {
			writeJSON(w, http.StatusOK, map[string]string{"project": (*m)[project], "link": stubLink((*m)[project])})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "this project has not moved"})
	case r.Method == http.MethodPost && path == "/shutdown":
		var req struct {
			Expect *machineserver.Occupancy `json:"expect"`
		}
		_ = json.Unmarshal(body, &req)
		if now := s.occupancy(); req.Expect != nil && !req.Expect.Covers(now) {
			s.refusals.Add(1)
			writeJSON(w, http.StatusConflict, map[string]any{"error": "in use", "occupancy": now})
			return
		}
		s.shutdowns.Add(1)
		s.shutdownAsked <- struct{}{}
		w.WriteHeader(http.StatusAccepted)
		if linger := s.linger.Load(); linger != nil {
			go func() {
				select {
				case <-*linger:
				case <-s.stopped:
				}
				s.gone()
			}()
			return
		}
		go s.gone()
	case r.Method == http.MethodPost && path == "/relaunch":
		var req struct {
			Expect *machineserver.Occupancy `json:"expect"`
			Quiet  bool                     `json:"quiet"`
		}
		_ = json.Unmarshal(body, &req)
		if busy := s.running.Load(); req.Quiet && busy != nil && !busy.Quiet() {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "in use", "running": *busy})
			return
		}
		if now := s.occupancy(); req.Expect != nil && !req.Expect.Covers(now) {
			s.refusals.Add(1)
			writeJSON(w, http.StatusConflict, map[string]any{"error": "in use", "occupancy": now})
			return
		}
		s.relaunches.Add(1)
		w.WriteHeader(http.StatusAccepted)
		go relaunchStub(s.t, s.app, s)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// viewsShown watches showView for the test, reporting each view a window came
// to show, by the window's id.
func viewsShown(t *testing.T) <-chan shownView {
	t.Helper()
	got := make(chan shownView, 16)
	orig := viewShown
	viewShown = func(e *winEntry, v windowView, _ string) { got <- shownView{e.id, v} }
	t.Cleanup(func() { viewShown = orig })
	return got
}

// shownView is a view a window came to show, as viewsShown reports it.
type shownView struct {
	id   string
	view windowView
}

// lostWindows watches showView for the test, reporting each window that came
// to show a stand-in.
func lostWindows(t *testing.T) <-chan string {
	t.Helper()
	got := make(chan string, 16)
	orig := viewShown
	viewShown = func(e *winEntry, v windowView, _ string) {
		if v.standIn != nil {
			got <- e.id
		}
	}
	t.Cleanup(func() { viewShown = orig })
	return got
}

// TestTheAppAttachesOnceAndAgainWhenItsAttachmentIsDropped: the app attaches
// to its server once, however many windows ask for it, and when the server
// drops that attachment while staying up, the app attaches again — its windows
// carry on as they were.
func TestTheAppAttachesOnceAndAgainWhenItsAttachmentIsDropped(t *testing.T) {
	a := newTestAppState(t)
	lost := lostWindows(t)
	srv := newStubMachineServer(t, a, core.Version)
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: "http://" + srv.addr() + "/p/stub-p"}})

	for range 3 {
		c, err := a.serverClient(true)
		if err != nil || c.Addr() != srv.addr() {
			t.Fatalf("serverClient: %v, %v; want the stand-in", c, err)
		}
	}
	if n := srv.attaches.Load(); n != 1 {
		t.Fatalf("%d attachments, want 1", n)
	}

	reattached := make(chan struct{}, 1)
	a.withConn(func(*connState) { a.onAttached = func() { reattached <- struct{}{} } })
	srv.dropAttachments()
	<-reattached
	if n := srv.attaches.Load(); n != 2 {
		t.Fatalf("after the drop: %d attachments, want 2", n)
	}
	select {
	case id := <-lost:
		t.Fatalf("window %s was replaced after a dropped attachment; the server is still up", id)
	default:
	}
}

// TestTheAppFollowsItsServerThroughARelaunch: a server that relaunches says so
// as it ends the app's attachment, and comes back as another process. The app
// waits for it, attaches to it, and shows each window that was on the old
// process its session again on the new one, in place — no stand-in.
func TestTheAppFollowsItsServerThroughARelaunch(t *testing.T) {
	a := newTestAppState(t)
	shown := viewsShown(t)
	old := newStubMachineServer(t, a, core.Version)
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	project, err := filepath.Abs("/p")
	if err != nil {
		t.Fatal(err)
	}
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: project}, serverURL: c.SessionURL(machineserver.Session{Link: stubLink(project)}), server: procOf(c)}})

	next := relaunchStub(t, a, old)
	// Bounded by the test's own deadline.
	s := <-shown
	if s.id != "w1" || s.view.standIn != nil {
		t.Fatalf("after the relaunch, %s shows %+v; want w1 showing its session, not a stand-in", s.id, s.view)
	}
	if s.view.server.addr != next.addr() {
		t.Fatalf("after the relaunch, w1 is on %s; want the server that replaced the old one, %s", s.view.server.addr, next.addr())
	}
	if opened := <-next.opened; opened != project {
		t.Fatalf("the relaunched server was asked to open %q, want %q", opened, project)
	}
	if n := next.attaches.Load(); n != 1 {
		t.Fatalf("%d attachments to the relaunched server, want 1", n)
	}
}

// TestAPublishedAppRelaunchesWithItsServerIntoANewInstall: a published app
// whose install is replaced under it — a release tarball unpacked over it, a
// package upgrade — has its server relaunch into the new version by itself.
// The app follows by relaunching too, from the binary now at its path, rather
// than standing every window in for a server of a version it does not use. It
// does so on what its binary reads now: the server may relaunch before the
// app's own watcher has settled on the new build.
func TestAPublishedAppRelaunchesWithItsServerIntoANewInstall(t *testing.T) {
	savedSource, savedReplaced, savedRelaunch := builtFromSource, ownBinaryReplaced, relaunchWithServer
	t.Cleanup(func() {
		builtFromSource, ownBinaryReplaced, relaunchWithServer = savedSource, savedReplaced, savedRelaunch
	})
	builtFromSource = func() bool { return false }
	ownBinaryReplaced = func() bool { return true }
	relaunched := make(chan string, 1)
	relaunchWithServer = func(_ *appState, c *machineserver.Client) error {
		relaunched <- c.Addr()
		return nil
	}

	a := newTestAppState(t)
	a.serverBuild = "v0.0.1-old"
	lost := lostWindows(t)
	old := newStubMachineServer(t, a, "v0.0.1-old")
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.reg(func(st *regState) { st.quitting, st.quittingInto = false, false }) })
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: c.SessionURL(machineserver.Session{Link: stubLink("/p")}), server: procOf(c)}})

	old.relaunching.Store(true)
	old.gone()
	newStubMachineServer(t, a, "v0.0.2-new")
	// Bounded by the test's own deadline.
	select {
	case addr := <-relaunched:
		if addr != old.addr() {
			t.Fatalf("relaunched with the server at %s, want the one that relaunched, %s", addr, old.addr())
		}
	case id := <-lost:
		t.Fatalf("window %s stood in for the server, which relaunched into the version installed; want the app relaunched with it", id)
	}
}

// TestTheAppsLocalWindowsStandInAtOnceWhenItsServerGoes: the moment the app's
// attachment ends with its server gone, every main window onto that server is
// replaced by its stand-in. A window onto a server by URL is not, nor is a board
// (which goes with the window that opened it), nor a window already standing in.
func TestTheAppsLocalWindowsStandInAtOnceWhenItsServerGoes(t *testing.T) {
	a := newTestAppState(t)
	lost := lostWindows(t)
	srv := newStubMachineServer(t, a, core.Version)
	base := "http://" + srv.addr()
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	on := procOf(c)
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: base + "/p/stub-p", server: on}})
	registerWindow(a, &winEntry{id: "w2", role: roleMain, view: windowView{spec: windowSpec{}, serverURL: base, server: on}})
	registerWindow(a, &winEntry{id: "w3", role: roleMain, view: windowView{spec: windowSpec{url: "http://devbox:8080", connected: true}, serverURL: "http://devbox:8080"}})
	registerWindow(a, &winEntry{id: "w4", role: rolePinboardFor("b"), board: "b", openedBy: "w1", view: windowView{spec: windowSpec{project: "/p"}, serverURL: base + "/p/stub-p", server: on}})
	registerWindow(a, &winEntry{id: "w5", role: roleMain, view: windowView{spec: windowSpec{project: "/q"}, standIn: &standIn{kind: standInFailed}, server: on}})

	srv.gone()
	got := map[string]bool{<-lost: true, <-lost: true}
	if !got["w1"] || !got["w2"] {
		t.Fatalf("stand-ins opened for %v, want w1 and w2", got)
	}
	select {
	case id := <-lost:
		t.Fatalf("a stand-in was also opened for %s", id)
	default:
	}
}

// TestALostServerTakesOnlyTheWindowsOpenedOnIt: a server that has gone takes
// the windows opened on that process with it, and none opened on the server
// started after it at the same address — however late the loss is acted on.
func TestALostServerTakesOnlyTheWindowsOpenedOnIt(t *testing.T) {
	a := newTestAppState(t)
	lost := lostWindows(t)
	base := "http://127.0.0.1:3939"
	old, fresh := serverProc{addr: "127.0.0.1:3939", pid: 101}, serverProc{addr: "127.0.0.1:3939", pid: 202}
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: base + "/p/stub-p", server: old}})
	registerWindow(a, &winEntry{id: "w2", role: roleMain, view: windowView{spec: windowSpec{project: "/q"}, serverURL: base + "/p/stub-q", server: fresh}})

	a.serverLost(old)
	if id := <-lost; id != "w1" {
		t.Fatalf("stand-in opened for %s, want w1", id)
	}
	select {
	case id := <-lost:
		t.Fatalf("a stand-in was also opened for %s, which is on the server started after", id)
	default:
	}
}

// TestAWindowThatLosesItsServerStaysTheSameWindow: a window whose server goes
// shows its stand-in in place — the same window, under the same id, filed as
// the same project — on a page of its own with a secret of its own, rather
// than being closed for a new window; and its Try again shows the session in
// that same window again.
func TestAWindowThatLosesItsServerStaysTheSameWindow(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	shown := viewsShown(t)
	srv := newStubMachineServer(t, a, core.Version)
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	proc := procOf(c)
	// The project as the app opens one: absolute on this host ("C:\p" on
	// Windows).
	project, err := filepath.Abs("/p")
	if err != nil {
		t.Fatal(err)
	}
	spec := windowSpec{project: project}
	e := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: spec, serverURL: c.SessionURL(machineserver.Session{Link: stubLink(project)}), server: proc}})
	before := controlSecretOf(a, "w1")

	a.serverLost(proc)
	<-shown

	var now windowView
	var n int
	var same bool
	a.reg(func(st *regState) { now, n, same = e.view, len(st.windows), st.windows["w1"] == e })
	if !same || n != 1 {
		t.Fatalf("after the server went: w1 is the same window %v, %d windows; want the one window, kept", same, n)
	}
	if now.standIn == nil || now.standIn.kind != standInLost || now.spec != spec || now.serverURL != "" {
		t.Fatalf("after the server went, w1 shows %+v; want the lost stand-in for %+v", now, spec)
	}
	if now.secret == "" || now.secret == before {
		t.Fatal("the stand-in's page holds the secret the session's page held; want one of its own")
	}

	if rec := controlRequest(a, http.MethodPost, "/win/w1/retry-server"); rec.Code != http.StatusNoContent {
		t.Fatalf("Try again: status = %d, want 204", rec.Code)
	}
	if s := <-shown; s.id != "w1" || s.view.standIn != nil {
		t.Fatalf("Try again showed %+v in %s; want the session in w1", s.view, s.id)
	}
	if opened := <-srv.opened; opened != project {
		t.Fatalf("Try again opened %q, want %q", opened, project)
	}
	a.reg(func(st *regState) { now, n, same = e.view, len(st.windows), st.windows["w1"] == e })
	if !same || n != 1 || now.spec != spec || now.server != proc || now.serverURL != strings.TrimSuffix(c.SessionURL(machineserver.Session{Link: stubLink(project)}), "/") {
		t.Fatalf("after Try again: w1 the same window %v of %d, showing %+v; want the session again, on %+v", same, n, now, proc)
	}
}

// standInActions is the control actions si's page offers, in order.
func standInActions(si *standIn) []string {
	var actions []string
	for _, b := range si.buttons {
		actions = append(actions, b.action)
	}
	return actions
}

// TestALostServerTheAppDidNotStartIsLookedForNotStarted: a server run outside
// the app — in a terminal — that goes takes its windows with it as any does,
// but their stand-in's Try again only looks for it, and Start a server is
// offered beside it. A server the app started is started again, as ever.
func TestALostServerTheAppDidNotStartIsLookedForNotStarted(t *testing.T) {
	a := newTestAppState(t)
	got := make(chan *standIn, 16)
	orig := viewShown
	viewShown = func(_ *winEntry, v windowView, _ string) { got <- v.standIn }
	t.Cleanup(func() { viewShown = orig })

	ours := serverProc{addr: "127.0.0.1:3939", pid: 101, appStarted: true}
	terminals := serverProc{addr: "127.0.0.1:3939", pid: 202}
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: "http://127.0.0.1:3939/p/stub-p", server: ours}})
	registerWindow(a, &winEntry{id: "w2", role: roleMain, view: windowView{spec: windowSpec{project: "/q"}, serverURL: "http://127.0.0.1:3939/p/stub-q", server: terminals}})

	a.serverLost(ours)
	if si := <-got; si.startedElsewhere || strings.Join(standInActions(si), ",") != "retry-server" {
		t.Fatalf("stand-in for the app's own server: elsewhere %v, %v; want the app's, offering retry-server", si.startedElsewhere, standInActions(si))
	}
	a.serverLost(terminals)
	if si := <-got; !si.startedElsewhere || strings.Join(standInActions(si), ",") != "retry-server,start-server" {
		t.Fatalf("stand-in for a terminal's server: elsewhere %v, %v; want elsewhere, offering retry-server and start-server", si.startedElsewhere, standInActions(si))
	}

	// Try again on it, with no server there: none is started, and the stand-in
	// comes back.
	starts := 0
	a.connectOpts.Start = func() (int, <-chan struct{}, error) {
		starts++
		return 0, nil, errors.New("this test starts no server")
	}
	p := a.planWindow(windowSpec{}, windowOpts{noStart: true})
	if starts != 0 || p.view.standIn == nil || !p.view.standIn.startedElsewhere {
		t.Fatalf("looking again with no server: %d started, stand-in %+v; want none started and the stand-in again", starts, p.view.standIn)
	}
	// With the terminal's server back, the window opens on it.
	srv := newStubMachineServer(t, a, core.Version)
	p = a.planWindow(windowSpec{}, windowOpts{noStart: true})
	if starts != 0 || p.view.standIn != nil || p.view.serverURL != "http://"+srv.addr() || p.view.server.appStarted {
		t.Fatalf("looking again with a server there: %d started, stand-in %+v, %s on %+v; want the terminal's server", starts, p.view.standIn, p.view.serverURL, p.view.server)
	}
}

// TestAWindowIsReplacedOnceWhenItsServerGoes: the app's attachment ending with
// its server gone, and the window's page reporting the same loss, replace the
// window once between them.
func TestAWindowIsReplacedOnceWhenItsServerGoes(t *testing.T) {
	a := newTestAppState(t)
	lost := lostWindows(t)
	srv := newStubMachineServer(t, a, core.Version)
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: "http://" + srv.addr() + "/p/stub-p", server: procOf(c)}})

	srv.gone()
	if id := <-lost; id != "w1" {
		t.Fatalf("stand-in opened for %s, want w1", id)
	}
	if rec := controlRequest(a, http.MethodPost, "/win/w1/server-lost"); rec.Code == http.StatusOK && replaced(t, rec) {
		t.Fatal("the page's report replaced a window already being replaced")
	}
	select {
	case id := <-lost:
		t.Fatalf("a second stand-in was opened for %s", id)
	default:
	}
}

// TestAServerThatIsThereButRefusesTheAttachmentLeavesItsWindows: a server
// that dropped the app's attachment and will not take it again is still
// there, running its sessions, so no window onto it stands in. Only a server
// gone or on its way out (machineserver.ServerGoing) takes its windows' pages
// with it.
func TestAServerThatIsThereButRefusesTheAttachmentLeavesItsWindows(t *testing.T) {
	a := newTestAppState(t)
	lost := lostWindows(t)
	srv := newStubMachineServer(t, a, core.Version)
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: "http://" + srv.addr() + "/p/stub-p", server: procOf(c)}})
	var att *machineserver.Attachment
	a.withConn(func(st *connState) { att = st.att })

	srv.refuseAttach.Store(http.StatusInternalServerError)
	srv.dropAttachments()
	<-att.Done()
	// Waits for the flight settling the ended attachment, then tries again.
	if _, err := a.serverClient(true); err == nil {
		t.Fatal("serverClient attached to a server refusing attachments")
	}
	select {
	case id := <-lost:
		t.Fatalf("window %s stood in for a server that is still there", id)
	default:
	}
}

// TestAServerOfAnotherVersionWithNoSessionsIsRestartedSilently: the app never
// attaches to a server of another version. One running no sessions is asked to
// shut down, and once it has gone the app starts one of its own.
func TestAServerOfAnotherVersionWithNoSessionsIsRestartedSilently(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, "v0.0.1-old")
	var fresh *stubMachineServer
	a.connectOpts.Start = func() (int, <-chan struct{}, error) {
		fresh = newStubMachineServer(t, a, core.Version)
		return os.Getpid(), make(chan struct{}), nil
	}
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatalf("serverClient: %v", err)
	}
	if old.shutdowns.Load() != 1 || old.attaches.Load() != 0 {
		t.Fatalf("old server: %d shutdowns, %d attachments; want 1, none", old.shutdowns.Load(), old.attaches.Load())
	}
	if fresh == nil || c.Addr() != fresh.addr() || fresh.attaches.Load() != 1 {
		t.Fatalf("attached to %s; want the server the app started", c.Addr())
	}
}

// TestARebuiltServerIsAnotherVersion: every build from source of one tree
// reports the same version, so the app tells its own server from a stale one
// by its build. A server left running by an earlier build, with no sessions,
// is restarted as one of another version is, and the app attaches to the
// server of its own build.
func TestARebuiltServerIsAnotherVersion(t *testing.T) {
	a := newTestAppState(t)
	a.serverBuild = core.Version + " (built 2026-10-29 13:04:12)"
	stale := newStubMachineServerBuild(t, a, core.Version, core.Version+" (built 2026-10-29 12:11:30)")
	var fresh *stubMachineServer
	a.connectOpts.Start = func() (int, <-chan struct{}, error) {
		fresh = newStubMachineServerBuild(t, a, core.Version, a.serverBuild)
		return os.Getpid(), make(chan struct{}), nil
	}
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatalf("serverClient: %v", err)
	}
	if stale.shutdowns.Load() != 1 || stale.attaches.Load() != 0 {
		t.Fatalf("stale server: %d shutdowns, %d attachments; want 1, none", stale.shutdowns.Load(), stale.attaches.Load())
	}
	if fresh == nil || c.Addr() != fresh.addr() || fresh.attaches.Load() != 1 {
		t.Fatalf("attached to %s; want the server the app started", c.Addr())
	}
}

// TestAServerOfTheBuildNowInstalledIsUsedUntilTheAppRelaunches: a build from
// source rebuilt under the running app finds, once its server has gone and
// another has started from the new binary, a server of another build than its
// own — but the one now installed, which a relaunch of the app is offered to
// catch up with. It attaches to that server rather than standing every window
// in for it, and leaves it running.
func TestAServerOfTheBuildNowInstalledIsUsedUntilTheAppRelaunches(t *testing.T) {
	saved := installedServerBuild
	t.Cleanup(func() { installedServerBuild = saved })
	const launched, installed = " (built 2026-11-23 10:00:00)", " (built 2026-11-23 11:00:00)"
	installedServerBuild = func() string { return core.Version + installed }

	a := newTestAppState(t)
	a.serverBuild = core.Version + launched
	srv := newStubMachineServerBuild(t, a, core.Version, core.Version+installed)
	srv.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning}})
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatalf("serverClient: %v, want the server of the installed build", err)
	}
	if c.Addr() != srv.addr() || srv.attaches.Load() != 1 || srv.shutdowns.Load() != 0 {
		t.Fatalf("attached to %s (%d attachments, %d shutdowns); want the installed build's server, attached once and left running", c.Addr(), srv.attaches.Load(), srv.shutdowns.Load())
	}

	// A published build keeps to its own version: what is installed beside it
	// is for the next launch to use.
	savedSource := builtFromSource
	builtFromSource = func() bool { return false }
	t.Cleanup(func() { builtFromSource = savedSource })
	b := newTestAppState(t)
	b.serverBuild = "v0.0.1-old"
	installedServerBuild = func() string { return "v0.0.2-new" }
	other := newStubMachineServer(t, b, "v0.0.2-new")
	other.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning}})
	var mismatch *versionMismatchError
	if _, err := b.serverClient(true); !errors.As(err, &mismatch) {
		t.Fatalf("published build: serverClient = %v, want a version mismatch", err)
	}
}

// TestAStandInGoingLeavesItsSuccessorsRecord pins the stand-in's exit to a
// server's: a server removes server.json only while it is still its own. The
// app starts a successor as soon as the stand-in it shut down stops answering,
// so a stand-in that went on to remove server.json unconditionally could take
// the successor's record with it — and Connect then waits for ever on a
// server it started that records itself nowhere (twice under test-all, in
// TestARebuiltServerIsAnotherVersion).
func TestAStandInGoingLeavesItsSuccessorsRecord(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, core.Version)
	successor := newStubMachineServer(t, a, core.Version)
	old.gone()
	if addr := recordedAddr(a.connectOpts.ConfigDir); addr != successor.addr() {
		t.Fatalf("after the old stand-in went, server.json names %q; want the successor's record (%s)", addr, successor.addr())
	}
}

// TestAServerOfAnotherVersionWithSessionsIsLeftForTheUser: a server of another
// version that runs sessions is neither attached to nor stopped: the app says
// so, with both versions and the sessions a restart would stop.
func TestAServerOfAnotherVersionWithSessionsIsLeftForTheUser(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, "v0.0.1-old")
	old.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning}})
	_, err := a.serverClient(true)
	var mismatch *versionMismatchError
	if !errors.As(err, &mismatch) {
		t.Fatalf("serverClient: %v, want a version mismatch", err)
	}
	if mismatch.server != "v0.0.1-old" || len(mismatch.occ.Sessions) != 1 || mismatch.occ.Sessions[0].Project != "/work/alpha" {
		t.Fatalf("mismatch %+v", mismatch)
	}
	if old.shutdowns.Load() != 0 || old.attaches.Load() != 0 {
		t.Fatalf("old server: %d shutdowns, %d attachments; want neither", old.shutdowns.Load(), old.attaches.Load())
	}

	page := mismatchStandIn(mismatch)
	text := strings.Join((&appState{}).trParagraphs(page.message), "\n\n")
	for _, want := range []string{"v0.0.1-old", core.Version, "/work/alpha"} {
		if !strings.Contains(text, want) {
			t.Errorf("mismatch page %q does not say %q", text, want)
		}
	}
	actions := map[string]bool{}
	for _, b := range page.buttons {
		actions[b.action] = true
	}
	if !actions["restart-server"] || !actions["quit"] || len(actions) != 2 {
		t.Errorf("mismatch page offers %v, want restart-server and quit", actions)
	}
}

// TestAServerOfAnotherVersionInUseIsLeftForTheUser: a server of another
// version with no sessions is still not restarted without asking when someone
// started it by hand, another client is attached to it, or it has LAN access
// or a tunnel open. The app says so, naming what a restart would stop.
func TestAServerOfAnotherVersionInUseIsLeftForTheUser(t *testing.T) {
	for _, c := range []struct {
		name   string
		occupy func(*stubMachineServer)
		says   string
	}{
		{"started by hand", func(s *stubMachineServer) { s.handStarted.Store(true) }, "juggler serve"},
		{"another client attached", func(s *stubMachineServer) { s.attached.Store(1) }, "1 other app or terminal"},
		{"LAN on", func(s *stubMachineServer) { s.lan.Store(true) }, "LAN access"},
		{"a tunnel", func(s *stubMachineServer) { mode := "p2p"; s.tunnel.Store(&mode) }, "p2p"},
	} {
		t.Run(c.name, func(t *testing.T) {
			a := newTestAppState(t)
			old := newStubMachineServer(t, a, "v0.0.1-old")
			c.occupy(old)
			_, err := a.serverClient(true)
			mismatch, ok := asVersionMismatch(err)
			if !ok {
				t.Fatalf("serverClient: %v, want a version mismatch", err)
			}
			if old.shutdowns.Load() != 0 || old.attaches.Load() != 0 {
				t.Fatalf("old server: %d shutdowns, %d attachments; want neither", old.shutdowns.Load(), old.attaches.Load())
			}
			if text := strings.Join((&appState{}).trParagraphs(mismatchStandIn(mismatch).message), "\n\n"); !strings.Contains(text, c.says) {
				t.Errorf("mismatch page %q does not say %q", text, c.says)
			}
		})
	}
}

// TestAServerBinaryOfAnotherVersionIsABrokenInstall: when the server the app
// starts from its own binary is still another version, the install itself is
// broken — an update that stopped part-way leaves exactly this, a new app over
// an old server — and restarting it only starts the same one again. The app
// says so and offers the download, not Restart server. That holds whether or
// not the server it started is idle: one restores its sessions as it starts.
// (A server already running when the app came, of another version, is the
// ordinary mismatch: TestAServerOfAnotherVersionWithSessionsIsLeftForTheUser.)
func TestAServerBinaryOfAnotherVersionIsABrokenInstall(t *testing.T) {
	for _, published := range []bool{true, false} {
		for _, restored := range []bool{false, true} {
			name := map[bool]string{true: "published", false: "from source"}[published] +
				map[bool]string{true: ", sessions restored", false: ", idle"}[restored]
			t.Run(name, func(t *testing.T) {
				stock := builtFromSource
				builtFromSource = func() bool { return !published }
				t.Cleanup(func() { builtFromSource = stock })
				brokenInstallCase(t, published, restored)
			})
		}
	}
}

// brokenInstallCase is TestAServerBinaryOfAnotherVersionIsABrokenInstall for
// one kind of build, and a server that comes up idle or holding the sessions
// it restored: a published build is told its install is broken; one built
// from source, where a rebuild under a running app does the same, keeps the
// ordinary mismatch page.
func brokenInstallCase(t *testing.T, published, restored bool) {
	a := newTestAppState(t)
	starts := 0
	a.connectOpts.Start = func() (int, <-chan struct{}, error) {
		starts++
		s := newStubMachineServer(t, a, "v0.0.1-old")
		s.appStarted.Store(true)
		if restored {
			s.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning}})
		}
		return os.Getpid(), make(chan struct{}), nil
	}
	_, err := a.serverClient(true)
	mismatch, ok := asVersionMismatch(err)
	if !ok {
		t.Fatalf("serverClient: %v, want a version mismatch", err)
	}
	// An idle one is replaced once, by the same binary; one holding sessions
	// is not replaced without asking.
	if want := map[bool]int{false: 2, true: 1}[restored]; starts != want {
		t.Fatalf("%d starts, want %d", starts, want)
	}
	if !published {
		if mismatch.ownBinary || standInFor(err).kind != standInMismatch {
			t.Fatalf("a build from source was told its install is broken: %+v", mismatch)
		}
		return
	}
	if !mismatch.ownBinary {
		t.Fatalf("mismatch %+v; want the app's own binary blamed after it started it again", mismatch)
	}
	page := standInFor(err)
	if page.kind != standInBroken {
		t.Fatalf("stand-in %q, want %q", page.kind, standInBroken)
	}
	text := strings.Join((&appState{}).trParagraphs(page.message), "\n\n")
	for _, want := range []string{"v0.0.1-old", core.Version} {
		if !strings.Contains(text, want) {
			t.Errorf("broken-install page %q does not say %q", text, want)
		}
	}
	if actions := standInActions(page); !slices.Equal(actions, []string{"download-app", "quit"}) {
		t.Errorf("broken-install page offers %v, want download-app and quit", actions)
	}
}

// TestAServerBinaryThatCannotRunIsABrokenInstall: a server binary that is
// missing, cut short or refused by the system cannot be fixed by trying again
// alone, so its failure leads with the download. A failure that is not the
// binary's keeps the ordinary page.
func TestAServerBinaryThatCannotRunIsABrokenInstall(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "juggler.exe")
	t.Setenv("JUGGLER_SERVER_BIN", bin)
	for _, c := range []struct {
		name string
		err  error
		want string
	}{
		{"missing", fmt.Errorf("start the Juggler server: %w", &fs.PathError{Op: "fork/exec", Path: bin, Err: fs.ErrNotExist}), standInBroken},
		{"not found on lookup", fmt.Errorf("start the Juggler server: %w", &exec.Error{Name: bin, Err: exec.ErrNotFound}), standInBroken},
		{"another file", fmt.Errorf("read server.json: %w", &fs.PathError{Op: "open", Path: filepath.Join(t.TempDir(), "server.json"), Err: fs.ErrPermission}), standInFailed},
		{"no path at all", errors.New("the server did not answer"), standInFailed},
	} {
		t.Run(c.name, func(t *testing.T) {
			page := standInFor(c.err)
			if page.kind != c.want {
				t.Fatalf("stand-in %q, want %q", page.kind, c.want)
			}
			if c.want == standInBroken {
				if actions := standInActions(page); !slices.Equal(actions, []string{"download-app", "retry-server", "quit"}) {
					t.Errorf("offers %v, want download-app, retry-server and quit", actions)
				}
			}
		})
	}
}

// TestARestartStopsOnlyWhatTheUserWasShown: Restart server stops the server of
// another version only while it holds no more than its stand-in said it would
// stop. One that has gained a session since is left running, and the restart
// says what it holds now, for the stand-in to be drawn again.
func TestARestartStopsOnlyWhatTheUserWasShown(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, "v0.0.1-old")
	old.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning}})
	_, err := a.serverClient(true)
	mismatch, ok := asVersionMismatch(err)
	if !ok {
		t.Fatalf("serverClient: %v, want a version mismatch", err)
	}
	old.list.Store(&[]machineserver.Session{
		{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning},
		{ID: "s2", Project: "/work/late", State: machineserver.SessionRunning},
	})
	err = a.restartServer(mismatch)
	again, ok := asVersionMismatch(err)
	if !ok || len(again.occ.Sessions) != 2 {
		t.Fatalf("restart after a session opened: %v; want the mismatch again, with both sessions", err)
	}
	if old.shutdowns.Load() != 0 || old.refusals.Load() != 1 {
		t.Fatalf("old server: %d shutdowns, %d refused; want it asked once, and refusing", old.shutdowns.Load(), old.refusals.Load())
	}
	if text := strings.Join((&appState{}).trParagraphs(mismatchStandIn(again).message), "\n\n"); !strings.Contains(text, "/work/late") {
		t.Errorf("the redrawn page %q does not name the session that opened", text)
	}
	if err := a.restartServer(again); err != nil || old.shutdowns.Load() != 1 {
		t.Fatalf("restart as shown: %v, %d shutdowns; want the server stopped", err, old.shutdowns.Load())
	}
}

// TestAnIdleServerNeedingARelaunchIsRelaunchedForTheWindow: a project the
// server will not open because another build is installed in its place opens
// once the server has relaunched into that build — which one with no work
// running is, without asking — on the server that replaced it.
func TestAnIdleServerNeedingARelaunchIsRelaunchedForTheWindow(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, core.Version)
	old.relaunchNeeded.Store(true)
	proj := t.TempDir()
	got, _, err := a.resolveWindow(windowSpec{project: proj}, true)
	next := old.successor.Load()
	if err != nil || next == nil || old.relaunches.Load() != 1 {
		t.Fatalf("resolve a project on an idle server needing a relaunch: %q, %v, %d relaunches; want it relaunched once", got, err, old.relaunches.Load())
	}
	if want := "http://" + next.addr() + strings.TrimSuffix(stubLink(proj), "/"); got != want {
		t.Fatalf("resolved to %q, want the session on the relaunched server, %q", got, want)
	}
}

// TestARelaunchStopsOnlyWhatTheUserWasShown: a project the server will not
// open until it relaunches, on a server with work running, is the relaunch's
// stand-in, saying which build is installed and what a relaunch stops; and
// Relaunch server relaunches it only while it holds no more than that. One
// that has gained a session since is left running, and the relaunch says what
// it holds now, for the stand-in to be drawn again.
func TestARelaunchStopsOnlyWhatTheUserWasShown(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, core.Version)
	old.relaunchNeeded.Store(true)
	old.running.Store(&machineserver.BusyWork{Conversations: 1})
	installed := "v9.9.9"
	old.installedBuild.Store(&installed)
	old.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning, Busy: true}})
	_, _, err := a.resolveWindow(windowSpec{project: t.TempDir()}, true)
	need, ok := asRelaunchNeeded(err)
	if !ok || need.installed != installed || len(need.occ.Sessions) != 1 || old.relaunches.Load() != 0 {
		t.Fatalf("resolve a project on a busy server needing a relaunch: %v, %d relaunches; want the relaunch to ask, naming %s and the session", err, old.relaunches.Load(), installed)
	}
	if text := strings.Join((&appState{}).trParagraphs(standInFor(err).message), "\n\n"); !strings.Contains(text, installed) || !strings.Contains(text, "/work/alpha") {
		t.Errorf("the stand-in %q does not name the build installed and the session a relaunch stops", text)
	}
	old.list.Store(&[]machineserver.Session{
		{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning, Busy: true},
		{ID: "s2", Project: "/work/late", State: machineserver.SessionRunning},
	})
	err = a.relaunchServer(need)
	again, ok := asRelaunchNeeded(err)
	if !ok || len(again.occ.Sessions) != 2 || old.relaunches.Load() != 0 || old.refusals.Load() != 1 {
		t.Fatalf("relaunch after a session opened: %v, %d relaunches, %d refused; want it asked once and refusing, saying it holds both", err, old.relaunches.Load(), old.refusals.Load())
	}
	if text := strings.Join((&appState{}).trParagraphs(relaunchStandIn(again).message), "\n\n"); !strings.Contains(text, "/work/late") {
		t.Errorf("the redrawn page %q does not name the session that opened", text)
	}
	if err := a.relaunchServer(again); err != nil || old.relaunches.Load() != 1 {
		t.Fatalf("relaunch as shown: %v, %d relaunches; want it relaunched", err, old.relaunches.Load())
	}
}

// TestRelaunchServerLeavesAServerThatRelaunchedByItself: a server that needed
// a relaunch, and has relaunched by itself since its work ended, is not
// relaunched again when the user then clicks Relaunch server on the page shown
// for it. On Unix the process that replaces it keeps its pid and address (it
// execs), so only its control token tells it apart.
func TestRelaunchServerLeavesAServerThatRelaunchedByItself(t *testing.T) {
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	srv.relaunchNeeded.Store(true)
	srv.running.Store(&machineserver.BusyWork{Conversations: 1})
	srv.list.Store(&[]machineserver.Session{{ID: "s1", Project: "/work/alpha", State: machineserver.SessionRunning, Busy: true}})
	_, _, err := a.resolveWindow(windowSpec{project: t.TempDir()}, true)
	need, ok := asRelaunchNeeded(err)
	if !ok {
		t.Fatalf("resolve a project on a busy server needing a relaunch: %v; want the relaunch to ask", err)
	}
	srv.reexec("stub-token-relaunched")
	srv.relaunchNeeded.Store(false)
	srv.running.Store(nil)
	if err := a.relaunchServer(need); err != nil || srv.relaunches.Load() != 0 || srv.refusals.Load() != 0 {
		t.Fatalf("relaunch of a server that has relaunched already: %v, %d relaunches, %d refused; want nothing asked of it", err, srv.relaunches.Load(), srv.refusals.Load())
	}
}

// TestAWindowResolvesToItsProjectsSessionOrTheServersPage: a project's window
// loads that project's session on the server, and an empty one the server's
// own page. A project the server will not open is the server's page instead,
// with the reason. The open names the app's attachment, so the server keeps the
// session for the window however slowly it loads.
func TestAWindowResolvesToItsProjectsSessionOrTheServersPage(t *testing.T) {
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	base := "http://" + srv.addr()
	proj := t.TempDir()

	got, server, err := a.resolveWindow(windowSpec{project: proj}, true)
	on := serverProc{addr: srv.addr(), pid: os.Getpid()}
	if want := base + strings.TrimSuffix(stubLink(proj), "/"); err != nil || got != want || server != on {
		t.Fatalf("resolve a project: %q on %+v, %v; want its link %s on %+v", got, server, err, want, on)
	}
	if p := <-srv.opened; p != proj {
		t.Fatalf("opened %q, want %q", p, proj)
	}
	if att := *srv.openedFor.Load(); att != "att" {
		t.Fatalf("the open named attachment %q, want the app's (att)", att)
	}
	if got, server, err := a.resolveWindow(windowSpec{}, true); err != nil || got != base || server != on {
		t.Fatalf("resolve an empty window: %q on %+v, %v; want %s on %+v", got, server, err, base, on)
	}

	refusal := "project /gone: no such file or directory"
	srv.refuseOpen.Store(&refusal)
	_, _, err = a.resolveWindow(windowSpec{project: "/gone"}, true)
	var failed *openFailedError
	if !errors.As(err, &failed) || failed.serverURL != base || failed.server != on || !strings.Contains(failed.Error(), "no such file") {
		t.Fatalf("resolve a project the server refuses: %v; want the server's page with why", err)
	}
}

// TestAttachShowsAChosenSessionInTheEmptyWindow: a session chosen on the
// server's page in an empty window opens in that same window, which from then
// on is that project's window — only for a session the server is running.
// (A project window moving in place, and who may not ask:
// window_switching_test.go.)
func TestAttachShowsAChosenSessionInTheEmptyWindow(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	a.workspace = newWorkspaceStoreAt(workspacePath(t))
	srv := newStubMachineServer(t, a, core.Version)
	base := "http://" + srv.addr()
	srv.list.Store(&[]machineserver.Session{{ID: "s7", Project: "/work/alpha", Link: "/p/alpha-0123abcd/", State: machineserver.SessionRunning}})
	empty := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{serverURL: base}})
	if _, err := a.serverClient(true); err != nil {
		t.Fatal(err)
	}

	post := func(e *winEntry, session string) int {
		rec := httptest.NewRecorder()
		a.controlAttach(rec, httptest.NewRequest(http.MethodPost, "/win/"+e.id+"/attach?session="+session, nil), e)
		return rec.Code
	}
	if code := post(empty, "nope"); code != http.StatusNotFound {
		t.Fatalf("attach to a session the server is not running: %d, want 404", code)
	}
	if code := post(empty, "s7"); code != http.StatusNoContent {
		t.Fatalf("attach: %d, want 204", code)
	}
	var spec windowSpec
	var url string
	a.reg(func(*regState) { spec, url = empty.view.spec, empty.view.serverURL })
	if spec != (windowSpec{project: "/work/alpha"}) || url != base+"/p/alpha-0123abcd" {
		t.Fatalf("after attach the window is %+v on %s; want /work/alpha at its link on %s", spec, url, base)
	}
	// Let the workspace save land before the test's directory goes.
	a.workspace.flush(nil)
}

// TestAttachOpensTheSessionAtTheConversationItNames: an attach that names one
// of the session's conversations (the sessions page's Needs you rows do) loads
// the session's page linked to it (?c=), in a window on this machine's server
// and in one on a server by URL alike. The link is the page's to read once, not
// the window's: what the window shows, and so what a relaunch restores, is the
// session's own address. A conversation id that is not one is dropped, and the
// session opened all the same.
func TestAttachOpensTheSessionAtTheConversationItNames(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	a.workspace = newWorkspaceStoreAt(workspacePath(t))
	srv := newStubMachineServer(t, a, core.Version)
	base := "http://" + srv.addr()
	srv.list.Store(&[]machineserver.Session{{ID: "s7", Project: "/work/alpha", Link: "/p/alpha-0123abcd/", State: machineserver.SessionRunning}})
	if _, err := a.serverClient(true); err != nil {
		t.Fatal(err)
	}
	const server = "http://devbox:3939"

	var pages []string
	orig := viewShown
	viewShown = func(_ *winEntry, _ windowView, page string) { pages = append(pages, page) }
	t.Cleanup(func() { viewShown = orig })

	for _, tc := range []struct {
		name, query, want string
		win               *winEntry
	}{
		{"this machine's server", "session=s7&conversation=conv_abc123", "conv_abc123",
			&winEntry{id: "w1", role: roleMain, view: windowView{serverURL: base}}},
		{"a server by URL", "session=s7&link=%2Fp%2Falpha-0123abcd%2F&conversation=conv_abc123", "conv_abc123",
			&winEntry{id: "w2", role: roleMain, view: windowView{spec: windowSpec{url: server, connected: true}, serverURL: server}}},
		{"a malformed id", "session=s7&conversation=..%2Fevil", "",
			&winEntry{id: "w3", role: roleMain, view: windowView{serverURL: base}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := registerWindow(a, tc.win)
			// Gone after, or the next case's attach of the same project would
			// raise this window rather than move its own (controlAttach).
			t.Cleanup(func() { a.reg(func(st *regState) { delete(st.windows, e.id) }) })
			pages = nil
			rec := httptest.NewRecorder()
			a.controlAttach(rec, httptest.NewRequest(http.MethodPost, "/win/"+e.id+"/attach?"+tc.query, nil), e)
			if rec.Code != http.StatusNoContent {
				t.Fatalf("attach: %d, want 204", rec.Code)
			}
			if len(pages) != 1 {
				t.Fatalf("the attach loaded %d pages, want 1: %q", len(pages), pages)
			}
			u, err := url.Parse(pages[0])
			if err != nil {
				t.Fatal(err)
			}
			if got := u.Query().Get("c"); got != tc.want || u.Query().Has("c") != (tc.want != "") {
				t.Errorf("the page loaded is %s; want it linked to %q", pages[0], tc.want)
			}
			var shown string
			a.reg(func(*regState) { shown = e.view.serverURL })
			if strings.Contains(shown, "?") {
				t.Errorf("the window shows %s, which keeps the link; want the session's own address", shown)
			}
		})
	}
	a.workspace.flush(nil)
}

// TestQuitTalliesBusySessionsFromOneList: what a quit or an update restart
// would stop, on a server only this app holds up, is every busy session on
// it and every background task running in any session, each named with its
// project, read from one sessions list.
func TestQuitTalliesBusySessionsFromOneList(t *testing.T) {
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	srv.list.Store(&[]machineserver.Session{
		{ID: "a", Project: "/a", State: machineserver.SessionRunning, Busy: true},
		{ID: "b", Project: "/b", State: machineserver.SessionRunning, BackgroundTasks: 1, BackgroundTaskNames: []string{"dev server"}},
		{ID: "c", Project: "/c", State: machineserver.SessionRunning, Busy: true, BackgroundTasks: 2, BackgroundTaskNames: []string{"watch", "tail log"}},
	})
	if _, err := a.serverClient(true); err != nil {
		t.Fatal(err)
	}
	want := machineserver.BusyWork{Conversations: 2, Tasks: 3, Named: []machineserver.NamedTask{
		{Name: "dev server", Project: "/b"}, {Name: "watch", Project: "/c"}, {Name: "tail log", Project: "/c"},
	}}
	if got := a.whatAQuitStops(); !reflect.DeepEqual(got, want) {
		t.Fatalf("whatAQuitStops = %+v, want %+v", got, want)
	}
}

// TestQuitAsksForBackgroundTasksAlone: a background task outlives the turn
// that started it, so a quit can stop one while no conversation is working.
// A quit, an update restart and a relaunch each ask first, the same native
// question naming the task and its project — a restart and a relaunch as a
// sheet on the window that asked — and a user who keeps working stops nothing.
func TestQuitAsksForBackgroundTasksAlone(t *testing.T) {
	saved := updaterRestart
	t.Cleanup(func() { updaterRestart = saved })
	restarts := 0
	updaterRestart = func() error { restarts++; return nil }

	a := newTestAppState(t)
	registerTestWindow(a, "w1")
	srv := newStubMachineServer(t, a, core.Version)
	srv.list.Store(&[]machineserver.Session{{ID: "a", Project: "/code/cmajor-dev", State: machineserver.SessionRunning,
		BackgroundTasks: 1, BackgroundTaskNames: []string{"808 Cmajor patch server"}}})
	if _, err := a.serverClient(true); err != nil {
		t.Fatal(err)
	}

	var asked []string
	orig := confirmStopsDiscard
	confirmStopsDiscard = func(a *appState, _ application.Window, action stoppingAction, stops machineserver.BusyWork) bool {
		asked = append(asked, a.tr(action.title)+": "+a.tr(stops.Prompt(action.kind)))
		return false
	}
	t.Cleanup(func() { confirmStopsDiscard = orig })
	if a.confirmThenQuit() {
		t.Fatal("the quit went ahead though the user chose to keep working")
	}
	if rec := controlRequest(a, http.MethodPost, "/win/w1/updater?op=restart"); rec.Code != http.StatusConflict || restarts != 0 {
		t.Fatalf("update restart the user kept working through: %d %s, %d restarts; want 409 and none", rec.Code, rec.Body.String(), restarts)
	}
	want := []string{
		"Quit Juggler?: A background task is still running. Quitting will stop it.\n\n• 808 Cmajor patch server — cmajor-dev",
		"Restart to update?: A background task is still running. Restarting to update will stop it.\n\n• 808 Cmajor patch server — cmajor-dev",
	}
	if !slices.Equal(asked, want) {
		t.Fatalf("asked %q, want %q", asked, want)
	}
}

// TestQuitStopsNothingOnAServerThatOutlivesTheApp: a server started by hand,
// or one another local client holds up — a terminal's juggler, another app —
// goes on when this app lets it go, and its sessions run their turns to the
// end with no viewer. A quit stops none of them, so there is nothing to warn
// of.
func TestQuitStopsNothingOnAServerThatOutlivesTheApp(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*stubMachineServer)
	}{
		{"started by hand", func(s *stubMachineServer) { s.handStarted.Store(true) }},
		{"another client attached", func(s *stubMachineServer) { s.attached.Store(1) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newTestAppState(t)
			srv := newStubMachineServer(t, a, core.Version)
			srv.list.Store(&[]machineserver.Session{{ID: "a", Project: "/a", State: machineserver.SessionRunning, Busy: true, BackgroundTasks: 1}})
			tc.setup(srv)
			if _, err := a.serverClient(true); err != nil {
				t.Fatal(err)
			}
			if got := a.whatAQuitStops(); !got.Quiet() {
				t.Fatalf("whatAQuitStops = %+v, want nothing", got)
			}
			saved := updaterRestart
			updaterRestart = func() error { return errors.New("nothing staged") }
			t.Cleanup(func() { updaterRestart = saved })
			rec := httptest.NewRecorder()
			a.handleUpdaterRestart(rec, httptest.NewRequest(http.MethodPost, "/win/w1/updater?op=restart", nil), nil)
			if rec.Code == http.StatusConflict {
				t.Fatalf("update restart: %d %s; want no busy refusal", rec.Code, rec.Body.String())
			}
		})
	}
}

// returnsPromptly runs fn, which waits only on its own work, and fails the test
// unless it returns while a slow call on the app's connection is still held
// by the test. The test's deadline is the only clock, there so a hang fails
// with a message rather than the binary's timeout.
func returnsPromptly(t *testing.T, name string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	var deadline <-chan time.Time
	if d, ok := t.Deadline(); ok {
		timer := time.NewTimer(time.Until(d) - 10*time.Second)
		defer timer.Stop()
		deadline = timer.C
	}
	select {
	case <-done:
	case <-deadline:
		t.Fatalf("%s did not return while a slow call on the server connection was still running: it waited for that call", name)
	}
}

// TestARestartWaitingOnTheServerHoldsUpNoQuickCall: a restart waits for the
// old server to go, for as long as its drain takes. Meanwhile what Cmd+Q
// reads (whatAQuitStops) and what a quit does (detachServer) still return,
// bounded by their own work.
func TestARestartWaitingOnTheServerHoldsUpNoQuickCall(t *testing.T) {
	a := newTestAppState(t)
	old := newStubMachineServer(t, a, "v0.0.1-old")
	release := make(chan struct{})
	letGo := sync.OnceFunc(func() { close(release) })
	t.Cleanup(letGo)
	old.linger.Store(&release)
	restarted := make(chan error, 1)
	go func() { restarted <- a.restartServer(&versionMismatchError{app: a.wantBuild(), server: "v0.0.1-old"}) }()
	<-old.shutdownAsked

	returnsPromptly(t, "whatAQuitStops", func() { a.whatAQuitStops() })
	returnsPromptly(t, "detachServer", a.detachServer)
	select {
	case err := <-restarted:
		t.Fatalf("the restart ended (%v) before the old server went", err)
	default:
	}
	letGo()
	if err := <-restarted; err != nil {
		t.Fatalf("restartServer: %v", err)
	}
}

// TestAWindowWaitingForItsServerToGoHoldsUpNoQuickCall: a window whose open
// caught the server on its way out (503) waits for that server to end the
// app's attachment. Meanwhile whatAQuitStops still reads the server's list, and
// detachServer still lets the server go — which ends the wait.
func TestAWindowWaitingForItsServerToGoHoldsUpNoQuickCall(t *testing.T) {
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	srv.list.Store(&[]machineserver.Session{{ID: "a", Project: "/a", State: machineserver.SessionRunning, Busy: true}})
	if _, err := a.serverClient(true); err != nil {
		t.Fatal(err)
	}
	going := "the machine server is shutting down"
	srv.refuseOpen.Store(&going)
	srv.refuseStatus.Store(http.StatusServiceUnavailable)
	resolved := make(chan error, 1)
	go func() {
		_, _, err := a.resolveWindow(windowSpec{project: t.TempDir()}, true)
		resolved <- err
	}()
	<-srv.opened

	returnsPromptly(t, "whatAQuitStops", func() {
		if got := a.whatAQuitStops(); got.Conversations != 1 {
			t.Errorf("whatAQuitStops = %+v, want 1 conversation", got)
		}
	})
	returnsPromptly(t, "detachServer", a.detachServer)
	<-resolved
}

// TestConcurrentCallersShareOneAttach: two windows asking for the server at
// once share one Connect and one attachment — the second waits for the
// first's, held here mid-attach, rather than starting its own.
func TestConcurrentCallersShareOneAttach(t *testing.T) {
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	release := make(chan struct{})
	letGo := sync.OnceFunc(func() { close(release) })
	t.Cleanup(letGo)
	srv.holdAttach.Store(&release)

	got := make(chan error, 2)
	for range 2 {
		go func() {
			c, err := a.serverClient(true)
			if err == nil && c.Addr() != srv.addr() {
				err = errors.New("a client of " + c.Addr() + ", not the stand-in")
			}
			got <- err
		}()
	}
	<-srv.attaching
	letGo()
	for range 2 {
		if err := <-got; err != nil {
			t.Fatalf("serverClient: %v", err)
		}
	}
	if n := srv.attaches.Load(); n != 1 {
		t.Fatalf("%d attachments for two concurrent callers, want 1", n)
	}
}

// registerWindow adds e to a's registry, with a secret of its own.
func registerWindow(a *appState, e *winEntry) *winEntry {
	withSecret(e)
	a.reg(func(st *regState) { st.windows[e.id] = e })
	return e
}
