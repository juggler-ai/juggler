//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"juggler/internal/userpaths/userpathstest"
)

// A window on a server by URL — another machine's, connected to from Session ▸
// Connect to Server — shows that server's sessions page, and opening a session
// there shows it in the same window, as a viewer. The window stays the
// server's, and the page it loads stays marked as being on a server this app
// did not start. It also remembers the project of the session it shows, so a
// next launch can open that project's session there again.

// TestAttachInAWindowOnAServerByURLShowsTheSessionThere: a window on a server
// by URL shows the session its page chose there. The page opened the session
// through its own server's control API; the app only moves the window to the
// session's link on that same server. A link that is not one — another path,
// another host — is refused, so the page cannot send the window anywhere
// else. A server's page that names no link, as one older than project links
// does, has its session shown at /s/<id>/, the address that server serves it
// at, and an id that is not one is refused just the same. The project the
// page names is what the workspace records, beside the server, since it
// outlives the session.
func TestAttachInAWindowOnAServerByURLShowsTheSessionThere(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	path := workspacePath(t)
	a.workspace = newWorkspaceStoreAt(path)
	const server = "http://devbox:3939"
	remote := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{url: server, connected: true}, serverURL: server}})

	post := func(query string) int {
		rec := httptest.NewRecorder()
		a.controlAttach(rec, httptest.NewRequest(http.MethodPost, "/win/w1/attach?project=%2Fhome%2Fme%2Fproj&"+query, nil), remote)
		return rec.Code
	}
	shown := func() string {
		var url string
		a.reg(func(*regState) { url = remote.view.serverURL })
		return url
	}
	for _, bad := range []string{
		"session=abc123&link=%2Fp%2F..%2F..%2Fevil%2F",
		"session=abc123&link=%2Fp%2Fa%2Fb%2F",
		"session=abc123&link=http%3A%2F%2Fevil%2Fp%2Fproj-0123abcd%2F",
		"session=abc123&link=%2F%2Fevil%2Fp%2Fproj-0123abcd%2F",
		"session=abc123&link=%2Fs%2Fabc123%2F",
		"session=abc123&link=%2Fp%2FProj-0123abcd%2F",
		"session=abc123&link=%2Fp%2F%2F",
		"session=&link=",
		"session=..%2F..%2Fevil",
		"session=a%2Fb",
	} {
		if code := post(bad); code != http.StatusBadRequest {
			t.Errorf("attach with %s: %d, want 400", bad, code)
		}
	}
	if url := shown(); url != server {
		t.Fatalf("a refused attach moved the window to %s", url)
	}

	if code := post("session=abc123&link=%2Fp%2Fproj-0123abcd%2F"); code != http.StatusNoContent {
		t.Fatalf("attach: %d, want 204", code)
	}
	var spec windowSpec
	a.reg(func(*regState) { spec = remote.view.spec })
	want := windowSpec{url: server, connected: true, remoteProject: "/home/me/proj"}
	if url := shown(); spec != want || url != server+"/p/proj-0123abcd" {
		t.Fatalf("after attach the window is %+v on %s; want %+v, on %s/p/proj-0123abcd", spec, url, want, server)
	}
	a.persistWorkspaceSync()
	if got := readWorkspaceFile(path).Windows; len(got) != 1 || got[0] != (workspaceEntry{Server: server, Project: "/home/me/proj"}) {
		t.Fatalf("the workspace records %+v, want the server and the session's project", got)
	}
	if got := newWorkspaceStoreAt(path).load(); len(got) != 1 || got[0] != want {
		t.Fatalf("a next launch reads back %+v, want %+v", got, want)
	}

	a.showServerPage(remote, a.viewOf(remote))
	if code := post("session=abc123"); code != http.StatusNoContent || shown() != server+"/s/abc123" {
		t.Fatalf("attach from a page naming no link: %d, on %s; want 204, on %s/s/abc123", code, shown(), server)
	}
}

