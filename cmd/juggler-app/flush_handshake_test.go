//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄▄▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"sync"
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
// settled the window, never answer a flush. Arming one anyway costs a quit a
// whole closeFlushSilence — what a window left on a disconnected remote did.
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

// silenceWindows stands in for flushSilence, so a test decides when a page has
// been silent too long rather than a clock: each wait for a sign of life is
// handed to the test on started, and expires only when the test fires it.
type silenceWindows struct {
	started chan silenceWindow
}

// silenceWindow is one wait for a page's next sign of life.
type silenceWindow struct {
	expire  chan time.Time
	stopped chan struct{}
}

func fakeSilence(t *testing.T) *silenceWindows {
	t.Helper()
	s := &silenceWindows{started: make(chan silenceWindow, 16)}
	orig := flushSilence
	flushSilence = func() (<-chan time.Time, func()) {
		w := silenceWindow{expire: make(chan time.Time, 1), stopped: make(chan struct{})}
		s.started <- w
		var once sync.Once
		return w.expire, func() { once.Do(func() { close(w.stopped) }) }
	}
	t.Cleanup(func() { flushSilence = orig })
	return s
}

// next is the wait started next. A failure only reports a wait that never
// starts, so how long it allows decides nothing about a passing run.
func (s *silenceWindows) next(t *testing.T, what string) silenceWindow {
	t.Helper()
	select {
	case w := <-s.started:
		return w
	case <-time.After(30 * time.Second):
		t.Fatalf("no wait for the page's next sign of life started: %s", what)
		return silenceWindow{}
	}
}

// awaitInBackground runs awaitFlush on its own goroutine, delivering its report.
func awaitInBackground(a *appState, id string, fw *flushWait) <-chan flushReport {
	got := make(chan flushReport, 1)
	go func() { got <- a.awaitFlush(id, fw) }()
	return got
}

// report is what awaitFlush returned; a failure only reports one that never
// returns.
func report(t *testing.T, got <-chan flushReport, what string) flushReport {
	t.Helper()
	select {
	case r := <-got:
		return r
	case <-time.After(30 * time.Second):
		t.Fatalf("awaitFlush never returned: %s", what)
		return flushReport{}
	}
}

func TestAwaitFlushReturnsWhenPageReplies(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")
	fakeSilence(t)

	token, done := a.armFlushWait(e)
	got := awaitInBackground(a, e.id, done)
	a.releaseFlushWait(e, token, flushReport{unsaved: 1})
	if r := report(t, got, "the page replied"); r.unsaved != 1 {
		t.Fatalf("awaitFlush reported %d unsaved, want the page's 1", r.unsaved)
	}
}

// A page still putting its drafts on disk says so, and however long that takes
// the app waits for its answer: a flush that merely runs slow — a loaded
// machine, a worker mid-turn — must not be taken for a page with nothing
// unsaved, which closes the window and loses the drafts without a word.
func TestAwaitFlushWaitsForAPageStillWorking(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")
	silence := fakeSilence(t)

	token, done := a.armFlushWait(e)
	got := awaitInBackground(a, e.id, done)

	for i := range 3 {
		w := silence.next(t, "awaiting the page")
		a.noteFlushAlive(e, token)
		select {
		case <-w.stopped:
		case r := <-got:
			t.Fatalf("beat %d: awaitFlush returned %+v while the page was still working", i, r)
		case <-time.After(30 * time.Second):
			t.Fatalf("beat %d: the page's sign of life did not end the wait for one", i)
		}
	}
	silence.next(t, "after the last beat")
	a.releaseFlushWait(e, token, flushReport{unsaved: 2})
	if r := report(t, got, "the page answered after working"); r.unsaved != 2 {
		t.Fatalf("awaitFlush reported %d unsaved, want the page's 2", r.unsaved)
	}
}

// A sign of life quoting an earlier announcement is not this page working on
// the current one.
func TestAwaitFlushIgnoresAStaleSignOfLife(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")
	silence := fakeSilence(t)

	stale, first := a.armFlushWait(e)
	a.releaseFlushWait(e, stale, flushReport{})
	<-first.done
	_, done := a.armFlushWait(e)
	got := awaitInBackground(a, e.id, done)
	w := silence.next(t, "awaiting the page")
	a.noteFlushAlive(e, stale)
	w.expire <- time.Time{}
	if r := report(t, got, "the page fell silent"); r.unsaved != 0 {
		t.Fatalf("silence counted as %d unsaved", r.unsaved)
	}
}

// Two callers can await one handshake (armFlushWait joins them), and a sign of
// life is news to both: one left waiting on its first window gives up on a
// page that is working.
func TestASignOfLifeReachesEveryoneWaiting(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")
	silence := fakeSilence(t)

	token, done := a.armFlushWait(e)
	gate := awaitInBackground(a, e.id, done)
	quit := awaitInBackground(a, e.id, done)
	first, second := silence.next(t, "first waiter"), silence.next(t, "second waiter")
	a.noteFlushAlive(e, token)
	for _, w := range []silenceWindow{first, second} {
		select {
		case <-w.stopped:
		case <-time.After(30 * time.Second):
			t.Fatal("a sign of life reached only one of the callers waiting on the page")
		}
	}
	silence.next(t, "first waiter, again")
	silence.next(t, "second waiter, again")
	a.releaseFlushWait(e, token, flushReport{unsaved: 1})
	if report(t, gate, "gate").unsaved != 1 || report(t, quit, "quit").unsaved != 1 {
		t.Fatal("both callers must get the page's answer")
	}
}

// Every window is waited on at once, so N silent windows cost one silence
// rather than N: the second window's wait starts before the first's expires.
func TestSilentWindowsAreWaitedOnTogether(t *testing.T) {
	a := newTestAppState(t)
	silence := fakeSilence(t)
	can, announce := canAnnounceClose, announceCloseRequested
	canAnnounceClose = func(*winEntry) bool { return true }
	announceCloseRequested = func(*winEntry, string) {}
	t.Cleanup(func() { canAnnounceClose, announceCloseRequested = can, announce })
	registerTestWindow(a, "w1")
	registerTestWindow(a, "w2")

	got := make(chan flushReport, 1)
	go func() { got <- a.notifyAllWindowsCloseRequested() }()
	first, second := silence.next(t, "first window"), silence.next(t, "second window, with the first still waited on")
	first.expire <- time.Time{}
	second.expire <- time.Time{}
	if r := report(t, got, "both windows silent"); r.unsaved != 0 || len(r.edits) != 0 {
		t.Fatalf("silence counted as %+v", r)
	}
}

// Nothing to notify (a window with no webview) must not cost a timeout.
func TestAwaitFlushReturnsImmediatelyWithoutAHandshake(t *testing.T) {
	a := newTestAppState(t)

	returned := make(chan struct{})
	go func() {
		a.awaitFlush("w1", nil)
		close(returned)
	}()

	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("awaitFlush must return immediately when there is no handshake pending")
	}
}
