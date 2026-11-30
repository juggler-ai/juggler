//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"juggler/cmd/juggler/worker"
	"juggler/internal/machineload/machineloadtest"

	"github.com/gorilla/websocket"
)

// Engine liveness. The engine is the sole tool executor, and the worker's
// tool-command driver refuses to act unless the server says an engine is
// attached (worker/tool_commands.go). "Attached" must therefore mean the engine
// can still DO something — not merely that a socket was once upgraded with
// role=engine and its read loop has not returned.
//
// The failure these guard is a hidden WebView whose JS realm has stopped while
// its socket stays perfectly healthy: WebKit runs the WebSocket in the network
// process, so the transport keeps answering control frames long after the page
// (and its module worker) has been suspended or wedged. The server keeps
// reporting an engine, the worker keeps dispatching commands into it, nothing
// ever executes, and every tool in every conversation dies with "the tool engine
// never handled this command" until the whole app is restarted.

// muteDetectionBudget bounds how long a test waits for the server to notice a
// mute engine. It is a test-local patience limit, not a product constant: the
// production liveness window is set by the server and shortened through the
// seam below so these run fast.
const muteDetectionBudget = 3 * time.Second

// newEngineSocketServer stands up a real HTTP server carrying the production
// WebSocket handler, with just enough Server state for an engine-role upgrade to
// complete: the client hub and viewer group the realtime loop registers into,
// and a worker Manager for the SetEngineClient/ClearEngineClient calls.
//
// The upgrader is deliberately bare. The Origin policy is a separate concern
// from liveness, and a Go dialer sends no Origin header.
func newEngineSocketServer(t *testing.T) (*Server, *httptest.Server) {
	t.Helper()
	s := newTestServerState(t)
	s.workerManager = worker.NewManager()
	s.upgrader = websocket.Upgrader{}
	// Shorten the staleness window so a mute engine is condemned in test time
	// rather than production time. Still several heartbeat intervals wide.
	s.setEngineLivenessWindow(300 * time.Millisecond)
	s.apiToken = testSocketToken
	ts := httptest.NewServer(http.HandlerFunc(s.handleWebSocket))
	t.Cleanup(ts.Close)
	return s, ts
}