// TestABoardFromASessionOnAServerByURLOpensOnThatSession: a board popped out
// of a window showing one of a server by URL's sessions is a view of a
// conversation in that session, so its window loads that session's page — the
// one its opener shows — and never the server's address, whose page is the
// sessions page and has no board to show.
func TestABoardFromASessionOnAServerByURLOpensOnThatSession(t *testing.T) {
	userpathstest.Isolate(t)
	type opened struct {
		spec windowSpec
		opts windowOpts
	}
	var got []opened
	saved := openNewWindow
	openNewWindow = func(_ *appState, spec windowSpec, opts windowOpts) { got = append(got, opened{spec, opts}) }
	t.Cleanup(func() { openNewWindow = saved })

	a := newTestAppState(t)
	server := serverByURL(t, false, nil)
	session := server + "/p/proj-0123abcd"
	spec := windowSpec{url: server, connected: true, remoteProject: "/home/me/proj"}
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: spec, serverURL: session}})

	if rec := controlRequest(a, http.MethodPost, "/win/w1/new?view=pinboard&board=b1&owner=v1&conversation=conv_abc123"); rec.Code != http.StatusNoContent {
		t.Fatalf("board: status %d, want %d", rec.Code, http.StatusNoContent)
	}
	if len(got) != 1 || got[0].spec != spec {
		t.Fatalf("opened %+v; want one board filed under %+v", got, spec)
	}
	p := a.planWindow(got[0].spec, got[0].opts)
	if p.view.standIn != nil || p.view.framed != "" || p.view.serverURL != session {
		t.Fatalf("the board is planned as %+v; want the session's own page, %s", p.view, session)
	}
	if page := windowPageURL(p.view.serverURL, testCtl, p.opts); !strings.HasPrefix(page, session+"/?") || !strings.Contains(page, "view=pinboard") {
		t.Fatalf("the board loads %s; want the pinboard view of %s", page, session)
	}
}

// TestABoardClosedOnAPairedServerIsForgottenThere: a board popped out of a
// session on a server that pairs devices, closed on its own, is deleted from
// that session with the credential this app keeps for the server — whose auth
// gate refuses a remote caller with none, which would leave the board there
// for the window it came from to reopen at every launch. The machine id the
// credential is kept under goes from the framed window to the session it
// attaches, and from that to the board. A server that cannot prove it is that
// machine is sent nothing.
func TestABoardClosedOnAPairedServerIsForgottenThere(t *testing.T) {
	userpathstest.Isolate(t)
	var opened []windowOpts
	saved := openNewWindow
	openNewWindow = func(_ *appState, _ windowSpec, opts windowOpts) { opened = append(opened, opts) }
	t.Cleanup(func() { openNewWindow = saved })

	a := newTestAppState(t)
	local, on := localServer(t, a)
	server := newPairingServer(t)
	if err := newPairedServers().save(pairingMachine, pairedServer{Credential: goodCredential, LastURL: server.url}); err != nil {
		t.Fatal(err)
	}
	server.accepts.Store(true)
	server.boards.Store("b1", true)
	e := registerFramed(a, "w1", server.url, local, on)
	a.reg(func(*regState) { e.view.framedPairs, e.view.framedMachine = true, pairingMachine })
	if rec := controlAsFrame(a, "w1", "attach?session=s1&project=%2Fhome%2Fme%2Fproj&link=%2Fp%2Fproj-0123abcd%2F"); rec.Code != http.StatusNoContent {
		t.Fatalf("attach = %d %s", rec.Code, rec.Body)
	}
	if rec := controlRequest(a, http.MethodPost, "/win/w1/new?view=pinboard&board=b1&owner=v1&conversation=conv_abc123"); rec.Code != http.StatusNoContent || len(opened) != 1 {
		t.Fatalf("board: status %d, %d opened; want 204, one", rec.Code, len(opened))
	}
	p := a.planWindow(a.viewOf(e).spec, opened[0])
	board := registerWindow(a, &winEntry{id: "w2", role: p.opts.role(), board: "b1", openedBy: "w1", view: p.view})

	a.forgetFinishedBoard(board)
	select {
	case auth := <-server.forgot:
		if auth != "Bearer "+goodCredential {
			t.Errorf("the board was deleted with %q; want the credential kept for the server", auth)
		}
	default:
		t.Fatal("closing the board asked its server to delete nothing")
	}
	if _, still := server.boards.Load("b1"); still {
		t.Error("the board is still in its session after its window was closed")
	}

	impostor := newPairingServer(t)
	impostor.identity = newTestIdentity()
	impostor.accepts.Store(true)
	fake := registerWindow(a, &winEntry{id: "w3", role: rolePinboardFor("b2"), board: "b2", openedBy: "w1",
		view: windowView{spec: windowSpec{url: impostor.url, connected: true}, serverURL: impostor.url + "/p/proj-0123abcd", machine: pairingMachine}})
	a.forgetFinishedBoard(fake)
	select {
	case auth := <-impostor.forgot:
		t.Errorf("a server that did not prove its machine id was asked to delete a board, with %q", auth)
	default:
	}
}

