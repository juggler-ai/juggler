//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// The activity feed is worked out by comparing one look at a conversation with
// the last: every transition comes out once, in an order a listener can play.

var activityT0 = time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

// activityScene builds observations for a test.
type activityScene struct {
	threads map[string]activityThreadObs
	tools   map[string]activityToolObs
}

func newActivityScene() *activityScene {
	return &activityScene{threads: map[string]activityThreadObs{}, tools: map[string]activityToolObs{}}
}

func (s *activityScene) thread(id string, o activityThreadObs) *activityScene {
	s.threads[id] = o
	return s
}

func (s *activityScene) tool(id string, o activityToolObs) *activityScene {
	s.tools[id] = o
	return s
}

func (s *activityScene) drop(id string) *activityScene {
	delete(s.tools, id)
	return s
}

// obs is a copy of the scene, as an observation the tracker may keep.
func (s *activityScene) obs() activityObservation {
	o := activityObservation{threads: map[string]activityThreadObs{}, tools: map[string]activityToolObs{}}
	for k, v := range s.threads {
		o.threads[k] = v
	}
	for k, v := range s.tools {
		o.tools[k] = v
	}
	return o
}

// summary is each delta as one short line, for comparing whole sequences.
func activitySummary(deltas []ActivityDelta) []string {
	out := make([]string, 0, len(deltas))
	for _, d := range deltas {
		parts := []string{d.E}
		if d.Thread != "" {
			parts = append(parts, "@"+d.Thread)
		}
		for _, kv := range [][2]string{{"v", d.V}, {"id", d.ID}, {"tool", d.Tool}, {"kind", d.Kind}, {"result", d.Result}, {"parent", d.Parent}} {
			if kv[1] != "" {
				parts = append(parts, kv[0]+"="+kv[1])
			}
		}
		if d.Fail {
			parts = append(parts, "fail")
		}
		if d.Cancelled {
			parts = append(parts, "cancelled")
		}
		out = append(out, strings.Join(parts, " "))
	}
	return out
}

func wantActivity(t *testing.T, step string, got []ActivityDelta, want ...string) {
	t.Helper()
	g := activitySummary(got)
	if strings.Join(g, "\n") != strings.Join(want, "\n") {
		t.Fatalf("%s:\n got  %q\n want %q", step, g, want)
	}
}

func TestActivityDeriveSeedIsStateWithoutHistory(t *testing.T) {
	var k activityTracker
	s := newActivityScene().
		thread("", activityThreadObs{status: statusProcessingTools}).
		tool("tu-old", activityToolObs{name: "read", state: StateCompleted}).
		tool("tu-build", activityToolObs{name: "bash", sig: "s1", state: StateRunning}).
		tool("tu-ask", activityToolObs{name: "bash", state: StatePending})
	got, seed := k.observe("c1", s.obs(), activityT0)
	if !seed {
		t.Fatal("the first observation should be a seed")
	}
	wantActivity(t, "seed", got,
		"phase v=tools",
		"waiting id=tu-ask kind=approval",
		"tool.start id=tu-build tool=bash",
	)
	for _, d := range got {
		if d.Conv != "c1" || d.T != activityT0.UnixMilli() {
			t.Fatalf("delta %+v: want conv c1 at %d", d, activityT0.UnixMilli())
		}
	}
	got, seed = k.observe("c1", s.obs(), activityT0.Add(time.Second))
	if seed || len(got) != 0 {
		t.Fatalf("an unchanged second look: seed=%v deltas=%q, want none", seed, activitySummary(got))
	}
}

func TestActivityDerivePhasesComeOutOnceAndEndInATurn(t *testing.T) {
	var k activityTracker
	s := newActivityScene()
	at := activityT0
	step := func(name string, want ...string) {
		t.Helper()
		at = at.Add(300 * time.Millisecond)
		got, _ := k.observe("c1", s.obs(), at)
		wantActivity(t, name, got, want...)
	}
	step("idle seed")
	s.thread("", activityThreadObs{status: statusPreparing})
	step("preparing", "phase v=preparing")
	step("unchanged")
	s.thread("", activityThreadObs{status: statusStreaming, thinking: true})
	step("thinking", "phase v=thinking")
	s.thread("", activityThreadObs{status: statusStreaming})
	step("writing", "phase v=streaming")
	s.thread("", activityThreadObs{status: statusCompacting})
	step("compacting", "phase v=compacting")
	s.thread("", activityThreadObs{status: statusIdle})
	step("rest", "turn result=done")
	delete(s.threads, "")
	step("entry gone")
}

