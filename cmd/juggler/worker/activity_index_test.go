//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"juggler/internal/attention"
)

// The activity index keeps every project's activity as it stands, so a
// listener arriving late is told the state without its history, and passes
// each batch of deltas on, in order, only while someone listens.

const activityProj = "/proj"

func ad(conv, thread, e string, t time.Time, fill func(*ActivityDelta)) ActivityDelta {
	d := ActivityDelta{T: t.UnixMilli(), Conv: conv, Thread: thread, E: e}
	if fill != nil {
		fill(&d)
	}
	return d
}

func frameSink(t *testing.T, x *activityIndex) <-chan ActivityFrame {
	t.Helper()
	ch := make(chan ActivityFrame, 64)
	x.setSink(func(project string, f ActivityFrame) {
		if project != activityProj {
			t.Errorf("frame for %q, want %q", project, activityProj)
		}
		ch <- f
	})
	return ch
}

func nextFrame(t *testing.T, ch <-chan ActivityFrame) ActivityFrame {
	t.Helper()
	select {
	case f := <-ch:
		return f
	case <-time.After(10 * time.Second):
		t.Fatal("no frame arrived")
		return ActivityFrame{}
	}
}

func TestActivityIndexPublishesInOrderOnlyWhileListened(t *testing.T) {
	x := newActivityIndex()
	ch := frameSink(t, x)
	x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "phase", activityT0, func(d *ActivityDelta) { d.V = "preparing" })}, false)
	x.setListening(activityProj, true)
	x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "phase", activityT0, func(d *ActivityDelta) { d.V = "streaming" })}, true)
	x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "turn", activityT0, func(d *ActivityDelta) { d.Result = "done" })}, false)

	first, second := nextFrame(t, ch), nextFrame(t, ch)
	if len(first.Events) != 1 || first.Events[0].V != "streaming" {
		t.Fatalf("first frame heard = %+v, want the streaming phase: nothing is kept for a listener who was not there", first)
	}
	if !first.Seed || second.Seed {
		t.Fatalf("seed flags = %v, %v; want the seed batch marked and the next not", first.Seed, second.Seed)
	}
	if first.Rev != 2 || second.Rev != 3 {
		t.Fatalf("revs = %d, %d; want 2, 3 (every batch moves the revision, heard or not)", first.Rev, second.Rev)
	}
	if first.Epoch == "" || first.Epoch != second.Epoch {
		t.Fatalf("epochs = %q, %q; want one non-empty epoch", first.Epoch, second.Epoch)
	}

	x.setListening(activityProj, false)
	x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "phase", activityT0, func(d *ActivityDelta) { d.V = "preparing" })}, false)
	x.setListening(activityProj, true)
	x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "phase", activityT0, func(d *ActivityDelta) { d.V = "thinking" })}, false)
	if f := nextFrame(t, ch); f.Rev != 5 || f.Events[0].V != "thinking" {
		t.Fatalf("after a gap in listening: %+v, want rev 5 thinking", f)
	}
}

func TestActivityIndexSnapshotIsTheStateWithItsTimes(t *testing.T) {
	x := newActivityIndex()
	long := activityT0.Add(-10 * time.Minute)
	now := activityT0
	x.publish(activityProj, "c1", []ActivityDelta{
		ad("c1", "", "phase", long, func(d *ActivityDelta) { d.V = "tools" }),
		ad("c1", "", "tool.start", long, func(d *ActivityDelta) { d.ID, d.Tool, d.Sig = "build", "bash", "s1" }),
		ad("c1", "", "tool.start", long, func(d *ActivityDelta) { d.ID, d.Tool = "quick", "read" }),
	}, false)
	x.publish(activityProj, "c1", []ActivityDelta{
		ad("c1", "", "tool.end", now, func(d *ActivityDelta) { d.ID, d.Tool = "quick", "read" }),
		ad("c1", "t1", "thread.start", now, nil),
		ad("c1", "t1", "phase", now, func(d *ActivityDelta) { d.V = "streaming" }),
		ad("c1", "t1", "flow", now, func(d *ActivityDelta) { d.TPS = 40 }),
		ad("c1", "t1", "waiting", now, func(d *ActivityDelta) { d.ID, d.Kind = "ask", "question" }),
	}, false)
	x.publish(activityProj, "c2", []ActivityDelta{
		ad("c2", "", "phase", now, func(d *ActivityDelta) { d.V = "streaming" }),
		ad("c2", "", "tool.start", now, func(d *ActivityDelta) { d.ID, d.Tool = "g", "grep" }),
		ad("c2", "", "turn", now, func(d *ActivityDelta) { d.Result = "done" }),
	}, false)
	x.publish(activityProj, "c3", []ActivityDelta{
		ad("c3", "t9", "thread.start", now, nil),
		ad("c3", "t9", "phase", now, func(d *ActivityDelta) { d.V = "streaming" }),
		ad("c3", "t9", "tool.start", now, func(d *ActivityDelta) { d.ID, d.Tool = "r", "read" }),
		ad("c3", "t9", "turn", now, func(d *ActivityDelta) { d.Result = "done" }),
		ad("c3", "t9", "thread.end", now, nil),
	}, false)

	snap := x.snapshot(activityProj)
	if snap.Rev != 4 || snap.Epoch == "" || snap.Now == 0 {
		t.Fatalf("snapshot header = rev %d epoch %q now %d; want rev 4, an epoch and a time", snap.Rev, snap.Epoch, snap.Now)
	}
	wantActivity(t, "snapshot", snap.Events,
		"phase v=tools",
		"thread.start @t1",
		"phase @t1 v=streaming",
		"flow @t1",
		"tool.start id=build tool=bash",
		"waiting @t1 id=ask kind=question",
	)
	for _, d := range snap.Events {
		if d.ID == "build" && d.T != long.UnixMilli() {
			t.Fatalf("the long build's start = %d, want %d: a late listener must hear it as long", d.T, long.UnixMilli())
		}
	}
	if other := x.snapshot("/elsewhere"); len(other.Events) != 0 {
		t.Fatalf("another project's snapshot = %+v, want empty", other.Events)
	}
}