// TestAWindowOnAServerByURLReopensItsProjectOnce: a restored window loads its
// server's page, which asks the app what it was showing and opens that
// project's session there, through its own server's control API. The app hands
// it over once and forgets it: if the session opens, the attach records it
// again; if it does not, the window is on the server's page, and is saved as
// that. Only a main window on a server by URL is asked about.
func TestAWindowOnAServerByURLReopensItsProjectOnce(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	a.workspace = newWorkspaceStoreAt(workspacePath(t))
	const server = "http://devbox:3939"
	remote := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{url: server, connected: true, remoteProject: "/home/me/proj"}, serverURL: server}})
	local := registerWindow(a, &winEntry{id: "w2", role: roleMain, view: windowView{spec: windowSpec{project: "/p"}, serverURL: "http://127.0.0.1:3939/p/p-0123abcd"}})

	post := func(e *winEntry) (int, string) {
		rec := httptest.NewRecorder()
		a.controlReopen(rec, httptest.NewRequest(http.MethodPost, "/win/"+e.id+"/reopen", nil), e)
		var body struct {
			Project string `json:"project"`
		}
		_ = json.NewDecoder(rec.Body).Decode(&body)
		return rec.Code, body.Project
	}
	if code, _ := post(local); code != http.StatusConflict {
		t.Errorf("reopen from a window on this machine's server: %d, want 409", code)
	}
	if code, project := post(remote); code != http.StatusOK || project != "/home/me/proj" {
		t.Fatalf("reopen: %d %q, want 200 /home/me/proj", code, project)
	}
	var spec windowSpec
	a.reg(func(*regState) { spec = remote.view.spec })
	if spec != (windowSpec{url: server, connected: true}) {
		t.Fatalf("after reopen the window is filed as %+v, want the server's page", spec)
	}
	if code, project := post(remote); code != http.StatusOK || project != "" {
		t.Fatalf("a second reopen: %d %q, want 200 and nothing", code, project)
	}
	a.workspace.flush(nil)
}

// TestAWindowOnAServerByURLStaysMarkedExternal: what a window navigates to on a
// server by URL is loaded with external=1, as its first page was, so a session
// there knows it is on another machine's server.
func TestAWindowOnAServerByURLStaysMarkedExternal(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	a.workspace = newWorkspaceStoreAt(workspacePath(t))
	remote := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{url: "http://devbox:3939", connected: true}}})
	local := registerWindow(a, &winEntry{id: "w2", role: roleMain})
	if page := a.showView(remote, showing(a.viewOf(remote)), windowView{spec: a.viewOf(remote).spec, serverURL: "http://devbox:3939/p/proj-0123abcd"}, windowOpts{}); !strings.Contains(page, "&external=1") {
		t.Errorf("a window on a server by URL navigated to %s, without external=1", page)
	}
	if page := a.showView(local, showing(a.viewOf(local)), windowView{spec: windowSpec{project: "/p"}, serverURL: "http://127.0.0.1:3939/p/p-0123abcd"}, windowOpts{}); strings.Contains(page, "external=1") {
		t.Errorf("a window on this machine's server navigated to %s, marked external", page)
	}
	a.workspace.flush(nil)
}

// TestServerPageReturnsAWindowOnAServerByURLToItsPage: Session ▸ Open… in a
// window on a server by URL shows that server's sessions page in the same
// window, since another project there is another of its sessions. (A local
// project window's: window_switching_test.go.)
func TestServerPageReturnsAWindowOnAServerByURLToItsPage(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	a.workspace = newWorkspaceStoreAt(workspacePath(t))
	const server = "http://devbox:3939"
	remote := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: windowSpec{url: server, connected: true, remoteProject: "/home/me/proj"}, serverURL: server + "/p/proj-0123abcd"}})

	post := func(e *winEntry) int {
		rec := httptest.NewRecorder()
		a.controlServerPage(rec, httptest.NewRequest(http.MethodPost, "/win/"+e.id+"/server-page", nil), e)
		return rec.Code
	}
	if code := post(remote); code != http.StatusNoContent {
		t.Fatalf("server-page: %d, want 204", code)
	}
	var url string
	var spec windowSpec
	a.reg(func(*regState) { url, spec = remote.view.serverURL, remote.view.spec })
	if url != server {
		t.Fatalf("after server-page the window is on %s, want %s", url, server)
	}
	if spec != (windowSpec{url: server, connected: true}) {
		t.Fatalf("after server-page the window is filed as %+v, still showing a session", spec)
	}
	a.workspace.flush(nil)
}

// TestOnlyAnEmptyLocalWindowTakesDroppedFolders: native folder drop is on only
// for a window showing this machine's server's page. A window on a server by
// URL is on another machine, where a dropped folder's path means nothing — and
// while it shows a session, its composer takes drops itself.
func TestOnlyAnEmptyLocalWindowTakesDroppedFolders(t *testing.T) {
	for _, c := range []struct {
		spec windowSpec
		want bool
	}{
		{windowSpec{}, true},
		{windowSpec{project: "/p"}, false},
		{windowSpec{url: "http://devbox:3939", connected: true}, false},
	} {
		if got := takesFolderDrops(windowView{spec: c.spec}); got != c.want {
			t.Errorf("takesFolderDrops(%+v) = %v, want %v", c.spec, got, c.want)
		}
	}
}
