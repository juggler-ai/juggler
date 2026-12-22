//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
)

// A server the user connected to by typing its address comes back next launch,
// like a project window does. A window the app was told to open with --url does
// not: that address is usually a local server's port for this run only.

func TestAConnectedServerIsPartOfTheRestoredWorkspace(t *testing.T) {
	a := newTestAppState(t)
	a.reg(func(st *regState) {
		st.windows["w1"] = &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/tmp/one"}}}
		st.windows["w2"] = &winEntry{id: "w2", role: roleMain, view: windowView{spec: windowSpec{url: "http://127.0.0.1:52011"}}}
		st.windows["w3"] = &winEntry{id: "w3", role: roleMain, view: windowView{spec: windowSpec{url: "http://devbox:8080", connected: true}}}
	})

	var specs []windowSpec
	a.reg(func(st *regState) { specs = restorableSpecs(st) })

	if len(specs) != 2 || specs[0].project != "/tmp/one" || specs[1] != (windowSpec{url: "http://devbox:8080", connected: true}) {
		t.Fatalf("the project window and the connected server come back, the --url window does not; got %v", specs)
	}
}

func TestAConnectedServerSurvivesTheWorkspaceFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspace.json")
	entries := []workspaceEntry{
		windowSpec{project: "/tmp/one"}.entry(),
		windowSpec{url: "http://devbox:8080", connected: true}.entry(),
	}
	writeWorkspaceFile(path, workspaceFile{Windows: entries})

	got := (&workspaceStore{path: path}).load()

	if len(got) != 2 || got[1] != (windowSpec{url: "http://devbox:8080", connected: true}) {
		t.Fatalf("a connected server must load back as one, got %v", got)
	}
}