// dialEngine opens a real WebSocket claiming the engine role. httptest listens
// on loopback, so engineRoleAllowed admits it, and it carries the token the
// socket servers here are given.
func dialEngine(t *testing.T, ts *httptest.Server) *websocket.Conn {
	t.Helper()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws?role=engine&token=" + testSocketToken
	conn, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("engine WS dial failed: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// freezeRealm simulates a suspended engine: the socket stays open and the
// transport stays responsive — gorilla answers server pings from inside
// ReadMessage — but the realm above it never speaks again. This is the state a
// backgrounded WKWebView reaches, and the one no code currently detects.
func freezeRealm(conn *websocket.Conn) {
	go func() {
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}()
}

// waitUntil polls cond until it holds or the budget expires.
func waitUntil(budget time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(budget)
	for time.Now().Before(deadline) {
		if cond() {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return cond()
}

const (
	// livenessWindowUnderBeats is the staleness window the two tests that assert
	// a beating engine is LEFT ALONE ask the server to honour, and beatInterval
	// is how often they beat into it — ten beats per window.
	livenessWindowUnderBeats = 400 * time.Millisecond
	beatInterval             = 40 * time.Millisecond
)

// engineBeater keeps one engine's proof of life going over a real socket, and
// records how well this process managed to keep it up.
//
// The window under test is compressed a hundred times below the production one
// and the scheduler is not compressed with it, so a run whose own beats were
// starved for longer than the window it is asking the server to honour has
// produced the silence itself, and cannot tell a wrongly-dropped engine from an
// engine that really did go quiet. blameTheDrop reports that starvation instead
// of a verdict. (The viewer half of the same contract measures itself the same
// way — see TestViewerSocket_BeatingViewerKeepsItsSocket.)
type engineBeater struct {
	// Both written by the beating goroutine and read by the test once the server
	// has dropped the engine: the longest gap between beats that reached the
	// wire, and when the last of them did.
	longestGap atomic.Int64
	lastBeat   atomic.Int64
	writeErr   chan error
}

// beatEngine sends frame down conn every beatInterval until the test ends.
func beatEngine(t *testing.T, conn *websocket.Conn, frame any) *engineBeater {
	t.Helper()
	b := &engineBeater{writeErr: make(chan error, 1)}
	b.lastBeat.Store(time.Now().UnixNano())

	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	go func() {
		tick := time.NewTicker(beatInterval)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				if err := conn.WriteJSON(frame); err != nil {
					b.writeErr <- err
					return
				}
				now := time.Now()
				if gap := now.UnixNano() - b.lastBeat.Load(); gap > b.longestGap.Load() {
					b.longestGap.Store(gap)
				}
				b.lastBeat.Store(now.UnixNano())
			}
		}
	}()
	return b
}

// blameTheDrop decides what a dropped engine means, given how this process was
// running at the time, and ends the test either way. verdict is the failure to
// report when the beats were on time and the server dropped the engine anyway.
func (b *engineBeater) blameTheDrop(t *testing.T, verdict string) {
	t.Helper()
	// Nothing in these tests closes the socket from the server side — the
	// supervisor that evicts is only ever stepped by hand — so a write that
	// failed is this process losing its own grip on the beat.
	select {
	case err := <-b.writeErr:
		machineloadtest.Skip(t, "this engine's own beats stopped reaching the socket, so the drop "+
			"says nothing about liveness: %v", err)
	default:
	}
	// The gap still open counts too: a process starved right now has not
	// recorded that gap between two beats yet.
	gap := time.Duration(b.longestGap.Load())
	if open := time.Since(time.Unix(0, b.lastBeat.Load())); open > gap {
		gap = open
	}
	if gap > livenessWindowUnderBeats {
		machineloadtest.Skip(t, "this process went %v without getting a beat out — longer than the %v "+
			"window it is asking the server to honour — so the drop is unattributable",
			gap.Round(time.Millisecond), livenessWindowUnderBeats)
	}
	t.Fatalf("%s (longest gap between beats %v, well inside the %v window)",
		verdict, gap.Round(time.Millisecond), livenessWindowUnderBeats)
}

// TestEngineSocket_MuteEngineIsDetected is the reproduction. An engine that
// registers and then stops participating — while its socket remains open and
// answers control frames — must stop counting as a connected engine, so the
// worker stops driving tools into it and a turn fails honestly with
// engine-not-available instead of blaming each tool in turn.
func TestEngineSocket_MuteEngineIsDetected(t *testing.T) {
	s, ts := newEngineSocketServer(t)
	conn := dialEngine(t, ts)

	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("engine never registered — the mute case cannot be exercised")
	}

	freezeRealm(conn)

	if !waitUntil(muteDetectionBudget, func() bool { return !s.IsEngineConnected() }) {
		t.Fatalf("a mute engine stayed registered for %v: the socket is open and "+
			"answering pings, but nothing above the transport has spoken. The "+
			"worker keeps dispatching tool-commands into it and escalates every "+
			"tool to \"the tool engine never handled this command\" until restart",
			muteDetectionBudget)
	}
}

// TestEngineSocket_SilentEngineIsEvicted: noticing is not enough. The worker
// gates every tool-command dispatch on the engine callback still being
// registered, and that registration is only dropped when the socket closes — so
// a wedged engine must have its socket closed, or the worker goes on commanding
// a corpse. Eviction is also the cheap repair: a live realm behind a wedged link
// reconnects within a second.
func TestEngineSocket_SilentEngineIsEvicted(t *testing.T) {
	s, ts := newEngineSocketServer(t)
	conn := dialEngine(t, ts)

	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("engine never registered")
	}
	freezeRealm(conn)

	// Let the liveness window lapse, then run one supervision tick.
	time.Sleep(400 * time.Millisecond)
	s.engine.supervise()

	if !waitUntil(muteDetectionBudget, func() bool { return s.engine.client() == nil }) {
		t.Fatal("a silent engine kept its socket: the worker would still see an " +
			"engine attached and keep dispatching tool-commands into it")
	}

	// And the slot is reusable: a fresh engine takes over cleanly.
	dialEngine(t, ts)
	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("a replacement engine could not register after an eviction")
	}
}