// A turn quick enough to start and come to rest between two looks is never
// seen running, but the root's turn count still says it happened.
func TestActivityDeriveTurnBetweenTwoLooks(t *testing.T) {
	var k activityTracker
	s := newActivityScene().thread("", activityThreadObs{turns: 3})
	at := activityT0
	step := func(name string, want ...string) {
		t.Helper()
		at = at.Add(300 * time.Millisecond)
		got, _ := k.observe("c1", s.obs(), at)
		wantActivity(t, name, got, want...)
	}
	step("seed at rest after three turns")
	s.thread("", activityThreadObs{turns: 4})
	step("a fourth turn came and went unseen", "turn result=done")
	s.thread("", activityThreadObs{turns: 5, lastError: true})
	step("so did a fifth, which failed", "turn result=failed")
	s.thread("", activityThreadObs{turns: 6, outcome: activityOutcomePaused})
	step("a pause is no turn's end")
	s.thread("", activityThreadObs{status: statusStreaming, turns: 7})
	step("one ended unseen and the next is under way", "turn result=done", "phase v=streaming")
	s.thread("", activityThreadObs{status: statusIdle, turns: 7})
	step("the seen turn rests before its count moves", "turn result=done")
	s.thread("", activityThreadObs{status: statusIdle, turns: 8})
	step("its count moving later is no second turn")
	s.thread("", activityThreadObs{status: statusStreaming, turns: 8})
	step("another turn starts", "phase v=streaming")
	s.thread("", activityThreadObs{status: statusIdle, turns: 9})
	step("and ends with its count in the same look, once", "turn result=done")
	s.thread("", activityThreadObs{status: statusIdle, turns: 10})
	step("one more, unseen", "turn result=done")
}

func TestActivityDeriveToolLifecycle(t *testing.T) {
	var k activityTracker
	s := newActivityScene().thread("", activityThreadObs{status: statusProcessingTools})
	at := activityT0
	step := func(name string, want ...string) {
		t.Helper()
		at = at.Add(300 * time.Millisecond)
		got, _ := k.observe("c1", s.obs(), at)
		wantActivity(t, name, got, want...)
	}
	step("seed", "phase v=tools")
	s.tool("a", activityToolObs{name: "bash", sig: "sa", state: StateUnevaluated})
	step("unevaluated is not running yet")
	s.tool("a", activityToolObs{name: "bash", sig: "sa", state: StateApproved})
	step("approved is not running yet")
	s.tool("a", activityToolObs{name: "bash", sig: "sa", state: StateRunning})
	step("running", "tool.start id=a tool=bash")
	s.tool("b", activityToolObs{name: "read", state: StateRunning})
	step("a sibling starts", "tool.start id=b tool=read")
	s.tool("a", activityToolObs{name: "bash", sig: "sa", state: StateCompleted, isError: true})
	step("a fails; b keeps running", "tool.end id=a tool=bash fail")
	s.tool("b", activityToolObs{name: "read", state: StateCancelled, cancelled: true})
	step("b is cancelled", "tool.end id=b tool=read cancelled")
	s.tool("c", activityToolObs{name: "memory", state: StateCompleted})
	step("a call first seen finished", "tool.start id=c tool=memory", "tool.end id=c tool=memory")
	s.drop("a").drop("b").drop("c")
	step("finished calls leave the look")
	s.tool("d", activityToolObs{name: "grep", state: StateRunning})
	step("d runs", "tool.start id=d tool=grep")
	s.drop("d")
	step("a running call deleted from the doc ends, cancelled", "tool.end id=d tool=grep cancelled")

	got, _ := k.observe("c1", newActivityScene().thread("", activityThreadObs{status: statusProcessingTools}).
		tool("e", activityToolObs{name: "bash", sig: "se", state: StateRunning}).obs(), at.Add(time.Second))
	if len(got) != 1 || got[0].Sig != "se" {
		t.Fatalf("tool.start should carry the call's signature: %+v", got)
	}
}

