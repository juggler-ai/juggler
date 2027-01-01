//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/machineserver"
	"juggler/cmd/juggler/msg"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// A close or quit announces itself to each window's page, which puts its
// drafts on disk and answers on /drafts-flushed, naming in unsaved the
// conversations it could not confirm saved — a full disk, a wedged worker.
// Going ahead then loses the user's latest typing without a word, so the app
// asks first; keeping working undoes nothing because nothing was committed yet.

// answeringPages stands a page in for every window: each announcement is
// answered at once through the control route, as the page would, with reply
// after the token ("&unsaved=2", or "" for a page that names nothing unsaved).
func answeringPages(t *testing.T, a *appState, reply string) {
	t.Helper()
	can, announce := canAnnounceClose, announceCloseRequested
	canAnnounceClose = func(*winEntry) bool { return true }
	announceCloseRequested = func(e *winEntry, token string) {
		go controlRequest(a, http.MethodPost, "/win/"+e.id+"/drafts-flushed?token="+token+reply)
	}
	t.Cleanup(func() { canAnnounceClose, announceCloseRequested = can, announce })
}

// unsavedAsks answers the unsaved-drafts question with goAhead, counting how
// often it is asked and remembering the count it was asked about.
type unsavedAsks struct {
	n, unsaved     int
	title, confirm msg.Message
}

func answerUnsaved(t *testing.T, goAhead bool) *unsavedAsks {
	t.Helper()
	asks := &unsavedAsks{}
	orig := confirmUnsavedDiscard
	confirmUnsavedDiscard = func(_ *appState, _ application.Window, title, confirm msg.Message, unsaved int) bool {
		asks.n++
		asks.unsaved, asks.title, asks.confirm = unsaved, title, confirm
		return goAhead
	}
	t.Cleanup(func() { confirmUnsavedDiscard = orig })
	return asks
}

// countQuits stands in for the app's quit, counting the quits issued.
func countQuits(t *testing.T) *int {
	t.Helper()
	issued := 0
	orig := issueQuit
	issueQuit = func(*appState) { issued++ }
	t.Cleanup(func() { issueQuit = orig })
	return &issued
}

// newIdleServerApp is an app attached to a server running nothing, so a quit
// has no busy work to ask about and only the drafts decide it.
func newIdleServerApp(t *testing.T) *appState {
	t.Helper()
	a := newTestAppState(t)
	srv := newStubMachineServer(t, a, core.Version)
	srv.list.Store(&[]machineserver.Session{})
	if _, err := a.serverClient(true); err != nil {
		t.Fatal(err)
	}
	return a
}

func quittingNow(a *appState) bool {
	var q bool
	a.reg(func(st *regState) { q = st.quitting })
	return q
}

func settledNow(a *appState, id string) bool {
	var s bool
	a.reg(func(st *regState) { s = st.windows[id] != nil && st.windows[id].settled })
	return s
}

func TestAWindowCloseWithUnsavedDraftsAsks(t *testing.T) {
	for _, tc := range []struct {
		name    string
		goAhead bool
	}{
		{"keep working", false},
		{"close anyway", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newTestAppState(t)
			registerTestWindow(a, "other") // so this close does not end the app
			e := registerTestWindow(a, "w1")
			answeringPages(t, a, "&unsaved=2")
			asks := answerUnsaved(t, tc.goAhead)

			if !a.claimSettle(e) {
				t.Fatal("the gate could not be claimed")
			}
			closes := a.settleClose(e)
			if asks.n != 1 || asks.unsaved != 2 {
				t.Fatalf("asked %d times about %d conversations, want once about 2", asks.n, asks.unsaved)
			}
			if asks.title.Key != closeWindowTitle.Key || asks.confirm.Key != closeWindowConfirm.Key {
				t.Errorf("asked under %q with %q, want the window close's own words", asks.title.English(), asks.confirm.English())
			}
			if closes != tc.goAhead {
				t.Fatalf("close goes ahead = %v, want %v", closes, tc.goAhead)
			}
			if tc.goAhead {
				return
			}
			if settledNow(a, "w1") {
				t.Fatal("a window kept open was marked settled, so its next close would skip the flush")
			}
			if !a.claimSettle(e) {
				t.Fatal("after keeping the window, a later close could not run the gate again")
			}
		})
	}
}

// A page whose reply names nothing unsaved — one with no drafts, or one that
// predates the field — has everything on disk, and its window closes unasked.
func TestAWindowCloseWithEverythingSavedClosesUnasked(t *testing.T) {
	a := newTestAppState(t)
	registerTestWindow(a, "other")
	e := registerTestWindow(a, "w1")
	answeringPages(t, a, "")
	asks := answerUnsaved(t, false)

	a.claimSettle(e)
	if !a.settleClose(e) {
		t.Fatal("a window whose page saved everything did not close")
	}
	if asks.n != 0 {
		t.Fatalf("asked %d times with nothing unsaved", asks.n)
	}
}

