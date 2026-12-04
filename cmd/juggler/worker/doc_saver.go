//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"sync/atomic"
	"time"
)

// docSaver decides when the document is written: it debounces a burst of
// changes into one save, and carries a forced save to the run loop. It holds
// four things:
//
//   - The unsaved bit, which any goroutine may raise and a save clears as it
//     reads the document.
//   - The debounce timer, capped so a burst that never pauses is still saved
//     (SaveMaxWait), and the two hand-offs around it: a change asking the loop
//     to re-arm it, and the timer telling the loop it fired.
//   - The flush queue, a synchronous save request with a reply channel.
//   - Which save is under way. Its disk work runs in the background, one save
//     at a time, so an older document can never be written over a newer one.
//
// The write itself, and what a save sweeps afterwards, are the worker's (see
// persistence.go); this type touches neither the document nor the disk. Every
// field is read and written only by the methods in this file
// (TestWorkerSeamsOwnTheirState).
type docSaver struct {
	// unsaved is true when the doc has changes no save has taken.
	// Atomic because the Yjs sync callback raises it on whichever goroutine did
	// the Transact().
	unsaved atomic.Bool
	// debounceTimer is touched ONLY on the run() goroutine (see rearm). The
	// change path cannot re-arm it directly: the Yjs sync callback runs on
	// whichever goroutine did the Transact(), and a turn goroutine writing the
	// document makes that genuinely concurrent with run(). So noteChange posts
	// to rearmQueue and the run loop owns the timer.
	debounceTimer *time.Timer
	// burstStart is when the change that began the current burst re-armed the
	// timer: the debounce is never pushed past maxWait from it. Run goroutine
	// only, like debounceTimer.
	burstStart time.Time
	// rearmQueue carries "the document changed, re-arm the debounce" from any
	// goroutine to the run loop. Buffered by one and sent to non-blockingly: a
	// burst coalesces into a single re-arm, which is what a debounce wants
	// anyway.
	rearmQueue chan struct{}
	// fireQueue is where the timer's goroutine says the debounce has elapsed;
	// the run loop does the actual save. Buffered by one, sent to
	// non-blockingly: a save already pending covers a second firing.
	fireQueue chan struct{}
	// flushQueue lets tests (or shutdown) force a save synchronously without
	// waiting on the SaveDebounceTime timer. Each request carries a reply chan
	// that the run loop signals after the save completes.
	flushQueue chan chan error
	// saveUnderWay is true from a save's start until its last step has run, and
	// saveAgain when another was asked for meanwhile, to follow it. saveWaiters
	// are owed the outcome of the save under way, and nextSaveWaiters that of
	// the one after. Run goroutine only.
	saveUnderWay    bool
	saveAgain       bool
	saveWaiters     []func(error)
	nextSaveWaiters []func(error)
	// stepQueue brings the save's next step back to the run loop when its
	// background work is done. Buffered by one, and a save has one piece of
	// background work at a time, so that work never waits for the loop.
	stepQueue chan func()
	// debounce and maxWait are SaveDebounceTime and SaveMaxWait, held here so a
	// test can shrink them.
	debounce time.Duration
	maxWait  time.Duration
}

// newDocSaver builds a saver with nothing pending.
func newDocSaver() docSaver {
	return docSaver{
		rearmQueue: make(chan struct{}, 1),
		fireQueue:  make(chan struct{}, 1),
		flushQueue: make(chan chan error, 4),
		stepQueue:  make(chan func(), 1),
		debounce:   SaveDebounceTime,
		maxWait:    SaveMaxWait,
	}
}

// noteChange marks the document unsaved and asks the run loop to re-arm the
// debounce. Callable from ANY goroutine: it touches nothing but an atomic and a
// buffered channel.
func (s *docSaver) noteChange() {
	s.noteUnsaved()
	select {
	case s.rearmQueue <- struct{}{}:
	default: // a re-arm is already queued — the debounce is about to be reset anyway
	}
}