// TestEngineSocket_ToolExecutionReportsDoNotProveLiveness. The tool-execution
// report is emitted by a timer whose only precondition is that the engine's
// executing set is non-empty, so a tool that claimed `running` and then hung
// keeps it arriving for as long as the wedge lasts. If that stamped liveness,
// the one message guaranteed to keep flowing during a wedge would be the one
// vouching hardest for the engine. Liveness has to mean the realm is getting
// somewhere, and only the heartbeat says that.
func TestEngineSocket_ToolExecutionReportsDoNotProveLiveness(t *testing.T) {
	s, ts := newEngineSocketServer(t)
	conn := dialEngine(t, ts)

	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("engine never registered")
	}
	freezeRealm(conn)

	// A wedged engine that still reports its stuck executing set, and nothing else.
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		tick := time.NewTicker(50 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				if err := conn.WriteJSON(map[string]any{
					"type":           "worker-message",
					"conversationId": "conv-wedged",
					"workerMsgType":  "tool-execution-report",
					"payload":        map[string]any{"seq": 1, "executing": []any{}},
				}); err != nil {
					return
				}
			}
		}
	}()

	if !waitUntil(muteDetectionBudget, func() bool { return !s.IsEngineConnected() }) {
		t.Fatal("tool-execution reports kept a wedged engine registered: a tool " +
			"hung inside execute() emits these forever, so accepting them as " +
			"liveness makes the wedge invisible for as long as it lasts")
	}
}

// TestEngineSocket_OtherWorkerMessagesStillProveLiveness is the guard against
// over-correcting: the exemption is one message type, not the whole
// worker-message envelope. An engine doing real work down that channel must
// still count as alive.
func TestEngineSocket_OtherWorkerMessagesStillProveLiveness(t *testing.T) {
	s, ts := newEngineSocketServer(t)
	s.setEngineLivenessWindow(livenessWindowUnderBeats)
	conn := dialEngine(t, ts)

	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("engine never registered")
	}
	freezeRealm(conn)

	beats := beatEngine(t, conn, map[string]any{
		"type":           "worker-message",
		"conversationId": "conv-busy",
		"workerMsgType":  "engine-trace",
		"payload":        map[string]any{"event": "execute-start"},
	})

	if waitUntil(muteDetectionBudget, func() bool { return !s.IsEngineConnected() }) {
		beats.blameTheDrop(t, "an engine tracing real tool activity was dropped as silent")
	}
}

// TestWSClient_CloseIsSafeAgainstConcurrentSenders. Evicting a wedged engine
// means closing a client from a goroutine that does not own it, while broadcasts
// may be sending to that same client. Shutdown must therefore be signalled
// without closing the channel senders are writing to — otherwise every racing
// send is a send-on-closed-channel panic, and the client's own writes race the
// closer. Run under -race, this pins that.
func TestWSClient_CloseIsSafeAgainstConcurrentSenders(t *testing.T) {
	c := testWSClient("client-close-race")

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				c.Send(map[string]string{"type": "noise"})
			}
		}()
	}
	// Close from yet another goroutine, part-way through the traffic.
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(time.Millisecond)
		c.Close()
		c.Close() // idempotent
	}()
	wg.Wait()

	if c.Send(map[string]string{"type": "after-close"}) {
		t.Fatal("a closed client accepted a send")
	}
}

// TestEngineSupervisor_EscalatesToRecovery: eviction only repairs a broken link.
// When the realm itself is gone, nothing reconnects, and the supervisor must
// escalate to the recovery hook that reloads the engine host.
func TestEngineSupervisor_EscalatesToRecovery(t *testing.T) {
	s := newTestServerState(t)

	recovered := make(chan struct{}, maxEngineRecoveries+2)
	s.SetEngineRecovery(func() { recovered <- struct{}{} })

	// An engine we evicted, whose reconnect grace has long since lapsed.
	s.engine.evictedAt.Store(time.Now().Add(-2 * engineReconnectGrace).UnixNano())
	s.engine.supervise()

	select {
	case <-recovered:
	default:
		t.Fatal("an evicted engine that never came back must escalate to recovery")
	}

	// And it gives up rather than reloading forever.
	for i := 0; i < maxEngineRecoveries+2; i++ {
		s.engine.evictedAt.Store(time.Now().Add(-2 * engineReconnectGrace).UnixNano())
		s.engine.supervise()
	}
	if got := len(recovered); got > maxEngineRecoveries {
		t.Fatalf("recovery must stop after %d attempts, fired %d more times",
			maxEngineRecoveries, got)
	}
}