// The quit is not committed until the pages have answered: keeping working
// after the question leaves an app with nothing authorised and nothing issued,
// which a later quit asks about afresh.
func TestAQuitWithUnsavedDraftsAsksBeforeItIsCommitted(t *testing.T) {
	a := newIdleServerApp(t)
	registerTestWindow(a, "w1")
	registerTestWindow(a, "w2")
	answeringPages(t, a, "&unsaved=1")
	asks := answerUnsaved(t, false)
	issued := countQuits(t)

	if a.confirmThenQuit() {
		t.Fatal("the user kept working, and the quit went ahead")
	}
	if asks.n != 1 || asks.unsaved != 2 {
		t.Fatalf("asked %d times about %d conversations, want once about both windows' 2", asks.n, asks.unsaved)
	}
	if asks.title.Key != quitAction.title.Key {
		t.Errorf("asked under %q, want the quit's own title", asks.title.English())
	}
	if quittingNow(a) || *issued != 0 {
		t.Fatalf("kept working, yet quitting = %v and %d quits issued", quittingNow(a), *issued)
	}
	for _, id := range []string{"w1", "w2"} {
		if settledNow(a, id) {
			t.Fatalf("window %s was settled by a quit that did not happen", id)
		}
	}

	// The held-open request a logout makes is refused, not left hanging.
	decided := make(chan bool, 1)
	a.shouldQuitLater(func(quit bool) { decided <- quit })
	select {
	case quit := <-decided:
		if quit {
			t.Fatal("the user kept working, and the held-open quit was granted")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the held-open quit was never decided")
	}
	if asks.n != 2 {
		t.Fatalf("a later quit asked %d times in all, want it asked afresh", asks.n)
	}
}

func TestAQuitWithUnsavedDraftsGoesAheadWhenTheUserSaysSo(t *testing.T) {
	a := newIdleServerApp(t)
	registerTestWindow(a, "w1")
	answeringPages(t, a, "&unsaved=1")
	answerUnsaved(t, true)
	issued := countQuits(t)

	if !a.confirmThenQuit() || !quittingNow(a) || *issued != 1 {
		t.Fatalf("quit anyway: quitting = %v, %d quits issued, want authorised and issued once", quittingNow(a), *issued)
	}
}

func TestAQuitWithEverythingSavedQuitsUnasked(t *testing.T) {
	a := newIdleServerApp(t)
	registerTestWindow(a, "w1")
	answeringPages(t, a, "")
	asks := answerUnsaved(t, false)
	issued := countQuits(t)

	if !a.confirmThenQuit() || !quittingNow(a) || *issued != 1 {
		t.Fatalf("quitting = %v, %d quits issued, want authorised and issued once", quittingNow(a), *issued)
	}
	if asks.n != 0 {
		t.Fatalf("asked %d times with nothing unsaved", asks.n)
	}
}

// A quit the system authorised (a Windows session ending) is not asked about:
// nothing the user answers stops it.
func TestAnAgreedQuitIsNotAskedAboutDrafts(t *testing.T) {
	a := newIdleServerApp(t)
	registerTestWindow(a, "w1")
	answeringPages(t, a, "&unsaved=1")
	asks := answerUnsaved(t, false)
	issued := countQuits(t)
	a.reg(func(st *regState) { st.quitting = true })

	a.confirmThenQuit()
	if asks.n != 0 || *issued != 1 {
		t.Fatalf("asked %d times, %d quits issued, want no question and the quit issued", asks.n, *issued)
	}
}

// A restart into an update asks as a quit does, before it authorises anything
// or starts the swap.
func TestARestartWithUnsavedDraftsAsksBeforeStarting(t *testing.T) {
	a := newIdleServerApp(t)
	e := registerTestWindow(a, "w1")
	answeringPages(t, a, "&unsaved=1")
	asks := answerUnsaved(t, false)

	started := false
	rec := httptest.NewRecorder()
	a.quitInto(rec, e, "updater: restart", restartAction, func() error { started = true; return errors.New("not reached") })
	if asks.n != 1 || asks.title.Key != restartAction.title.Key {
		t.Fatalf("asked %d times under %q, want once under the restart's title", asks.n, asks.title.English())
	}
	if rec.Code != http.StatusConflict || started || quittingNow(a) {
		t.Fatalf("kept working: status %d, started = %v, quitting = %v; want 409, nothing started or authorised", rec.Code, started, quittingNow(a))
	}
}

// A page also names the files it holds unsaved edits to (a File pin being
// edited). Its recovery copy is written before it answers, but an edit the user
// never saved is still not in the file, so a close or quit says so first, naming
// the file when there is one.

// editAsks records the unsaved-edits question as confirmUnsavedEdits is asked it.
type editAsks struct {
	n              int
	edits          []string
	title, confirm msg.Message
}

func answerEdits(t *testing.T, goAhead bool) *editAsks {
	t.Helper()
	asks := &editAsks{}
	orig := confirmUnsavedEdits
	confirmUnsavedEdits = func(_ *appState, _ application.Window, title, confirm msg.Message, edits []string) bool {
		asks.n++
		asks.edits, asks.title, asks.confirm = edits, title, confirm
		return goAhead
	}
	t.Cleanup(func() { confirmUnsavedEdits = orig })
	return asks
}

func TestAWindowCloseWithUnsavedEditsAsks(t *testing.T) {
	for _, tc := range []struct {
		name    string
		goAhead bool
	}{
		{"keep working", false},
		{"close anyway", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newTestAppState(t)
			registerTestWindow(a, "other")
			e := registerTestWindow(a, "w1")
			answeringPages(t, a, "&edit=idempotency.js")
			drafts := answerUnsaved(t, true)
			asks := answerEdits(t, tc.goAhead)

			a.claimSettle(e)
			closes := a.settleClose(e)
			if asks.n != 1 || len(asks.edits) != 1 || asks.edits[0] != "idempotency.js" {
				t.Fatalf("asked %d times about %q, want once about idempotency.js", asks.n, asks.edits)
			}
			if asks.title.Key != closeWindowTitle.Key || asks.confirm.Key != closeWindowConfirm.Key {
				t.Errorf("asked under %q with %q, want the window close's own words", asks.title.English(), asks.confirm.English())
			}
			if drafts.n != 0 {
				t.Errorf("asked about drafts %d times with none unsaved", drafts.n)
			}
			if closes != tc.goAhead {
				t.Fatalf("close goes ahead = %v, want %v", closes, tc.goAhead)
			}
			if !tc.goAhead && settledNow(a, "w1") {
				t.Fatal("a window kept open for its edits was marked settled")
			}
		})
	}
}

