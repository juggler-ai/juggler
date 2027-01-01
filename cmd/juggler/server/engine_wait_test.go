//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"testing"
	"time"
)

// engineWaitHang is how long a test lets an engine wait run before calling it
// hung. Every wait below ends on an event the test has already caused, so this
// only ever runs out on a wait that missed it.
const engineWaitHang = 10 * time.Second

// awaitEngineAsync runs AwaitEngine on its own goroutine and hands back its
// answer.
func awaitEngineAsync(s *Server, ctx context.Context, idle time.Duration) <-chan bool {
	done := make(chan bool, 1)
	go func() { done <- s.AwaitEngine(ctx, idle) }()
	return done
}

// expectEngineWait fails unless the wait ends with want.
func expectEngineWait(t *testing.T, done <-chan bool, want bool, what string) {
	t.Helper()
	select {
	case got := <-done:
		if got != want {
			t.Fatalf("%s: the wait answered %v, want %v", what, got, want)
		}
	case <-time.After(engineWaitHang):
		t.Fatalf("%s: the wait never ended", what)
	}
}

// While the supervisor is still working on the engine — one attached but
// silent, which it will evict, or one it evicted and is waiting on or
// reloading — the engine may yet come back, however long that takes on a
// starved machine, so a turn has no deadline to give up at.
func TestEngineWait_NoDeadlineWhileTheSupervisorIsWorkingOnTheEngine(t *testing.T) {
	s := newTestServerState(t)
	since := time.Now().Add(-time.Hour)

	s.engine.evictedAt.Store(time.Now().UnixNano())
	if at := s.engine.giveUpAt(since, time.Millisecond); !at.IsZero() {
		t.Fatalf("an engine the supervisor is reviving was given a deadline (%v)", at)
	}

	s.engine.evictedAt.Store(0)
	s.engine.attach(testRoleClient("engine", ClientRoleEngine, ""), true)
	s.engine.heartbeatAt.Store(time.Now().Add(-time.Hour).UnixNano())
	if at := s.engine.giveUpAt(since, time.Millisecond); !at.IsZero() {
		t.Fatalf("an attached engine gone silent, which the supervisor will evict, was given a deadline (%v)", at)
	}
}

// With nobody working on it, a wait gives up only once the engine has gone the
// idle span without getting any further in its boot: a slow boot is a working
// engine, and cutting it off fails a turn the engine would have run.
func TestEngineWait_DeadlineRunsFromTheBootsLastStep(t *testing.T) {
	s := newTestServerState(t)
	since := time.Now().Add(-time.Hour)
	s.engine.notePage()
	s.engine.noteFetch("/worker-module/a.js")

	idle := time.Minute
	want := s.engine.bootStepAt().Add(idle)
	if at := s.engine.giveUpAt(since, idle); !at.Equal(want) {
		t.Fatalf("deadline %v, want %v (the boot's last step plus the idle span)", at, want)
	}
}

// A wait wakes on the connect itself, and cannot miss one that lands between
// its check and its wait.
func TestEngineWait_EndsWhenTheEngineConnects(t *testing.T) {
	s := newTestServerState(t)
	done := awaitEngineAsync(s, context.Background(), time.Hour)
	s.engine.attach(testRoleClient("engine", ClientRoleEngine, ""), true)
	expectEngineWait(t, done, true, "an engine that connected")
}

// Once the supervisor stops trying to revive the engine it is not coming, and a
// turn waiting on it fails at once rather than after any span.
func TestEngineWait_EndsWhenTheSupervisorGivesUp(t *testing.T) {
	s := newTestServerState(t)
	at := time.Now()
	s.engine.evictedAt.Store(at.UnixNano())
	done := awaitEngineAsync(s, context.Background(), time.Hour)

	// No recovery hook: the first lapsed grace is the last.
	s.engine.superviseAt(at.Add(engineReconnectGrace + time.Second))
	expectEngineWait(t, done, false, "an engine the supervisor gave up on")

	// A later connect clears the verdict.
	s.engine.attach(testRoleClient("engine", ClientRoleEngine, ""), true)
	expectEngineWait(t, awaitEngineAsync(s, context.Background(), time.Hour), true, "an engine that came back after all")
}

// A turn that is cancelled stops waiting.
func TestEngineWait_EndsWhenTheCallerGoes(t *testing.T) {
	s := newTestServerState(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := awaitEngineAsync(s, ctx, time.Hour)
	cancel()
	expectEngineWait(t, done, false, "a cancelled wait")
}
