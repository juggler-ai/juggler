//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/osactivity"
	"juggler/internal/jlog"
)

// engineSupervisor owns the hidden engine's connection and everything known
// about whether it can still execute a tool: the attached client, the proof of
// life its realm last gave (engine_liveness.go), how far a booting engine has
// got (engine_boot_progress.go), and the escalation that evicts a silent engine
// and then reloads it. Server holds one by value; its zero value is an engine
// that has never connected, with no hooks installed. It holds no *Server: start
// is given the channel that stops it, and the app installs the recovery hook
// and the ready gate through Server's exported setters.
type engineSupervisor struct {
	// conn is the headless engine WS connection, or nil. Set on
	// engine-role upgrade and cleared on disconnect.
	conn atomic.Pointer[WSClient]
	// heartbeatAt is when the engine's JS realm last proved it is running,
	// as unix nanoseconds. An open socket is not proof (see engine_liveness.go),
	// so this — not conn alone — is what IsEngineConnected answers from.
	heartbeatAt atomic.Int64
	// lastHeard is the last engine-heartbeat heard and when, or nil before
	// the first (see noteBeat).
	lastHeard atomic.Pointer[engineBeat]
	// livenessWindowNs overrides engineLivenessWindow when non-zero.
	// Test-only seam, so a test need not wait out the production window.
	livenessWindowNs atomic.Int64
	// tier reads how long the engine's scheduling tier has been run in
	// all (osactivity.BackgroundTierClock), or is nil where nothing measures it.
	// See engine_liveness.go for why silence is counted in it.
	tier atomic.Pointer[func() time.Duration]
	// quiet counts the engine's silence, and an evicted engine's
	// reconnect grace, in that tier's served time.
	quiet engineQuietClock
	// boot records how far the engine has got towards connecting, so its
	// startup is given up on for a lack of progress rather than of time.
	boot engineBootProgress
	// silenceReported latches the log line for a live→silent transition, so
	// a wedged engine costs one line rather than one per poll. Reset on connect.
	silenceReported atomic.Bool
	// evictedAt is when the supervisor last closed a silent engine's socket,
	// as unix nanoseconds, or 0 when no eviction is outstanding. It is what
	// distinguishes an engine we killed and are waiting on from one that simply
	// never connected.
	evictedAt atomic.Int64
	// recoveries counts recovery-hook calls since the last healthy engine,
	// capped by maxEngineRecoveries.
	recoveries atomic.Int32
	// flapWindowStart is when the current run of engine connections began,
	// as unix nanoseconds, and attachCount is how many have landed since.
	// An engine that dies and comes straight back leaves no other trace — it is
	// neither silent nor evicted — so this pair is the only place a reconnect
	// loop is visible. See noteAttached.
	flapWindowStart atomic.Int64
	attachCount     atomic.Int32
	// flapReported latches the reconnect-loop line, so a loop costs one
	// line rather than adding its own noise to the flood it is reporting.
	flapReported atomic.Bool
	// recovery reloads the engine host when eviction alone did not bring it
	// back. Installed by the app layer, which owns the window; nil elsewhere.
	recovery atomic.Pointer[EngineRecovery]
	// readyGate, when set, is called at the start of every LLM turn (and
	// before a worker-driven strategy hook, through ensureReady) to guarantee the hidden engine
	// WebView is connected before the turn can emit any tool request. Returns
	// false if the engine is not coming or the turn stopped waiting. Nil in test mode and the
	// test-pool, where the engine is an always-connected iframe.
	readyGate atomic.Pointer[EngineReadyGate]
	// changed is closed and replaced at every change that can connect the
	// engine or end a wait for it: an attach, a detach, a realm heard from
	// again after the liveness window, the supervisor giving up (see changes).
	changed atomic.Pointer[chan struct{}]
	// gaveUp is set when the supervisor stops trying to revive the engine,
	// and cleared by the next attach.
	gaveUp atomic.Bool
	// testHooks is what a test pool installs on the supervisor (see
	// test_process_pids.go); empty in a production build.
	testHooks engineTestHooks
}

