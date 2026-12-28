//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Stall detector for the documents' y-crdt locks.
//
// Every access a conversation's worker makes to its document goes through that
// document's ycrdtMu, so one goroutine that stops releasing it freezes the
// conversation mid-turn and nothing of it persists, while the layers that never
// touch a doc (HTTP, session manager, other conversations) keep answering —
// which makes the server look alive and hides the cause. The lock is not
// reentrant, so the cheapest way to reach that state is a path that takes it
// and then calls a helper that takes it again instead of the helper's ...Locked
// variant.
//
// That failure leaves no trace of its own: the conversation simply goes quiet.
// This watchdog exists to turn it into evidence. It samples how long the
// current acquisition of each running worker's lock has been held and, past
// ycrdtStallThreshold, logs one full goroutine dump. The blocked stacks name
// the offending path directly, and everything waiting on that conversation is
// visible parked on the same lock.
//
// Only running workers' documents are watched. A document no worker runs — a
// copy made for a clone, an import, a digest — lives for one request, and a
// hold that never ends there stalls that request alone, unreported.
//
// Diagnosis only: it never releases the lock or intervenes. A false positive
// costs one noisy log entry, so the threshold is set well above any legitimate
// hold (doc mutations are microseconds; the longest are bulk compaction
// splices).

package worker

import (
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"juggler/internal/jlog"
)

const (
	// ycrdtStallThreshold is how long one uninterrupted hold of ycrdtMu must
	// last before it is treated as a deadlock rather than slow work.
	ycrdtStallThreshold = 30 * time.Second
	// ycrdtStallCheckInterval is how often the watchdog samples the lock.
	ycrdtStallCheckInterval = 5 * time.Second
	// ycrdtStallDumpMax bounds the goroutine dump buffer. A wedged server has
	// a few hundred goroutines; this is far above that and stops a runaway
	// dump from being the thing that kills the process.
	ycrdtStallDumpMax = 16 << 20
)

// watchedMutex is a sync.Mutex that records when its current holder acquired
// it, so watchYcrdtStalls can spot a hold that never ends. Lock/Unlock keep
// the sync.Locker signature, so call sites are unchanged and, in a production
// build, the two atomic stores are all the added cost on the hot path. Test
// builds also check the lock order on every acquisition (ycrdt_lock_order.go).
type watchedMutex struct {
	mu sync.Mutex //nolint:forbidigo // Required for y-crdt library thread safety
	// heldSince is the acquiring time in Unix nanoseconds, or 0 when free.
	heldSince atomic.Int64
	// generation increments on every acquisition, so the watchdog can tell a
	// single stuck hold from a rapid series of short ones, and report a given
	// stall exactly once.
	generation atomic.Uint64
	// holder is the goroutine that took the lock, kept by test builds only
	// (ycrdt_lock_order.go), and 0 when free or in a production build.
	holder atomic.Int64
}

func (m *watchedMutex) Lock() {
	g := checkYcrdtLockOrder(m)
	m.mu.Lock()
	m.generation.Add(1)
	m.heldSince.Store(time.Now().UnixNano())
	noteYcrdtLockTaken(m, g)
}

func (m *watchedMutex) Unlock() {
	noteYcrdtLockReleased(m)
	m.heldSince.Store(0)
	m.mu.Unlock()
}

// acquirableWithin reports whether the lock can be taken within grace. It takes
// and releases it at once, holding nothing on return. Polls rather than blocks,
// because the question is asked after a panic, when the holder may be the very
// goroutine that is asking, and then a blocking Lock never returns.
func (m *watchedMutex) acquirableWithin(grace time.Duration) bool {
	deadline := time.Now().Add(grace)
	for {
		if m.mu.TryLock() {
			m.mu.Unlock()
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Millisecond)
	}
}

// sample reports the current hold's age and generation. ok is false when the
// lock is free, or when an acquisition happened mid-read and the pair might be
// torn — the next tick re-reads a consistent pair, and a genuine stall is
// still there to find.
func (m *watchedMutex) sample(now time.Time) (age time.Duration, generation uint64, ok bool) {
	before := m.generation.Load()
	since := m.heldSince.Load()
	after := m.generation.Load()
	if since == 0 || before != after {
		return 0, 0, false
	}
	return now.Sub(time.Unix(0, since)), after, true
}

// watchedLock is one lock the watchdog samples, and the conversation it is the
// document lock of, for the report.
type watchedLock struct {
	m     *watchedMutex
	label string
}

// watchYcrdtStalls samples, on every tick, each lock watched returns then,
// calling report at most once per stalled acquisition, until ticks is closed.
// Each tick carries the time the sample is taken at, so a tick delayed behind a
// busy scheduler measures the hold as it was when the sample fell due — which
// can only under-state a stall, never invent one. The locks, tick channel and
// report are parameters so the detection rule can be driven from a test by
// hand, without a real clock or captured log output.
func watchYcrdtStalls(watched func() []watchedLock, ticks <-chan time.Time, threshold time.Duration, report func(label string, age time.Duration)) {
	reported := map[*watchedMutex]uint64{}
	for now := range ticks {
		locks := watched()
		live := make(map[*watchedMutex]bool, len(locks))
		for _, l := range locks {
			live[l.m] = true
			age, generation, ok := l.m.sample(now)
			if !ok || age < threshold {
				continue
			}
			if generation == reported[l.m] {
				continue // this stall has already been reported
			}
			reported[l.m] = generation
			report(l.label, age)
		}
		for m := range reported {
			if !live[m] {
				delete(reported, m)
			}
		}
	}
}