// Every window's edits are named in the one question a quit asks, and keeping
// working commits nothing — as with drafts.
func TestAQuitWithUnsavedEditsAsksBeforeItIsCommitted(t *testing.T) {
	a := newIdleServerApp(t)
	registerTestWindow(a, "w1")
	registerTestWindow(a, "w2")
	answeringPages(t, a, "&edit=a.js")
	asks := answerEdits(t, false)
	issued := countQuits(t)

	if a.confirmThenQuit() {
		t.Fatal("the user kept working, and the quit went ahead")
	}
	if asks.n != 1 || len(asks.edits) != 2 {
		t.Fatalf("asked %d times about %q, want once about both windows' files", asks.n, asks.edits)
	}
	if asks.title.Key != quitAction.title.Key {
		t.Errorf("asked under %q, want the quit's own title", asks.title.English())
	}
	if quittingNow(a) || *issued != 0 {
		t.Fatalf("kept working, yet quitting = %v and %d quits issued", quittingNow(a), *issued)
	}

	answerEdits(t, true)
	if !a.confirmThenQuit() || !quittingNow(a) || *issued != 1 {
		t.Fatalf("quit anyway: quitting = %v, %d quits issued, want authorised and issued once", quittingNow(a), *issued)
	}
}

// A restart into an update asks about edits too, before anything starts.
func TestARestartWithUnsavedEditsAsksBeforeStarting(t *testing.T) {
	a := newIdleServerApp(t)
	e := registerTestWindow(a, "w1")
	answeringPages(t, a, "&edit=a.js")
	asks := answerEdits(t, false)

	started := false
	rec := httptest.NewRecorder()
	a.quitInto(rec, e, "updater: restart", restartAction, func() error { started = true; return errors.New("not reached") })
	if asks.n != 1 || asks.title.Key != restartAction.title.Key {
		t.Fatalf("asked %d times under %q, want once under the restart's title", asks.n, asks.title.English())
	}
	if rec.Code != http.StatusConflict || started || quittingNow(a) {
		t.Fatalf("kept working: status %d, started = %v, quitting = %v; want 409, nothing started or authorised", rec.Code, started, quittingNow(a))
	}
}

// A quit the system authorised is not asked about edits either; the pages have
// still been told, so their recovery copies are written.
func TestAnAgreedQuitIsNotAskedAboutEdits(t *testing.T) {
	a := newIdleServerApp(t)
	registerTestWindow(a, "w1")
	answeringPages(t, a, "&edit=a.js")
	asks := answerEdits(t, false)
	issued := countQuits(t)
	a.reg(func(st *regState) { st.quitting = true })

	a.confirmThenQuit()
	if asks.n != 0 || *issued != 1 {
		t.Fatalf("asked %d times, %d quits issued, want no question and the quit issued", asks.n, *issued)
	}
}

// A page that never answers — its renderer gone — has nothing left to save, so
// its silence counts as nothing unsaved rather than a question that holds up
// every close.
func TestAPageThatNeverAnswersCountsAsNothingUnsaved(t *testing.T) {
	a := newTestAppState(t)
	e := registerTestWindow(a, "w1")
	silence := fakeSilence(t)
	_, fw := a.armFlushWait(e)
	got := awaitInBackground(a, e.id, fw)
	silence.next(t, "awaiting the page").expire <- time.Time{}
	if r := report(t, got, "the page stayed silent"); r.unsaved != 0 || len(r.edits) != 0 {
		t.Fatalf("silence counted as %d unsaved and %q edited", r.unsaved, r.edits)
	}
}