func TestActivityDeriveWaits(t *testing.T) {
	var k activityTracker
	s := newActivityScene().thread("", activityThreadObs{status: statusProcessingTools})
	at := activityT0
	step := func(name string, want ...string) {
		t.Helper()
		at = at.Add(300 * time.Millisecond)
		got, _ := k.observe("c1", s.obs(), at)
		wantActivity(t, name, got, want...)
	}
	step("seed", "phase v=tools")
	s.tool("q", activityToolObs{name: askUserQuestionTool, state: StatePending})
	step("a question", "waiting id=q kind=question")
	s.tool("q", activityToolObs{name: askUserQuestionTool, state: StateApproved})
	step("answered", "waiting.clear id=q")
	s.tool("q", activityToolObs{name: askUserQuestionTool, state: StateCompleted})
	step("the answer is returned", "tool.start id=q tool=AskUserQuestion", "tool.end id=q tool=AskUserQuestion")
	s.tool("x", activityToolObs{name: "bash", state: StatePending})
	step("an approval", "waiting id=x kind=approval")
	s.tool("x", activityToolObs{name: "bash", state: StateCancelled, cancelled: true})
	step("denied: the wait clears and nothing ran", "waiting.clear id=x")
	s.tool("y", activityToolObs{name: "bash", state: StatePending})
	step("another approval", "waiting id=y kind=approval")
	s.drop("y")
	step("deleted while pending", "waiting.clear id=y")
}

// A call a strategy is still reviewing waits on the reviewer, not the user —
// as the viewer's hasUnattendedPendingApprovalInTree has it.
func TestActivityDeriveWaitUnderReviewWaitsForTheReview(t *testing.T) {
	var k activityTracker
	s := newActivityScene().thread("", activityThreadObs{status: statusProcessingTools}).
		tool("r", activityToolObs{name: "bash", state: StatePending, reviewing: true})
	at := activityT0
	step := func(name string, want ...string) {
		t.Helper()
		at = at.Add(300 * time.Millisecond)
		got, _ := k.observe("c1", s.obs(), at)
		wantActivity(t, name, got, want...)
	}
	step("seed: a call under review", "phase v=tools")
	s.tool("r", activityToolObs{name: "bash", state: StatePending})
	step("the review leaves it parked", "waiting id=r kind=approval")
	s.tool("r", activityToolObs{name: "bash", state: StatePending, reviewing: true})
	step("reviewed again", "waiting.clear id=r")
	s.tool("r", activityToolObs{name: "bash", state: StateApproved})
	step("the reviewer approves it")
	s.tool("s", activityToolObs{name: "bash", state: StatePending, reviewing: true})
	step("another call under review")
	s.tool("s", activityToolObs{name: "bash", state: StateCancelled, cancelled: true})
	step("the reviewer denies it: no wait came or went")
}

func TestActivityDeriveRetryCarriesItsKnownBackoff(t *testing.T) {
	var k activityTracker
	s := newActivityScene().thread("", activityThreadObs{status: statusStreaming})
	k.observe("c1", s.obs(), activityT0)
	now := activityT0.Add(time.Second)
	s.thread("", activityThreadObs{status: statusRetrying, retryUntil: now.Add(5 * time.Second).UnixMilli()})
	got, _ := k.observe("c1", s.obs(), now)
	wantActivity(t, "retry", got, "retry")
	if got[0].Backoff != 5 {
		t.Fatalf("backoff = %v, want 5", got[0].Backoff)
	}
	got, _ = k.observe("c1", newActivityScene().thread("", activityThreadObs{status: statusStreaming}).obs(), now.Add(6*time.Second))
	wantActivity(t, "content after the retry", got, "phase v=streaming")
}

func TestActivityDeriveTurnResults(t *testing.T) {
	for _, tc := range []struct {
		name string
		end  activityThreadObs
		want []string
	}{
		{"rest", activityThreadObs{status: statusIdle}, []string{"turn result=done"}},
		{"error item", activityThreadObs{status: statusIdle, lastError: true}, []string{"turn result=failed"}},
		{"validation error", activityThreadObs{status: statusValidationError}, []string{"turn result=failed"}},
		{"cancelled", activityThreadObs{status: statusIdle, outcome: activityOutcomeCancelled}, []string{"turn result=cancelled"}},
		{"paused", activityThreadObs{status: statusIdle, outcome: activityOutcomePaused}, []string{"phase v=idle"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var k activityTracker
			k.observe("c1", newActivityScene().thread("", activityThreadObs{status: statusStreaming}).obs(), activityT0)
			got, _ := k.observe("c1", newActivityScene().thread("", tc.end).obs(), activityT0.Add(time.Second))
			wantActivity(t, tc.name, got, tc.want...)
		})
	}
}

