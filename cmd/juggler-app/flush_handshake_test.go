//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄▄▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"testing"
	"time"

	"juggler/cmd/juggler/machineserver"
)

// newTestAppState builds just enough appState to exercise the registry and the
// server connection: the ops channels and the goroutines that own them. It deliberately skips
// newAppState, which resolves GPU policy and loads the persisted workspace —
// filesystem work the handshake has nothing to do with.
func newTestAppState(t *testing.T) *appState {
	t.Helper()
	a := &appState{regOps: make(chan func(*regState), 32)}
	st := &regState{windows: map[string]*winEntry{}}
	go func() {
		for op := range a.regOps {
			op(st)
		}
	}()
	t.Cleanup(func() { close(a.regOps) })
	// With no server to find, until a test starts one (newStubMachineServer).
	a.connectOpts = machineserver.ConnectOptions{ConfigDir: t.TempDir()}
	a.startConn()
	// Every window that moves records the workspace set, so there is one to
	// record it in, written out before its directory goes.
	a.workspace = newWorkspaceStoreAt(workspacePath(t))
	t.Cleanup(func() { a.workspace.flush(nil) })
	// Run first of these cleanups: a flight can outlive the test — an
	// attachment that ended settles on hold's goroutine, and a relaunch's
	// follow reaches the registry and the workspace — so the app lets its
	// server go, which starts no flight after it, and waits out the one
	// running before either goes. A retarget, which a relaunch's follow starts
	// and which reaches the registry after it, is waited out once that flight
	// has landed. The window holds' goroutine reaches the
	// registry too: once the server is let go, no pass of it does, so one
	// more pass waits out any that was under way before regOps closes.
	t.Cleanup(func() {
		a.detachServer()
		a.awaitFlight()
		a.retargets.Wait()
		a.syncWindowHolds()
	})
	return a
}

// awaitFlight waits out the connection's flight running now, if any.
func (a *appState) awaitFlight() {
	var flight chan struct{}
	a.withConn(func(st *connState) { flight = st.flight })
	if flight != nil {
		<-flight
	}
}

// registerTestWindow adds a bare entry the handshake can be armed against.
func registerTestWindow(a *appState, id string) *winEntry {
	e := withSecret(&winEntry{id: id})
	a.reg(func(st *regState) { st.windows[id] = e })
	return e
}

// closed reports whether fw has been answered, without blocking.
func closed(fw *flushWait) bool {
	select {
	case <-fw.done:
		return true
	default:
		return false
	}
}

func TestFlushHandshakeReleasesOnMatchingToken(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")

	token, done := a.armFlushWait(e)
	if token == "" {
		t.Fatal("armFlushWait returned an empty token")
	}
	if closed(done) {
		t.Fatal("handshake was already complete before the page replied")
	}

	a.releaseFlushWait(e, token, flushReport{})
	if !closed(done) {
		t.Fatal("a reply quoting the announced token must release the waiter")
	}
}

func TestFlushHandshakeIgnoresWrongToken(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")

	_, done := a.armFlushWait(e)

	a.releaseFlushWait(e, "not-the-token", flushReport{})
	if closed(done) {
		t.Fatal("a reply with the wrong token must not release the waiter")
	}
	a.releaseFlushWait(e, "", flushReport{})
	if closed(done) {
		t.Fatal("an empty token must not release the waiter")
	}
}

// The gate closing one window and a quit sweeping every window can both want the
// same page flushed at once. They want the identical guarantee, and the page can
// only answer what it was last told, so the second joins the reply already on its
// way instead of raising the sequence number under it — which would get that
// reply refused as stale and leave the first waiter to burn its whole deadline.
func TestFlushHandshakeJoinsAnAnnouncementAwaitingAReply(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")

	first, waiting := a.armFlushWait(e)
	joined, alsoWaiting := a.armFlushWait(e)
	if joined != first {
		t.Fatalf("joining must quote the announced token, got %q for an announcement of %q", joined, first)
	}

	a.releaseFlushWait(e, first, flushReport{})
	if !closed(waiting) || !closed(alsoWaiting) {
		t.Fatal("the page's one reply must release everyone waiting on that announcement")
	}
}

// Sharing lasts only as long as the reply is outstanding. Once a handshake has
// been answered the next announcement is a new question — a repeat of the old
// reply must not answer it, or a flush that never ran reports drafts safe.
func TestFlushHandshakeIgnoresStaleTokenAfterANewAnnouncement(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")

	stale, first := a.armFlushWait(e)
	a.releaseFlushWait(e, stale, flushReport{})
	if !closed(first) {
		t.Fatal("the announced token must release its own waiter")
	}

	fresh, second := a.armFlushWait(e)
	if fresh == stale {
		t.Fatal("an announcement made after a reply must mint a new token")
	}

	a.releaseFlushWait(e, stale, flushReport{})
	if closed(second) {
		t.Fatal("a repeat of the previous reply must not release the current waiter")
	}

	a.releaseFlushWait(e, fresh, flushReport{})
	if !closed(second) {
		t.Fatal("the current token must still release the current waiter")
	}
}

// A stand-in's static page, and a foreign page whose fallback bar already
// settled the window, never answer a flush. Arming one anyway costs a quit the
// whole closeFlushTimeout — what a window left on a disconnected remote did.
func TestFlushHandshakeSkipsAWindowThatCannotAnswer(t *testing.T) {
	a := newTestAppState(t)
	standing := registerTestWindow(a, "w1")
	settled := registerTestWindow(a, "w2")
	a.reg(func(st *regState) {
		st.windows["w1"].view.standIn = remoteDisconnectedStandIn("http://remote.example:1234")
		st.windows["w2"].settled = true
	})

	for _, e := range []*winEntry{standing, settled} {
		if token, done := a.armFlushWait(e); token != "" || done != nil {
			t.Fatalf("window %s cannot answer a flush, so there must be nothing to wait on", e.id)
		}
	}
}

func TestAwaitFlushReturnsWhenPageReplies(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")

	token, done := a.armFlushWait(e)
	go func() {
		time.Sleep(10 * time.Millisecond)
		a.releaseFlushWait(e, token, flushReport{})
	}()

	returned := make(chan struct{})
	go func() {
		a.awaitFlush(e.id, done, time.Now().Add(closeFlushTimeout))
		close(returned)
	}()

	select {
	case <-returned:
	case <-time.After(closeFlushTimeout):
		t.Fatal("awaitFlush did not return once the page replied")
	}
}

// A deadline that has already passed — the second and later windows in a set
// where the first used up the whole budget — must not wait again.
func TestAwaitFlushReturnsImmediatelyOnAnExpiredDeadline(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")

	_, done := a.armFlushWait(e)

	returned := make(chan struct{})
	go func() {
		a.awaitFlush(e.id, done, time.Now().Add(-time.Second))
		close(returned)
	}()

	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("awaitFlush must not wait once the shared deadline has passed")
	}
}

// Nothing to notify (a window with no webview) must not cost a timeout.
func TestAwaitFlushReturnsImmediatelyWithoutAHandshake(t *testing.T) {
	a := newTestAppState(t)

	returned := make(chan struct{})
	go func() {
		a.awaitFlush("w1", nil, time.Now().Add(closeFlushTimeout))
		close(returned)
	}()

	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("awaitFlush must return immediately when there is no handshake pending")
	}
}