// An address written under the "url" key is what a --url window is filed as,
// and is never restored, whichever build wrote it.
func TestAURLEntryInTheWorkspaceFileIsNotRestored(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspace.json")
	if err := os.WriteFile(path, []byte(`{"windows":[{"url":"http://127.0.0.1:52011"},{"project":"/tmp/one"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	got := (&workspaceStore{path: path}).load()

	if len(got) != 1 || got[0].project != "/tmp/one" {
		t.Fatalf("only the project window should load, got %v", got)
	}
}

// A second launch with --url onto a server that is already open in a connected
// window raises that window rather than opening another one.
func TestAConnectedWindowIsTheSameViewAsAURLWindowOnTheSameServer(t *testing.T) {
	if !(windowSpec{url: "http://devbox:8080", connected: true}).sameView(windowSpec{url: "http://devbox:8080"}) {
		t.Error("a --url launch should find the connected window on the same server")
	}
	if (windowSpec{url: "http://devbox:8080"}).sameView(windowSpec{url: "http://devbox:9090"}) {
		t.Error("two servers are two views")
	}
	if (windowSpec{project: "/tmp/one"}).sameView(windowSpec{}) {
		t.Error("a project window is not an empty one")
	}
}

// Windows on one server showing different projects there keep a frame each,
// so a next launch puts each back where it was rather than all where the last
// one moved to.
func TestWindowsOnOneServerKeepTheirOwnFrames(t *testing.T) {
	const server = "http://devbox:8080"
	a := newTestAppState(t)
	a.remoteFrames = newRemoteFramesAt(filepath.Join(t.TempDir(), "remote-frames.json"))
	specA := windowSpec{url: server, connected: true, remoteProject: "/home/me/a"}
	specB := windowSpec{url: server, connected: true, remoteProject: "/home/me/b"}
	wa := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: specA, serverURL: server + "/p/a-0123abcd"}})
	wb := registerWindow(a, &winEntry{id: "w2", role: roleMain, view: windowView{spec: specB, serverURL: server + "/p/b-0123abcd"}})

	a.storeFrame(context.Background(), wa, core.WindowState{X: 10, Y: 10, Width: 800, Height: 600, HasPos: true})
	a.storeFrame(context.Background(), wb, core.WindowState{X: 500, Y: 300, Width: 900, Height: 700, HasPos: true})

	if got, ok := a.remoteFrames.get(remoteFrameSlot(specA), roleMain); !ok || got.X != 10 || got.Width != 800 {
		t.Errorf("project a's window reopens at %+v (%v), want its own frame", got, ok)
	}
	if got, ok := a.remoteFrames.get(remoteFrameSlot(specB), roleMain); !ok || got.X != 500 || got.Width != 900 {
		t.Errorf("project b's window reopens at %+v (%v), want its own frame", got, ok)
	}
}

// A window on a project of a server with no frame of its own yet — its first
// launch there, or a frame kept under the server alone — opens at the
// server's, rather than at the default frame.
func TestARemoteProjectsWindowFallsBackToItsServersFrame(t *testing.T) {
	const server = "http://devbox:8080"
	a := newTestAppState(t)
	a.remoteFrames = newRemoteFramesAt(filepath.Join(t.TempDir(), "remote-frames.json"))
	a.remoteFrames.put(server, roleMain, core.WindowState{X: 40, Y: 50, Width: 1000, Height: 800, HasPos: true})

	got, ok := a.remoteFrame(windowSpec{url: server, connected: true, remoteProject: "/home/me/a"}, roleMain)
	if !ok || got.X != 40 || got.Width != 1000 {
		t.Errorf("a project with no frame of its own opens at %+v (%v), want the server's", got, ok)
	}
	a.remoteFrames.put(remoteFrameSlot(windowSpec{url: server, remoteProject: "/home/me/a"}), roleMain,
		core.WindowState{X: 7, Y: 8, Width: 700, Height: 500, HasPos: true})
	if got, _ := a.remoteFrame(windowSpec{url: server, connected: true, remoteProject: "/home/me/a"}, roleMain); got.X != 7 {
		t.Errorf("a project with a frame of its own opens at %+v, want its own", got)
	}
}

func TestNormaliseServerURL(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"devbox:8080", "http://devbox:8080"},
		{"  http://devbox:8080/  ", "http://devbox:8080"},
		{"https://juggler.example.com/some/page?x=1#y", "https://juggler.example.com"},
		{"HTTP://DevBox:8080", "http://devbox:8080"},
		{"192.168.1.20:7000", "http://192.168.1.20:7000"},
		{"http://[fe80::1]:7000", "http://[fe80::1]:7000"},
		{"http://[fe80::1%25en0]:7000", ""},
		{"[fe80::1%en0]:7000", ""},
		{"", ""},
		{"   ", ""},
		{"ftp://devbox", ""},
		{"file:///etc/passwd", ""},
		{"javascript:alert(1)", ""},
		{"http://", ""},
		{"http://user:pw@devbox:8080", ""},
		{"devbox:notaport", ""},
	}
	for _, c := range cases {
		if got, ok := normaliseServerURL(c.in); got != c.want || ok != (c.want != "") {
			t.Errorf("normaliseServerURL(%q) = %q, %v; want %q", c.in, got, ok, c.want)
		}
	}
}

// What a page can ask the app to switch its window to is bounded by which page
// asks. A window on a server by URL is showing a page that server sent; if it
// could name another host, every server ever connected to could put windows
// onto anywhere, with a place in the workspace set.
func TestAWindowOnAServerByURLCannotSwitchToAnother(t *testing.T) {
	for _, spec := range []windowSpec{{url: "http://devbox:8080"}, {url: "http://devbox:8080", connected: true}} {
		a := newTestAppState(t)
		registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: spec, serverURL: spec.url}})

		rec := controlRequest(a, http.MethodPost, "/win/w1/switch-server?url=http%3A%2F%2Felsewhere%3A1")

		if rec.Code != http.StatusForbidden {
			t.Fatalf("%+v: status = %d, want %d", spec, rec.Code, http.StatusForbidden)
		}
		var body struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || !strings.Contains(body.Error, "new window") {
			t.Fatalf("%+v: the refusal should say where to connect from instead, got %q (%v)", spec, rec.Body.String(), err)
		}
	}
}

func TestSwitchServerRefusesAnAddressThatIsNotAServer(t *testing.T) {
	a := newTestAppState(t)
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{}, serverURL: "http://127.0.0.1:4000"}})

	rec := controlRequest(a, http.MethodPost, "/win/w1/switch-server?url=file%3A%2F%2F%2Fetc")

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}
	var body struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Error == "" {
		t.Fatalf("the refusal should say what was wrong with the address, got %q (%v)", rec.Body.String(), err)
	}
}

// The recovery actions belong to the unreachable-server page, and only to it: a
// working window cannot be made to replace itself.
func TestOnlyAnUnreachableServerWindowTakesItsRecoveryActions(t *testing.T) {
	a := newTestAppState(t)
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: "http://127.0.0.1:4000/p/p-0123abcd"}})

	for _, action := range []string{"retry-server", "open-local"} {
		rec := controlRequest(a, http.MethodPost, "/win/w1/"+action)
		if rec.Code != http.StatusConflict {
			t.Errorf("%s on a window showing its server: status = %d, want %d", action, rec.Code, http.StatusConflict)
		}
	}
}

// Opening a window onto a server by URL waits a bounded time for it to answer:
// a host that never answers must not hold the window back for the length of
// every retry's own timeout.
func TestReadWindowStateGivesUpOnAServerThatNeverAnswers(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	// Accepts, and never says anything.
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, _, reached, _ := readWindowState(ctx, "http://"+ln.Addr().String(), roleMain, untilCtxDone)

	if reached {
		t.Fatal("a server that never answered was reported reached")
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("gave up after %v; the budget was 300ms", took)
	}
}

// A server by URL is asked for the whole of its budget, however fast each ask
// fails. Just after launch macOS refuses this app's first connections onto the
// local network at once ("no route to host") until its Local Network grant
// applies, and a count of quick refusals would give up on a server that is
// there before the grant does.
func TestOpeningARemoteWindowKeepsAskingForItsWholeBudget(t *testing.T) {
	prevHTTP, prevPause := windowStateHTTP, reachRetryPause
	t.Cleanup(func() { windowStateHTTP, reachRetryPause = prevHTTP, prevPause })
	reachRetryPause = time.Millisecond
	refusals := 0
	windowStateHTTP = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		if refusals < 100 {
			refusals++
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.EHOSTUNREACH)}
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"hasState":false}`))}, nil
	})}

	a := newTestAppState(t)
	if _, _, reached := a.openingState(windowSpec{url: "http://devbox:3939", connected: true}, "http://devbox:3939", roleMain); !reached {
		t.Fatalf("gave up after %d refusals, well inside the budget", refusals)
	}
}