// noteUnsaved marks the document unsaved without asking for a save. Callable
// from any goroutine.
func (s *docSaver) noteUnsaved() { s.unsaved.Store(true) }

// isUnsaved reports whether the document has changes no save has taken.
func (s *docSaver) isUnsaved() bool { return s.unsaved.Load() }

// markTaken records that a save is about to read the document. It comes before
// the read, so a change made during the read or the write leaves the document
// unsaved; a write that fails calls noteUnsaved.
func (s *docSaver) markTaken() { s.unsaved.Store(false) }

// begin asks for a save, whose outcome done (which may be nil) is told. It
// reports whether the caller is to start it: while another is under way, this
// one follows it instead. Run goroutine only.
func (s *docSaver) begin(done func(error)) bool {
	waiters := &s.saveWaiters
	if s.saveUnderWay {
		s.saveAgain = true
		waiters = &s.nextSaveWaiters
	}
	if done != nil {
		*waiters = append(*waiters, done)
	}
	if s.saveUnderWay {
		return false
	}
	s.saveUnderWay = true
	return true
}

// end finishes the save under way and tells its waiters how it went. It reports
// whether the caller is to start another. Run goroutine only.
func (s *docSaver) end(err error) bool {
	waiters := s.saveWaiters
	s.saveWaiters, s.nextSaveWaiters = s.nextSaveWaiters, nil
	s.saveUnderWay, s.saveAgain = s.saveAgain, false
	for _, done := range waiters {
		done(err)
	}
	return s.saveUnderWay
}

// isSaving reports whether a save is under way. Run goroutine only.
func (s *docSaver) isSaving() bool { return s.saveUnderWay }

// inBackground runs a save's disk work on a goroutine of its own. The step it
// returns is run by the run loop.
func (s *docSaver) inBackground(work func() func()) {
	go func() { s.stepQueue <- work() }()
}

// steps is where the run loop hears the next step of the save under way.
func (s *docSaver) steps() <-chan func() { return s.stepQueue }

// rearmRequests is where the run loop hears noteChange.
func (s *docSaver) rearmRequests() <-chan struct{} { return s.rearmQueue }

// rearm (re)starts the debounce timer, never past the burst's ceiling. Run
// goroutine only — it is the sole writer of debounceTimer and burstStart.
//
// A burst is the run of re-arms one timer absorbs. It ends when that timer is
// no longer pending — fired, held for a forced save, or cancelled — which is
// exactly when Stop reports false, so the timer goroutine never has to say so.
func (s *docSaver) rearm() {
	now := time.Now()
	if s.debounceTimer == nil || !s.debounceTimer.Stop() {
		s.burstStart = now
	}
	delay := s.debounce
	if left := s.maxWait - now.Sub(s.burstStart); left < delay {
		delay = max(left, 0)
	}
	s.debounceTimer = time.AfterFunc(delay, func() {
		// Signal the run loop to save — never save from the timer goroutine, as
		// that races with the run loop accessing the doc.
		select {
		case s.fireQueue <- struct{}{}:
		default: // save already pending
		}
	})
}

// fired is where the run loop hears the debounce elapse.
func (s *docSaver) fired() <-chan struct{} { return s.fireQueue }

// holdDebounce stops a pending debounce from firing, for a save the caller is
// about to make itself. A firing already posted to fired() still arrives.
func (s *docSaver) holdDebounce() {
	if s.debounceTimer != nil {
		s.debounceTimer.Stop()
	}
}

// cancel stops the debounce for good and drops a firing already posted, which
// is what shutdown wants before its own final write.
func (s *docSaver) cancel() {
	if s.debounceTimer != nil {
		s.debounceTimer.Stop()
		s.debounceTimer = nil
	}
	select {
	case <-s.fireQueue:
	default:
	}
}

// flushRequests is where the run loop hears a forced save.
func (s *docSaver) flushRequests() <-chan chan error { return s.flushQueue }

// postFlush is where a caller sends a forced save, with the channel the run
// loop answers on.
func (s *docSaver) postFlush() chan<- chan error { return s.flushQueue }