// client is the attached engine connection, or nil.
func (e *engineSupervisor) client() *WSClient { return e.conn.Load() }

// attach records an engine connection. A connection that has just been opened
// is proof the realm was running a moment ago: the liveness stamp is seeded so
// the first heartbeat has a window to arrive in, and the silence report is
// re-armed for this incarnation. It is also counted, separately from the
// stamp: that one says the engine is here, the count notices how often it has
// had to say so. Only a *WSClient (ok) is remembered as the client.
func (e *engineSupervisor) attach(c *WSClient, ok bool) {
	if ok {
		e.conn.Store(c)
	}
	e.noteAlive()
	e.silenceReported.Store(false)
	e.noteAttached()
	e.gaveUp.Store(false)
	e.signal()
}

// detach forgets c as the engine connection, unless another has replaced it,
// and reports whether it was the attached one.
func (e *engineSupervisor) detach(c *WSClient, ok bool) bool {
	if !ok || !e.conn.CompareAndSwap(c, nil) {
		return false
	}
	e.signal()
	return true
}

// connected reports whether the engine browser is connected AND its JS
// realm has proved itself within the liveness window. Callers all mean "is there
// an engine that can execute a tool", and an open socket does not answer that —
// see engine_liveness.go for why the transport can outlive the realm.
func (e *engineSupervisor) connected() bool {
	if e.conn.Load() == nil {
		return false
	}
	if !e.live() {
		e.reportSilence()
		return false
	}
	return true
}

// setReadyGate installs the engine-readiness gate (see Server.SetEngineReadyGate).
func (e *engineSupervisor) setReadyGate(gate EngineReadyGate) {
	if gate == nil {
		e.readyGate.Store(nil)
		return
	}
	e.readyGate.Store(&gate)
}

// ensureReady runs the engine-readiness gate if one is installed, blocking
// until the engine is connected or ctx is done. Returns true when the engine is
// ready (or no gate is set, e.g. in tests).
func (e *engineSupervisor) ensureReady(ctx context.Context) bool {
	if g := e.readyGate.Load(); g != nil {
		return (*g)(ctx)
	}
	return true
}

// IsEngineConnected returns true if the engine browser is connected AND its JS
// realm has proved itself within the liveness window. Callers all mean "is there
// an engine that can execute a tool", and an open socket does not answer that —
// see engine_liveness.go for why the transport can outlive the realm.
func (s *Server) IsEngineConnected() bool { return s.engine.connected() }

// changes is the channel closed at the next change to the engine's state (see
// changed). Read it before checking that state, so that a change landing
// between the check and the wait still wakes the waiter.
func (e *engineSupervisor) changes() <-chan struct{} {
	for {
		if ch := e.changed.Load(); ch != nil {
			return *ch
		}
		ch := make(chan struct{})
		e.changed.CompareAndSwap(nil, &ch)
	}
}

// signal wakes everything waiting on a change to the engine's state.
func (e *engineSupervisor) signal() {
	next := make(chan struct{})
	if prev := e.changed.Swap(&next); prev != nil {
		close(*prev)
	}
}

// giveUpAt is when a wait for the engine that has had nothing to go on since
// since should stop expecting it, or zero while the supervisor is still working
// on it: an engine attached (live, or silent and due for eviction), or one it
// evicted and is waiting on or reloading. Those end in a connect or in the
// supervisor giving up, both of which a waiter hears, however long a starved
// machine makes them take. Otherwise it is idle past since or the current
// boot's last step, whichever came later: an engine still getting further in
// its boot is never cut off.
func (e *engineSupervisor) giveUpAt(since time.Time, idle time.Duration) time.Time {
	if e.conn.Load() != nil || e.evictedAt.Load() != 0 {
		return time.Time{}
	}
	if step := e.bootStepAt(); step.After(since) {
		since = step
	}
	return since.Add(idle)
}

// WaitForEngineConnected blocks until the engine is connected or the timeout
// expires, and reports whether it is connected.
func (s *Server) WaitForEngineConnected(timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		changed := s.engine.changes()
		if s.engine.connected() {
			return true
		}
		select {
		case <-changed:
		case <-timer.C:
			return s.engine.connected()
		}
	}
}