func TestActivityDeriveSubThreadsAreDesksWithParents(t *testing.T) {
	var k activityTracker
	s := newActivityScene().thread("", activityThreadObs{status: statusProcessingTools}).
		tool("spawn", activityToolObs{name: "create_thread", state: StateRunning})
	at := activityT0
	step := func(name string, want ...string) {
		t.Helper()
		at = at.Add(300 * time.Millisecond)
		got, _ := k.observe("c1", s.obs(), at)
		wantActivity(t, name, got, want...)
	}
	step("seed", "phase v=tools", "tool.start id=spawn tool=create_thread")
	s.thread("t1", activityThreadObs{status: statusIdle})
	step("a thread at rest is no desk")
	s.thread("t1", activityThreadObs{status: statusPreparing})
	step("the child goes live", "thread.start @t1", "phase @t1 v=preparing")
	s.thread("t2", activityThreadObs{parent: "t1", status: statusStreaming})
	step("a grandchild", "thread.start @t2 parent=t1", "phase @t2 v=streaming")
	s.thread("t2", activityThreadObs{parent: "t1", status: statusIdle, runStatus: runStatusError})
	step("the grandchild fails", "turn @t2 result=failed", "thread.end @t2")
	s.thread("t3", activityThreadObs{parent: "t1", status: statusStreaming})
	s.tool("g", activityToolObs{thread: "t3", name: "grep", state: StateRunning})
	step("a call in a new grandchild", "thread.start @t3 parent=t1", "phase @t3 v=streaming", "tool.start @t3 id=g tool=grep")
	s.tool("g", activityToolObs{thread: "t3", name: "grep", state: StateCompleted})
	s.thread("t3", activityThreadObs{parent: "t1", status: statusIdle, runStatus: runStatusCancelled})
	step("its call ends before its turn", "tool.end @t3 id=g tool=grep", "turn @t3 result=cancelled", "thread.end @t3")
	s.thread("t1", activityThreadObs{status: statusIdle, runStatus: runStatusRest})
	s.tool("spawn", activityToolObs{name: "create_thread", state: StateCompleted})
	step("the child rests", "tool.end id=spawn tool=create_thread", "turn @t1 result=done", "thread.end @t1")
}

func TestActivityDeriveFlowIsCappedAndRefreshedWhileTokensGrow(t *testing.T) {
	var k activityTracker
	tokens := 0
	at := activityT0
	look := func(dt time.Duration, add int) []ActivityDelta {
		at = at.Add(dt)
		tokens += add
		got, _ := k.observe("c1", newActivityScene().thread("", activityThreadObs{status: statusStreaming, outputTokens: tokens}).obs(), at)
		var flows []ActivityDelta
		for _, d := range got {
			if d.E == "flow" {
				flows = append(flows, d)
			}
		}
		return flows
	}
	look(0, 0)
	if f := look(250*time.Millisecond, 25); len(f) != 1 || f[0].TPS != 100 {
		t.Fatalf("first growth: flows %+v, want one at 100 tok/s", f)
	}
	if f := look(100*time.Millisecond, 10); len(f) != 0 {
		t.Fatalf("within 250ms of the last: flows %+v, want none", f)
	}
	n := 0
	for range 11 {
		n += len(look(250*time.Millisecond, 25))
	}
	if n != 0 {
		t.Fatalf("a steady rate under 3s: %d flows, want none", n)
	}
	if f := look(500*time.Millisecond, 50); len(f) != 1 {
		t.Fatalf("a steady rate after 3s: flows %+v, want a refresh", f)
	}
	if f := look(250*time.Millisecond, 60); len(f) != 1 || f[0].TPS <= 110 {
		t.Fatalf("the rate jumps: flows %+v, want one above 110 tok/s", f)
	}
	for range 20 {
		if f := look(250*time.Millisecond, 0); len(f) != 0 {
			t.Fatalf("no tokens: flows %+v, want none, so a silent stream can stall", f)
		}
	}
}

func TestActivitySignature(t *testing.T) {
	a := activitySignature("bash", json.RawMessage(`{"command":"go test ./...","timeout":600000}`))
	b := activitySignature("bash", json.RawMessage(`{ "timeout": 600000, "command": "  go test ./...  " }`))
	c := activitySignature("bash", json.RawMessage(`{"command":"go vet ./...","timeout":600000}`))
	d := activitySignature("read", json.RawMessage(`{"command":"go test ./...","timeout":600000}`))
	if a == "" || a != b {
		t.Fatalf("the same call, spelt differently: %q vs %q, want equal and non-empty", a, b)
	}
	if a == c || a == d {
		t.Fatalf("different calls share a signature: %q %q %q", a, c, d)
	}
	if strings.Contains(a, "test") || len(a) > 16 {
		t.Fatalf("signature %q should be short and opaque", a)
	}
}