func TestActivityIndexForgetEndsAConversation(t *testing.T) {
	x := newActivityIndex()
	ch := frameSink(t, x)
	x.setListening(activityProj, true)
	x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "phase", activityT0, func(d *ActivityDelta) { d.V = "streaming" })}, false)
	nextFrame(t, ch)
	x.forget("c1")
	f := nextFrame(t, ch)
	wantActivity(t, "forget", f.Events, "conv.end")
	if f.Events[0].Conv != "c1" {
		t.Fatalf("conv.end for %q, want c1", f.Events[0].Conv)
	}
	if snap := x.snapshot(activityProj); len(snap.Events) != 0 {
		t.Fatalf("snapshot after forget = %q, want empty", activitySummary(snap.Events))
	}
}

// The feed as a worker works it out from its own doc: run entries and items
// written the way the turn loop and the engine write them, looked at by the
// walk refreshAttention rides, and heard through the Manager's index.
func TestActivityFeedFromTheDoc(t *testing.T) {
	w := NewConversationWorker("conv-feed", "user:test")
	defer w.doc.Destroy()
	x := newActivityIndex()
	frames := frameSink(t, x)
	x.setListening(activityProj, true)
	w.activityIndex, w.projectPath = x, activityProj
	r := w.currentRun()
	at := activityT0
	var seen attention.Entry
	look := func(step string, want ...string) []ActivityDelta {
		t.Helper()
		before := x.snapshot(activityProj).Rev
		at = at.Add(time.Second)
		seen = r.look(seen, at)
		after := x.snapshot(activityProj).Rev
		if len(want) == 0 {
			if after != before {
				t.Fatalf("%s: a batch was published, want none", step)
			}
			return nil
		}
		if after != before+1 {
			t.Fatalf("%s: rev %d → %d, want one batch", step, before, after)
		}
		f := nextFrame(t, frames)
		wantActivity(t, step, f.Events, want...)
		return f.Events
	}
	status := func(thread string, s processingStatus) {
		w.patchRunIf(thread, anyEntry, func(e runEntry, _ map[string]any) { e.setStatus(s) })
	}
	rest := func(thread string) {
		w.patchRunIf(thread, anyEntry, func(e runEntry, _ map[string]any) {
			e.setStatus(statusIdle)
			e.releaseClaim()
		})
	}
	tool := func(id string, fields map[string]any) {
		if !w.doc.UpdateToolActionFieldsRecursive(id, fields) {
			t.Fatalf("no tool action %s", id)
		}
	}

	w.doc.AppendMessage(ConversationItem{Type: ItemTypeToolAction, ItemID: "ta-old", ToolUseID: "tu-old", ToolName: "read",
		ToolInput: json.RawMessage(`{"path":"a"}`), State: StateCompleted, Timestamp: activityT0.Format(time.RFC3339)})
	tool("tu-old", map[string]any{keyResult: map[string]any{"content": "x"}})
	look("history is not news")

	if !w.claimLLM("") {
		t.Fatal("claim")
	}
	look("claimed", "phase v=preparing")
	status("", statusStreaming)
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeThinking, ItemID: "th-1", Timestamp: activityT0.Format(time.RFC3339)})
	look("thinking", "phase v=thinking")

	w.doc.AppendMessage(ConversationItem{Type: ItemTypeToolAction, ItemID: "ta-1", ToolUseID: "tu-1", ToolName: "bash",
		ToolInput: json.RawMessage(`{"command":"go test ./..."}`), State: StatePending, Timestamp: activityT0.Format(time.RFC3339)})
	tool("tu-1", map[string]any{keyReviewStatus: map[string]any{"busy": true, "label": "Reviewing"}})
	status("", statusProcessingTools)
	look("a strategy reviews the call", "phase v=tools")
	tool("tu-1", map[string]any{keyReviewStatus: map[string]any{"busy": false, "label": "Needs you"}})
	look("an approval", "waiting id=tu-1 kind=approval")
	if seen.State != attention.Waiting || seen.Wait != attention.Approval {
		t.Fatalf("the same look's attention = %+v, want waiting on an approval", seen)
	}
	tool("tu-1", map[string]any{keyState: StateApproved})
	look("approved", "waiting.clear id=tu-1")
	tool("tu-1", map[string]any{keyState: StateRunning})
	started := look("running", "tool.start id=tu-1 tool=bash")
	if sig := started[0].Sig; sig == "" || strings.Contains(sig, "go") {
		t.Fatalf("signature %q: want an opaque one", sig)
	}
	tool("tu-1", map[string]any{keyState: StateCompleted, keyResult: map[string]any{"content": "FAIL", keyIsError: true}})
	look("it fails", "tool.end id=tu-1 tool=bash fail")

	w.doc.AppendMessage(ConversationItem{Type: ItemTypeProviderAsk, ItemID: "ask-1", State: StatePending, Summary: "Allow edit?",
		Data: json.RawMessage(`{"title":"Allow edit?"}`), Timestamp: activityT0.Format(time.RFC3339)})
	look("a provider asks the user", "waiting id=ask-1 kind=approval")
	if seen.State != attention.Waiting || seen.Excerpt != "Allow edit?" {
		t.Fatalf("the same look's attention = %+v, want waiting on the provider's question", seen)
	}
	if err := w.doc.UpdateItemByID("ask-1", keyState, StateCompleted); err != nil {
		t.Fatal(err)
	}
	look("answered", "waiting.clear id=ask-1")

	nested, err := json.Marshal([]ConversationItem{{Type: ItemTypeUser, ItemID: "m-sub", Content: "go", Timestamp: activityT0.Format(time.RFC3339)}})
	if err != nil {
		t.Fatal(err)
	}
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeThread, ItemID: "t-sub", Items: nested, Timestamp: activityT0.Format(time.RFC3339)})
	if !w.claimLLM("t-sub") {
		t.Fatal("claim the child")
	}
	look("a child", "thread.start @t-sub", "phase @t-sub v=preparing")
	if !w.doc.UpdateThreadItemFieldsRecursive("t-sub", map[string]any{keyRunStatus: runStatusRest}) {
		t.Fatal("settle the child")
	}
	rest("t-sub")
	look("the child rests", "turn @t-sub result=done", "thread.end @t-sub")

	w.activityHints.noteOutcome("", activityOutcomeCancelled)
	rest("")
	look("cancelled", "turn result=cancelled")

	if !w.claimLLM("") {
		t.Fatal("claim again")
	}
	look("a new turn", "phase v=preparing")
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeError, ItemID: "err-1", Content: "boom", Timestamp: activityT0.Format(time.RFC3339)})
	rest("")
	look("the new turn fails, and is not taken for the cancelled one", "turn result=failed")
}

func TestActivityIndexNeverMakesAWorkerWaitForAListener(t *testing.T) {
	x := newActivityIndex()
	release := make(chan struct{})
	got := make(chan ActivityFrame, 4096)
	x.setSink(func(_ string, f ActivityFrame) {
		<-release
		got <- f
	})
	x.setListening(activityProj, true)
	done := make(chan struct{})
	go func() {
		for range 5000 {
			x.publish(activityProj, "c1", []ActivityDelta{ad("c1", "", "flow", activityT0, func(d *ActivityDelta) { d.TPS = 10 })}, false)
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("publishing waited on a listener that was not keeping up")
	}
	close(release)
	last := uint64(0)
	for {
		select {
		case f := <-got:
			if f.Rev <= last {
				t.Fatalf("rev %d after %d: frames out of order", f.Rev, last)
			}
			last = f.Rev
			if last == 5000 {
				return
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("the last frame heard was rev %d; the newest (5000) should still come through", last)
		}
	}
}