// TestEngineSupervisor_RetriesARecoveryThatBringsNothingBack: a reload is not a
// cure, only an attempt. When the reloaded engine never connects, the next
// grace must bring the next attempt, up to the cap, and then a line saying it
// gave up — not silence for the rest of the session with no engine.
func TestEngineSupervisor_RetriesARecoveryThatBringsNothingBack(t *testing.T) {
	s := newTestServerState(t)

	recovered := make(chan struct{}, maxEngineRecoveries+2)
	s.SetEngineRecovery(func() { recovered <- struct{}{} })

	at := time.Now()
	s.engine.evictedAt.Store(at.UnixNano())
	for i := 1; i <= maxEngineRecoveries+2; i++ {
		// Nothing ever reconnects: each step is one more grace with no engine.
		s.engine.superviseAt(at.Add(time.Duration(i) * (engineReconnectGrace + time.Second)))
	}

	if got := len(recovered); got != maxEngineRecoveries {
		t.Fatalf("an engine that never came back was reloaded %d time(s); want %d — "+
			"each reload that brings nothing back must be followed by another, up to the cap",
			got, maxEngineRecoveries)
	}
}

// TestEngineSupervisor_WaitsOutAReloadThatIsGettingSomewhere: a reload's boot
// is as long as the machine is slow, so the grace before the next reload runs
// from the reloaded engine's last step, not from the reload. Counted from the
// reload, a slow core has each reload cut off the boot of the one before, and
// the engine never returns.
func TestEngineSupervisor_WaitsOutAReloadThatIsGettingSomewhere(t *testing.T) {
	s := newTestServerState(t)

	recovered := make(chan struct{}, maxEngineRecoveries+2)
	s.SetEngineRecovery(func() { recovered <- struct{}{} })

	now := time.Now()
	// Reloaded longer than a grace ago, and the reloaded page is still booting:
	// a first fetch, then one more step just now.
	s.engine.evictedAt.Store(now.Add(-engineReconnectGrace - 5*time.Second).UnixNano())
	s.engine.notePage()
	s.engine.noteFetch("/worker-module/a.js")
	s.engine.superviseAt(now)
	if got := len(recovered); got != 0 {
		t.Fatalf("reloaded a booting engine %d time(s); a reload that is still getting further must be waited out", got)
	}

	// A boot that stops getting anywhere is reloaded after a grace.
	s.engine.superviseAt(time.Now().Add(engineReconnectGrace + time.Second))
	if got := len(recovered); got != 1 {
		t.Fatalf("a boot stalled for a whole grace was reloaded %d time(s); want 1", got)
	}
}

// fakeTier stands in for the engine's scheduling-tier clock, so a test can lay
// out how much of a stretch the tier was run in.
type fakeTier struct{ served atomic.Int64 }

func (f *fakeTier) advance(d time.Duration) { f.served.Add(int64(d)) }
func (f *fakeTier) read() time.Duration     { return time.Duration(f.served.Load()) }

// A hidden engine page runs at the darwin background tier, which a saturated Mac
// barely runs at all. An engine that was not given the chance to speak has not
// been silent: evicting it and then reloading it is what threw away the realm
// holding a running tool's in-flight state, so the reloaded engine ran that
// tool's command a second time.