// reportYcrdtStall is the production reporter: one error line naming the
// symptom and the frame most likely holding the lock, followed by every
// goroutine's stack.
//
// A long hold is not necessarily a deadlock. One operation over a very large
// document — a garbage collection after an undo group is pruned, a load, a
// fold — can hold the lock for this long and then finish, so the line says
// which of the two the dump should be read for rather than asserting either.
func reportYcrdtStall(label string, age time.Duration) {
	dump := goroutineDump()
	jlog.Error("[ycrdt watchdog] conversation %s's y-crdt lock has been held for %s by a single acquisition, so the conversation is blocked and nothing of it is persisting. Either one long operation is still running (likely holder: %s) or this is a deadlock: a path that took ycrdtMu and then called a helper that takes it again instead of the ...Locked variant. Full goroutine dump follows; the holder is the goroutine NOT parked in watchedMutex.Lock.\n%s",
		label, age.Round(time.Second), likelyYcrdtHolder(dump), dump)
}

// likelyYcrdtHolder names the top frame of the first goroutine in dump that is
// running inside y-crdt and not waiting on a watched lock: in practice the one
// holding a document's lock. "unknown" when none is.
func likelyYcrdtHolder(dump string) string {
	for g := range strings.SplitSeq(dump, "\n\n") {
		if !strings.Contains(g, "github.com/skyterra/y-crdt") || strings.Contains(g, "watchedMutex).Lock") {
			continue
		}
		lines := strings.Split(g, "\n")
		if len(lines) > 1 {
			frame := strings.TrimSpace(lines[1])
			if i := strings.LastIndexByte(frame, '('); i > 0 {
				frame = frame[:i]
			}
			return frame
		}
	}
	return "unknown"
}

// goroutineDump returns the stacks of all goroutines, growing the buffer until
// the dump fits or ycrdtStallDumpMax is reached.
func goroutineDump() string {
	buf := make([]byte, 1<<20)
	for {
		n := runtime.Stack(buf, true)
		if n < len(buf) || len(buf) >= ycrdtStallDumpMax {
			return string(buf[:n])
		}
		buf = make([]byte, min(2*len(buf), ycrdtStallDumpMax))
	}
}

// ycrdtWatchdog is the running watchdog's bookkeeping. It runs while any worker
// does: each running worker holds it with its document's lock
// (holdYcrdtWatchdog), the first hold starts it and the last release stops it,
// so a process that never runs a worker — a CLI subcommand, another package's
// tests — carries no ticker and no goroutine for it.
var ycrdtWatchdog = struct {
	// lock is a one-slot semaphore over the fields below: a send takes it, a
	// receive gives it back.
	lock    chan struct{}
	holders int
	// watched is each held lock, with its label and how many holds it has.
	watched map[*watchedMutex]*watchedHold
	// stop ends the running watchdog; nil while none runs.
	stop chan struct{}
}{lock: make(chan struct{}, 1), watched: map[*watchedMutex]*watchedHold{}}

// watchedHold is one watched lock's entry in ycrdtWatchdog.
type watchedHold struct {
	label string
	holds int
}

// holdYcrdtWatchdog keeps the watchdog running and sampling m, reported as
// label's, until the returned release is called, starting it if nothing held
// it. Release is idempotent.
func holdYcrdtWatchdog(m *watchedMutex, label string) (release func()) {
	g := &ycrdtWatchdog
	g.lock <- struct{}{}
	g.holders++
	if h := g.watched[m]; h != nil {
		h.holds++
	} else {
		g.watched[m] = &watchedHold{label: label, holds: 1}
	}
	if g.holders == 1 {
		g.stop = make(chan struct{})
		go runYcrdtWatchdog(g.stop)
	}
	<-g.lock

	var once sync.Once
	return func() {
		once.Do(func() {
			g.lock <- struct{}{}
			g.holders--
			if h := g.watched[m]; h != nil {
				if h.holds--; h.holds == 0 {
					delete(g.watched, m)
				}
			}
			if g.holders == 0 {
				close(g.stop)
				g.stop = nil
			}
			<-g.lock
		})
	}
}

// ycrdtWatchedLocks returns the locks the watchdog is holding for.
func ycrdtWatchedLocks() []watchedLock {
	g := &ycrdtWatchdog
	g.lock <- struct{}{}
	defer func() { <-g.lock }()
	locks := make([]watchedLock, 0, len(g.watched))
	for m, h := range g.watched {
		locks = append(locks, watchedLock{m: m, label: h.label})
	}
	return locks
}

// runYcrdtWatchdog samples the watched locks on the real clock until stop
// closes, then stops its ticker and waits for the sampler to return.
func runYcrdtWatchdog(stop <-chan struct{}) {
	ticker := time.NewTicker(ycrdtStallCheckInterval)
	defer ticker.Stop()
	ticks := make(chan time.Time)
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		watchYcrdtStalls(ycrdtWatchedLocks, ticks, ycrdtStallThreshold, reportYcrdtStall)
	}()
	defer func() {
		close(ticks)
		<-sampled
	}()
	for {
		select {
		case <-stop:
			return
		case now := <-ticker.C:
			select {
			case ticks <- now:
			case <-stop:
				return
			}
		}
	}
}