// AwaitEngine blocks until the engine is connected, and answers false only
// once the engine is not coming or nobody is waiting for it: the supervisor has
// given up reviving it, ctx is done, the server is shutting down, or, with
// nothing working on the engine, it has gone idle without getting any further
// in its boot (giveUpAt). While the supervisor is working on the engine the wait
// has no span at all.
func (s *Server) AwaitEngine(ctx context.Context, idle time.Duration) bool {
	since := time.Now()
	for {
		changed := s.engine.changes()
		if s.engine.connected() {
			return true
		}
		if s.engine.gaveUp.Load() {
			return false
		}
		at := s.engine.giveUpAt(since, idle)
		var expired <-chan time.Time
		var timer *time.Timer
		if !at.IsZero() {
			wait := time.Until(at)
			if wait <= 0 {
				return false
			}
			timer = time.NewTimer(wait)
			expired = timer.C
		}
		waiting := true
		select {
		case <-changed:
		case <-expired:
		case <-ctx.Done():
			waiting = false
		case <-s.shutdownChan:
			waiting = false
		}
		if timer != nil {
			timer.Stop()
		}
		if !waiting {
			return false
		}
		if at.IsZero() {
			// The supervisor was working on the engine until this wake, so the
			// idle span counts from here.
			since = time.Now()
		}
	}
}

// SetEngineReadyGate installs the engine-readiness gate called at the start of
// every LLM turn. Production wires this to a wait-for-connected check on the
// always-alive engine (see startEngineHost in app/engine_lifecycle.go);
// tests/test-pool leave it nil (engine
// always present, gate returns true).
func (s *Server) SetEngineReadyGate(gate EngineReadyGate) { s.engine.setReadyGate(gate) }

// SetEngineRecovery installs the hook used when a silent engine fails to
// reconnect on its own. Optional: with no hook the server still evicts, which is
// enough whenever the realm is alive and only the link had wedged.
func (s *Server) SetEngineRecovery(fn EngineRecovery) { s.engine.setRecovery(fn) }

// EngineBootProgressAt is when the engine last got further towards connecting
// than it ever had; zero if it has fetched nothing yet.
func (s *Server) EngineBootProgressAt() time.Time { return s.engine.bootProgressAt() }

// EngineRecovery brings a dead engine back. The server can close a wedged
// engine's socket, but it cannot reload the WebView that hosts it — that needs
// the native window, which lives in the app layer. startEngineHost installs this
// hook; without one, recovery stops at eviction.
type EngineRecovery func()

// setRecovery installs the hook used when a silent engine fails to reconnect
// on its own (see Server.SetEngineRecovery).
func (e *engineSupervisor) setRecovery(fn EngineRecovery) {
	if fn == nil {
		e.recovery.Store(nil)
		return
	}
	e.recovery.Store(&fn)
}

const (
	// engineReconnectGrace is how long an evicted engine is given to come back on
	// its own before the recovery hook is called, in served time like its
	// silence. The client reconnects on a 1s tiered backoff, so this is many
	// attempts' worth: if a realm that was run for this long has not returned,
	// the realm itself is gone rather than the link.
	engineReconnectGrace = 20 * time.Second

	// maxEngineRecoveries caps how many times the recovery hook fires before the
	// server stops trying. An engine that cannot be revived is a broken install or
	// a broken WebKit, and hammering it helps nobody; turns fail with a clear
	// engine-unavailable error either way, which beats a reload loop.
	maxEngineRecoveries = 3
)

// start watches the engine link for the failure no other check
// can see: a socket that stays open while the realm behind it has stopped.
//
// The escalation is deliberately gentle, because each step costs more than the
// last. First evict — close the socket, which the client answers with a
// reconnect, healing the common case (a wedged or half-open link over a healthy
// realm) in about a second and costing nothing else. Only if nothing comes back
// is the realm itself presumed dead and the recovery hook called to reload it.
func (e *engineSupervisor) start(stop <-chan struct{}) {
	if tier := osactivity.BackgroundTierClock(); tier != nil {
		e.setTier(tier)
	}
	go func() {
		tick := time.NewTicker(engineHeartbeatInterval)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				e.supervise()
			}
		}
	}()
}