// TestEngineSupervisor_StarvedEngineIsNotEvicted: a minute in which the
// engine's tier was run for a tenth of a second a tick is not a minute of
// silence. The same silence on a tier that IS being run still evicts.
func TestEngineSupervisor_StarvedEngineIsNotEvicted(t *testing.T) {
	s, ts := newEngineSocketServer(t)
	s.setEngineLivenessWindow(engineLivenessWindow)
	tier := &fakeTier{}
	s.engine.setTier(tier.read)
	conn := dialEngine(t, ts)
	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("engine never registered")
	}
	freezeRealm(conn)

	start := time.Now()
	tick := 0
	step := func(served time.Duration) {
		tick++
		tier.advance(served)
		s.engine.superviseAt(start.Add(time.Duration(tick) * engineHeartbeatInterval))
	}
	for tick < 12 {
		step(100 * time.Millisecond)
	}
	if s.engine.evictedAt.Load() != 0 {
		t.Fatalf("evicted an engine after %v in which its scheduling tier was run for %v: "+
			"it had no chance to speak, so its silence is not evidence that it is dead",
			time.Duration(tick)*engineHeartbeatInterval, tier.read())
	}

	// The tier is run again and the realm still says nothing: that is silence.
	for tick < 24 && s.engine.evictedAt.Load() == 0 {
		step(engineHeartbeatInterval)
	}
	if s.engine.evictedAt.Load() == 0 {
		t.Fatalf("an engine silent for %v of its tier being run was never evicted",
			tier.read())
	}
}

// TestEngineSupervisor_WaitsForAStarvedEngineToReconnect: the reload is the
// step that destroys a realm, so the grace an evicted engine gets to come back
// on its own is counted the same way. A realm that is merely starved reconnects
// once it is run; reloading it first throws away every tool it was running.
func TestEngineSupervisor_WaitsForAStarvedEngineToReconnect(t *testing.T) {
	s := newTestServerState(t)
	tier := &fakeTier{}
	s.engine.setTier(tier.read)
	recovered := make(chan struct{}, maxEngineRecoveries+1)
	s.SetEngineRecovery(func() { recovered <- struct{}{} })

	at := time.Now()
	s.engine.evictedAt.Store(at.UnixNano())
	tick := 0
	step := func(served time.Duration) {
		tick++
		tier.advance(served)
		s.engine.superviseAt(at.Add(time.Duration(tick) * engineHeartbeatInterval))
	}
	for tick < 12 {
		step(100 * time.Millisecond)
	}
	if got := len(recovered); got != 0 {
		t.Fatalf("reloaded an evicted engine %d time(s) in %v in which its tier was run for %v: "+
			"a starved realm reconnects once it is run, and the reload throws away its running tools",
			got, time.Duration(tick)*engineHeartbeatInterval, tier.read())
	}

	// Run again and still not back: the realm is gone, so it is reloaded.
	for tick < 24 && len(recovered) == 0 {
		step(engineHeartbeatInterval)
	}
	if got := len(recovered); got != 1 {
		t.Fatalf("an evicted engine that stayed away for %v of its tier being run was reloaded %d time(s); want 1",
			tier.read(), got)
	}
}

// TestEngineSupervisor_IgnoresAnEngineItNeverEvicted: an engine that has simply
// never connected belongs to startEngineHost's boot check, and a disconnect
// during shutdown belongs to nobody. The supervisor must only chase engines it
// killed itself, or it would fight both.
func TestEngineSupervisor_IgnoresAnEngineItNeverEvicted(t *testing.T) {
	s := newTestServerState(t)

	fired := make(chan struct{}, 1)
	s.SetEngineRecovery(func() { fired <- struct{}{} })

	s.engine.supervise() // no engine, no eviction on record

	select {
	case <-fired:
		t.Fatal("supervisor tried to recover an engine it never evicted")
	default:
	}
}

// TestEngineSocket_LiveEngineStaysConnected is the other half of the contract:
// whatever proves liveness must be satisfied by an engine that is merely idle.
// A user who reads for ten minutes without sending anything must not have their
// engine torn down underneath them.
//
// It beats through an engineBeater, so a run that starved its own beats for
// longer than the window says so rather than blaming the server.
func TestEngineSocket_LiveEngineStaysConnected(t *testing.T) {
	s, ts := newEngineSocketServer(t)
	s.setEngineLivenessWindow(livenessWindowUnderBeats)
	conn := dialEngine(t, ts)

	if !waitUntil(muteDetectionBudget, s.IsEngineConnected) {
		t.Fatal("engine never registered")
	}

	// A live realm: drains its socket AND keeps proving it is running.
	freezeRealm(conn)
	beats := beatEngine(t, conn, map[string]string{"type": "engine-heartbeat"})

	if waitUntil(muteDetectionBudget, func() bool { return !s.IsEngineConnected() }) {
		beats.blameTheDrop(t, "a live engine was dropped: liveness must be satisfied "+
			"by an idle but running realm, not by user traffic")
	}
}

