//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"slices"
	"testing"

	"juggler/cmd/juggler/core"
)

// syncWindowHolds brings the holds in line with the windows and returns once
// it has.
func (a *appState) syncWindowHolds() {
	done := make(chan struct{})
	a.holdSync <- done
	<-done
}

// TestEachWindowHoldsTheSessionItShows: every window showing a session on the
// server the app is attached to holds that session's project there, so the
// server does not retire it while the window's page goes without a socket — a
// window behind others, or on a sleeping machine. Nothing else is held: not a
// server's own page, a server by URL, a stand-in, or a page another server
// process served. A window that moves to another project moves its hold; one
// that closes lets go of its own and no other's; and a dropped attachment,
// whose holds go with it, has them taken again on the next.
func TestEachWindowHoldsTheSessionItShows(t *testing.T) {
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	c, err := a.serverClient(true)
	if err != nil {
		t.Fatal(err)
	}
	on, base := procOf(c), "http://"+srv.addr()
	other := serverProc{addr: on.addr, pid: on.pid + 1}
	view := func(project string, server serverProc) windowView {
		return windowView{spec: windowSpec{project: project}, serverURL: base + "/p/stub-" + project, server: server}
	}
	held := func(want ...string) {
		t.Helper()
		a.syncWindowHolds()
		if got := srv.heldKeys(); !slices.Equal(got, want) {
			t.Fatalf("holds on %v, want %v", got, want)
		}
	}

	w1 := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: view("p", on)})
	registerWindow(a, &winEntry{id: "w2", role: roleMain, view: view("p", on)})
	registerWindow(a, &winEntry{id: "w3", role: roleMain, view: windowView{serverURL: base, server: on}})
	registerWindow(a, &winEntry{id: "w4", role: roleMain, view: windowView{spec: windowSpec{url: "http://devbox:8080", connected: true}, serverURL: "http://devbox:8080/p/stub-r"}})
	registerWindow(a, &winEntry{id: "w5", role: roleMain, view: windowView{spec: windowSpec{project: "s"}, standIn: &standIn{kind: standInFailed}, server: on}})
	registerWindow(a, &winEntry{id: "w6", role: roleMain, view: view("t", other)})
	held("stub-p", "stub-p")

	if a.showView(w1, showing(a.viewOf(w1)), view("q", on), windowOpts{}) == "" {
		t.Fatal("showView did not move w1")
	}
	held("stub-p", "stub-q")

	// As handleWindowClosed takes it out, which needs a native window to close.
	a.reg(func(st *regState) { delete(st.windows, w1.id) })
	held("stub-p")

	reattached := make(chan struct{}, 1)
	a.withConn(func(*connState) { a.onAttached = func() { reattached <- struct{}{} } })
	srv.dropAttachments()
	<-reattached
	held("stub-p")
}