// supervise is one supervision tick. Split out so a test can step it
// without waiting on the ticker.
func (e *engineSupervisor) supervise() {
	e.superviseAt(time.Now())
}

// superviseAt is supervise with the clock supplied, so a test can
// lay out a reconnect grace without sleeping through one.
func (e *engineSupervisor) superviseAt(now time.Time) {
	if e.conn.Load() != nil {
		silence := e.silenceAt(now, true)
		if silence <= e.livenessWindow() {
			// Healthy: forget any eviction we were tracking.
			e.evictedAt.Store(0)
			e.recoveries.Store(0)
			e.noteTestQuiet(silence > e.livenessWindow()/2)
			return
		}
		e.evictSilent(now, silence)
		return
	}

	// No engine attached. Only act on one WE evicted: an engine that has never
	// connected is startEngineHost's business, and a normal disconnect during
	// shutdown is nobody's.
	// The grace runs from the eviction or last reload, or from the reloaded
	// engine's last step further, whichever came last: a reload's boot is as
	// long as the machine is slow, and a reload on a wall-time grace cuts off
	// the boot of the one before it. It is counted in served time, as silence
	// is: an evicted realm the tier was not run for has had no chance to
	// reconnect, and reloading it destroys the tools it is running.
	evictedAt := e.evictedAt.Load()
	if evictedAt == 0 {
		return
	}
	quietSince := time.Unix(0, evictedAt)
	if step := e.bootStepAt(); step.After(quietSince) {
		quietSince = step
	}
	waited := e.quiet.grace.count(quietSince.UnixNano(), now, e.tierClock(), true)
	if waited < engineReconnectGrace {
		return
	}

	if n := e.recoveries.Add(1); n > maxEngineRecoveries {
		e.giveUp()
		jlog.Error("[engine] gave up reviving the engine after %d attempts — tools cannot run in this session", maxEngineRecoveries)
		return
	}
	g := e.recovery.Load()
	if g == nil {
		e.giveUp()
		jlog.Error("[engine] evicted engine did not reconnect within %v and no recovery hook is installed", engineReconnectGrace)
		return
	}
	// Stays armed from the reload: one that brings nothing back is met with
	// the next after the same grace, up to the cap. An engine that does return
	// clears it on the first tick that finds it live.
	e.evictedAt.Store(now.UnixNano())
	jlog.Info("[engine] engine neither reconnected nor got further in its boot for %v since its eviction or last reload — reloading it (attempt %d of %d)",
		engineReconnectGrace, e.recoveries.Load(), maxEngineRecoveries)
	(*g)()
}

// giveUp ends the supervisor's attempts to revive the engine, and with them
// every wait for it (AwaitEngine) until another engine attaches.
func (e *engineSupervisor) giveUp() {
	e.evictedAt.Store(0)
	e.gaveUp.Store(true)
	e.signal()
}

// evictSilent closes a wedged engine's socket. Closing is what makes the
// rest of the system honest: the read loop unblocks, ClearEngineClient runs, and
// the worker's engineAttached — which gates every tool-command dispatch — stops
// claiming an engine that cannot act. The client's own reconnect backoff brings
// a live realm straight back.
func (e *engineSupervisor) evictSilent(now time.Time, silence time.Duration) {
	client := e.conn.Load()
	if client == nil {
		return
	}
	if e.evictedAt.Load() != 0 {
		return // already evicted this one; waiting out the reconnect grace
	}
	e.evictedAt.Store(now.UnixNano())
	jlog.Error("[engine] evicting a silent engine after %v with no word from its realm, counted while its "+
		"scheduling tier was run (%v by the clock; %s; client=%s, queued writes: %d); closing the socket so it reconnects",
		silence.Round(time.Second), now.Sub(time.Unix(0, e.heartbeatAt.Load())).Round(time.Second),
		e.lastBeat(now), client.ClientID(), client.QueuedWrites())
	client.Close()
}