// A reconnect loop is the failure the escalation ladder above cannot see. The
// ladder advances only through evictSilent — an engine whose socket
// stayed open while its realm went quiet — so an engine that dies loudly and
// comes straight back never touches it. That is precisely the shape a message
// the client refuses produces: the connection dies, the client reconnects, the
// server sends the same message again, and the log fills with transport errors
// while nothing says the pattern is a loop.

// TestAReconnectLoopIsReportedOnce covers the counting itself: the loop is
// named the moment it stops being plausible recovery, and then stays quiet, so
// the report does not become part of the flood it exists to explain.
func TestAReconnectLoopIsReportedOnce(t *testing.T) {
	s := newTestServerState(t)
	at := time.Now()

	// Reconnects a second apart, as the client's settled backoff produces.
	for i := 0; i < maxEngineAttachesPerWindow; i++ {
		if s.engine.noteAttachedAt(at.Add(time.Duration(i) * time.Second)) {
			t.Fatalf("connection %d was called a loop; that many is still ordinary recovery", i+1)
		}
	}

	tripped := at.Add(time.Duration(maxEngineAttachesPerWindow) * time.Second)
	if !s.engine.noteAttachedAt(tripped) {
		t.Fatalf("connection %d was not reported; %d in %v is a loop",
			maxEngineAttachesPerWindow+1, maxEngineAttachesPerWindow+1, engineFlapWindow)
	}
	for i := 1; i <= 5; i++ {
		if s.engine.noteAttachedAt(tripped.Add(time.Duration(i) * time.Second)) {
			t.Fatalf("the loop was reported again %ds later; one line per episode, or the report joins the noise", i)
		}
	}
}

// TestAnEngineThatKeepsItsConnectionIsNotALoop is the other half: a session
// that reconnects occasionally over a long run — a suspended laptop, a link
// blip, a deliberate eviction and recovery — must never be called a loop, or
// the line means nothing when a real one arrives.
func TestAnEngineThatKeepsItsConnectionIsNotALoop(t *testing.T) {
	s := newTestServerState(t)
	at := time.Now()

	for i := 0; i < 20; i++ {
		when := at.Add(time.Duration(i) * (engineFlapWindow / 2))
		if s.engine.noteAttachedAt(when) {
			t.Fatalf("a reconnect every %v was reported as a loop at connection %d",
				engineFlapWindow/2, i+1)
		}
	}
}

// TestTheLoopReportRearmsOnceItSettles keeps the latch from silencing the rest
// of the session: an engine that loops, recovers, and loops again later is two
// episodes and deserves two lines.
func TestTheLoopReportRearmsOnceItSettles(t *testing.T) {
	s := newTestServerState(t)
	at := time.Now()

	trip := func(from time.Time) bool {
		reported := false
		for i := 0; i <= maxEngineAttachesPerWindow; i++ {
			if s.engine.noteAttachedAt(from.Add(time.Duration(i) * time.Second)) {
				reported = true
			}
		}
		return reported
	}

	if !trip(at) {
		t.Fatal("the first loop was not reported")
	}
	// Nothing for a full window: the history ages out and the latch re-arms.
	settled := at.Add(engineFlapWindow * 2)
	if s.engine.noteAttachedAt(settled) {
		t.Fatal("a lone reconnect after a quiet window was reported as a loop")
	}
	if !trip(settled.Add(time.Second)) {
		t.Fatal("a second loop later in the session went unreported; the latch never re-armed")
	}
}

// setEngineLivenessWindow shortens the staleness window so tests need not wait
// out the production one. Test-only seam.
func (s *Server) setEngineLivenessWindow(d time.Duration) {
	s.engine.livenessWindowNs.Store(int64(d))
}