// An unreachable server's page that keeps trying shows its server in its place
// once it answers, with no click: just after launch macOS refuses this app the
// local network for longer than opening a window waits ("no route to host"),
// and the server is there all along. While it is silent, a check changes
// nothing. A page the user stopped reconnecting is left for a click.
func TestAnUnreachableServerPageOpensItsServerOnceItAnswers(t *testing.T) {
	prevHTTP := windowStateHTTP
	t.Cleanup(func() { windowStateHTTP = prevHTTP })
	var up atomic.Bool
	windowStateHTTP = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		if !up.Load() {
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.EHOSTUNREACH)}
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"hasState":false}`))}, nil
	})}
	a := newTestAppState(t)
	a.ctlPort = 5000
	shown := make(chan windowView, 4)
	prevShown := viewShown
	viewShown = func(_ *winEntry, v windowView, _ string) { shown <- v }
	t.Cleanup(func() { viewShown = prevShown })

	server := addressWithNoServer(t)
	spec := windowSpec{url: server, connected: true}
	registerStandIn(a, "w1", spec, unreachableStandIn(server, true))
	if _, page := standInPageOf(t, a, "w1"); !strings.Contains(page, `data-check="/`+controlSecretOf(a, "w1")+`/win/w1/check-server"`) {
		t.Fatalf("the page does not ask its window whether the server answers:\n%s", page)
	}
	if answered(t, controlRequest(a, http.MethodPost, "/win/w1/check-server")) {
		t.Fatal("a server that refuses every ask was said to answer")
	}
	select {
	case v := <-shown:
		t.Fatalf("a check of a silent server moved the window to %+v", v)
	default:
	}

	up.Store(true)
	if !answered(t, controlRequest(a, http.MethodPost, "/win/w1/check-server")) {
		t.Fatal("a server that answers was said not to")
	}
	if v := <-shown; v.standIn != nil || v.spec != spec {
		t.Fatalf("the window moved to %+v; want its server, filed as %+v", v, spec)
	}

	registerStandIn(a, "w2", spec, unreachableStandIn(server, false))
	if rec := controlRequest(a, http.MethodPost, "/win/w2/check-server"); rec.Code != http.StatusConflict {
		t.Fatalf("a page the user stopped reconnecting checked its server: status %d, want 409", rec.Code)
	}
	if _, page := standInPageOf(t, a, "w2"); strings.Contains(page, `data-check="`) {
		t.Fatal("a page the user stopped reconnecting asks whether its server answers")
	}
}

