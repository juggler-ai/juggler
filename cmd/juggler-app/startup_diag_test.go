//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"sync/atomic"
	"testing"
	"time"
)

// noStartupPacing runs pollStartup's probes back to back, so a test counts
// them rather than waiting them out.
func noStartupPacing(t *testing.T) {
	t.Helper()
	orig := startupProbeEvery
	startupProbeEvery = 0
	t.Cleanup(func() { startupProbeEvery = orig })
}

// A window is given up on only after the main loop has answered that many
// probes without putting it up — turns of the loop that ran and did nothing
// for it — never after a span of time, which a slow machine spends starting.
func TestPollStartupGivesUpAfterIdleAnswersNotTime(t *testing.T) {
	noStartupPacing(t)
	var asked atomic.Int32
	if pollStartup(func() bool { asked.Add(1); return false }, func() bool { return false }, 5, "test") {
		t.Fatal("a window never put up must be reported as never coming")
	}
	if n := asked.Load(); n != 5 {
		t.Fatalf("gave up after %d answered probes, want 5", n)
	}
}

// A probe the main loop has not answered yet is a loop still busy, or wedged:
// either way it accrues nothing against the window, and no second probe is
// started on top of it, so a wedged loop holds one goroutine rather than one
// per tick.
func TestPollStartupWaitsOnAnUnansweredProbe(t *testing.T) {
	noStartupPacing(t)
	release := make(chan struct{})
	var asked, inFlight, most atomic.Int32
	probe := func() bool {
		n := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			m := most.Load()
			if n <= m || most.CompareAndSwap(m, n) {
				break
			}
		}
		if asked.Add(1) == 1 {
			<-release
		}
		return asked.Load() == 3
	}
	got := make(chan bool, 1)
	go func() { got <- pollStartup(probe, func() bool { return false }, 3, "test") }()
	// The first probe is held. Whatever pollStartup does meanwhile, it must not
	// count that probe as an answer or start another beside it; released, it
	// and the next answer no, and the third answer puts the window up.
	for asked.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	close(release)
	select {
	case up := <-got:
		if !up {
			t.Fatalf("gave up with %d probes asked; the held probe must not count as an idle answer", asked.Load())
		}
	case <-time.After(30 * time.Second):
		t.Fatal("pollStartup never returned once the main loop answered")
	}
	if m := most.Load(); m != 1 {
		t.Fatalf("%d probes were in flight at once, want 1", m)
	}
}

// A window put up, or gone, ends the watch at once.
func TestPollStartupEndsWhenUpOrDone(t *testing.T) {
	noStartupPacing(t)
	if !pollStartup(func() bool { return true }, func() bool { return false }, 1, "test") {
		t.Fatal("a window put up must be reported up")
	}
	var asked atomic.Int32
	pollStartup(func() bool { asked.Add(1); return false }, func() bool { return true }, 0, "test")
	if asked.Load() != 0 {
		t.Fatal("a watch already done must not probe")
	}
}