// An unreachable server's page says so when macOS is what keeps the app off
// the local network (localNetworkDenied) — a refused connection alone cannot
// tell that from a computer that is off — with a way to the setting, and says
// it no longer once the app is let on, without a reload: its checks carry
// whether the app is still refused. The way to the setting is the unreachable
// page's alone.
func TestAnUnreachableServerPageSaysWhenMacOSBlocksTheApp(t *testing.T) {
	prevHTTP, prevDenied := windowStateHTTP, localNetworkDenied
	t.Cleanup(func() { windowStateHTTP, localNetworkDenied = prevHTTP, prevDenied })
	windowStateHTTP = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.EHOSTUNREACH)}
	})}
	var denied atomic.Bool
	localNetworkDenied = denied.Load
	a := newTestAppState(t)
	a.ctlPort = 5000
	const server = "http://devbox:3939"
	registerStandIn(a, "w1", windowSpec{url: server, connected: true}, unreachableStandIn(server, true))
	settings := `data-action="/` + controlSecretOf(a, "w1") + `/win/w1/open-network-settings"`

	// blockedShown reads whether the page draws the warning and the way to the
	// setting shown, and checks that it draws both, either way, for its checks
	// to show or hide.
	blockedShown := func() bool {
		t.Helper()
		_, page := standInPageOf(t, a, "w1")
		if !strings.Contains(page, "macOS is blocking Juggler from the local network") || !strings.Contains(page, settings) {
			t.Fatalf("the page does not draw the warning and the way to the setting:\n%s", page)
		}
		shown, hidden := strings.Count(page, ` data-blocked="1">`), strings.Count(page, ` data-blocked="1" hidden="hidden">`)
		if shown+hidden != 2 || shown*hidden != 0 {
			t.Fatalf("the page draws %d blocked parts shown and %d hidden, want both one way:\n%s", shown, hidden, page)
		}
		return shown == 2
	}
	check := func() bool {
		t.Helper()
		rec := controlRequest(a, http.MethodPost, "/win/w1/check-server")
		var body struct {
			Answered bool  `json:"answered"`
			Denied   *bool `json:"localNetworkDenied"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Denied == nil || body.Answered {
			t.Fatalf("check = %d %q (%v); want unanswered, saying whether macOS refuses the app", rec.Code, rec.Body.String(), err)
		}
		return *body.Denied
	}

	if blockedShown() || check() {
		t.Fatal("a page whose app macOS lets on says it is blocked")
	}
	denied.Store(true)
	if !blockedShown() || !check() {
		t.Fatal("a page whose app macOS blocks does not say so")
	}
	denied.Store(false)
	if check() {
		t.Fatal("a check once macOS lets the app on still says it is blocked")
	}

	registerStandIn(a, "w2", windowSpec{project: "/p"}, lostServerStandIn())
	if rec := controlRequest(a, http.MethodPost, "/win/w2/open-network-settings"); rec.Code != http.StatusConflict {
		t.Errorf("a stand-in for this machine's server opened the Local Network setting: status %d, want 409", rec.Code)
	}
}

// answered reads a check-server answer.
func answered(t *testing.T, rec *httptest.ResponseRecorder) bool {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var body struct {
		Answered *bool `json:"answered"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Answered == nil {
		t.Fatalf("want {answered:bool}, got %q (%v)", rec.Body.String(), err)
	}
	return *body.Answered
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// The refusal is the transport's: a closed port on this machine is one any
// other process may take, and answer on, before the ask.
func TestReadWindowStateReportsARefusedServerUnreached(t *testing.T) {
	prevHTTP := windowStateHTTP
	t.Cleanup(func() { windowStateHTTP = prevHTTP })
	windowStateHTTP = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	})}

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, _, reached, failed := readWindowState(ctx, "http://127.0.0.1:1", roleMain, untilCtxDone); reached || !errors.Is(failed.lastErr, syscall.ECONNREFUSED) {
		t.Fatalf("a refused connection was reported reached=%v, last error %v", reached, failed.lastErr)
	}
}

func TestReadWindowStateReportsAnAnsweringServerReached(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"windowState":{"width":900,"height":700},"hasState":true}`))
	}))
	defer srv.Close()

	ws, has, reached, _ := readWindowState(context.Background(), srv.URL, roleMain, localServerTries)
	if !reached || !has || ws.Width != 900 {
		t.Fatalf("got %+v has=%v reached=%v", ws, has, reached)
	}
}

// A stand-in's page has no server behind it, so its buttons post straight to
// this app's control endpoint for the window showing it: Try again first, as
// the page's one primary button, saying it is trying once pressed, then Cancel,
// which leaves the server for this machine's own page. They post by fetch,
// never by a form, whose reply would replace the page: a Try again pressed as
// the window moved on to its server is answered 409 with no body, which would
// leave the window on a blank page in place of the server it was loading.
func TestUnreachableServerPagePostsToItsWindow(t *testing.T) {
	a := newTestAppState(t)
	a.ctlPort = 5000
	registerStandIn(a, "w7", windowSpec{url: "http://devbox:8080", connected: true}, unreachableStandIn("http://devbox:8080", true))
	_, doc := standInPageOf(t, a, "w7")
	base := "/" + controlSecretOf(a, "w7") + "/win/w7"
	retry := `<button type="button" class="btn btn-sm btn-primary" data-action="` + base + `/retry-server" data-busy="Trying…">Try again</button>`
	for _, want := range []string{
		retry,
		`<button type="button" class="btn btn-sm btn-neutral" data-action="` + base + `/open-local">Cancel</button>`,
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("page is missing %q:\n%s", want, doc)
		}
	}
	if strings.Contains(strings.ToLower(doc), "<form") {
		t.Errorf("the page posts by a form, whose reply would replace it:\n%s", doc)
	}
	if i, j := strings.Index(doc, retry), strings.Index(doc, "/open-local"); i < 0 || j < i {
		t.Error("Try again is not the page's first button")
	}
}
