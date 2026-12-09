//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

// The tests beside worker_pending_queue_test.go that need a test-capable build: the
// scripted provider or another //go:build !production seam.

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// TestQueuedMessageJoinsToolResultContinuation pins turn composition for a
// message typed while a tool is running (parked in the pending "type while
// busy" queue). The strategy loop promotes the queue at EVERY turn boundary —
// including a tool-result continuation — so the queued message is delivered at
// the earliest opportunity: spliced in after the completed tool batch, riding
// the SAME turn that delivers the tool results, not deferred to end-of-run.
// The splice is append-only (the promoted item lands after the tool batch), so
// stateless providers' prefix caches are unaffected; claudecode pays a warm
// resume respawn, an accepted price for prompt delivery.
//
// Observable proof at the worker layer: ONE LLM turn runs, and the promoted
// queued user item lands after the completed tool action but BEFORE that
// turn's assistant reply.
func TestQueuedMessageJoinsToolResultContinuation(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.currentRun().storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})

	// Seed a completed tool batch awaiting the model's reaction: user asked,
	// assistant called a tool, the tool has completed. The user's original
	// message is already stamped (it drove the first turn).
	w.doc.InsertMessage(0, ConversationItem{
		Type: ItemTypeUser, ItemID: "u-1", Content: "run bash",
		TransactionID: "txn-0", Timestamp: time.Now().Format(time.RFC3339),
	})
	w.doc.InsertMessage(1, ConversationItem{
		Type: ItemTypeAssistant, ItemID: "a-1", Content: "I'll run that.",
		TransactionID: "txn-0", Timestamp: time.Now().Format(time.RFC3339),
	})
	w.doc.InsertMessage(2, ConversationItem{
		Type: ItemTypeToolAction, ItemID: "ta-1", ToolUseID: "tu-1",
		ToolName: "bash", State: StateCompleted, Result: resultJSON("ok"),
		TransactionID: "txn-0",
	})
	w.doc.SetMetadata("processingState", map[string]any{
		"activity": ActivityAwaitingLLM, "threadItemId": "", "status": "processing_tools",
	})

	// User types a follow-up while the tool was running — parked in the queue.
	w.enqueuePendingMessage("", UserMessageInput{Text: "queued follow-up"})

	// ONE scripted turn: the tool-result continuation with the queued message
	// spliced in. If the queued message were deferred to a second turn, the
	// loop would run again and fail on the exhausted script.
	w.setMockResponses([]MockResponse{
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "reply to tools and follow-up"}}, StopReason: "end_turn"},
	})

	stop := make(chan struct{})
	defer close(stop)
	feedEngine(w, stop)

	// Drive the reducer exactly as the event loop would after the tool completes.
	w.sched.markReconcile(reconcileTestDriven)
	w.quiesce(t)

	// Exactly the one scripted turn must have run.
	if n := w.mock().remaining(); n != 0 {
		t.Fatalf("expected the single scripted turn consumed, %d left — the queued message was not promoted into the tool-result continuation", n)
	}

	// Full item sequence: the promoted queued user message lands after the
	// completed tool action and BEFORE the turn's assistant reply, proving it
	// was spliced into the continuation rather than deferred.
	items := w.doc.GetItems()
	gotTypes := make([]string, len(items))
	for i, it := range items {
		gotTypes[i] = it.Type
	}
	// u-1 "run bash" / a-1 "I'll run that." / ta-1 completed /
	// promoted "queued follow-up" / the single turn's reply.
	wantTypes := []string{
		ItemTypeUser,
		ItemTypeAssistant,
		ItemTypeToolAction,
		ItemTypeUser,
		ItemTypeAssistant,
	}
	if len(gotTypes) != len(wantTypes) {
		t.Fatalf("item count = %d, want %d; types=%v full=%+v", len(gotTypes), len(wantTypes), gotTypes, items)
	}
	for i := range wantTypes {
		if gotTypes[i] != wantTypes[i] {
			t.Fatalf("item[%d] type = %q, want %q; full types=%v", i, gotTypes[i], wantTypes[i], gotTypes)
		}
	}
	if items[3].Content != "queued follow-up" {
		t.Errorf("item[3] (promoted queued message) content = %q, want %q", items[3].Content, "queued follow-up")
	}
	if items[4].Content != "reply to tools and follow-up" {
		t.Errorf("item[4] (turn reply) content = %q, want %q", items[4].Content, "reply to tools and follow-up")
	}
	if w.hasPendingItems("") {
		t.Errorf("pending queue should be drained after the queued message was promoted")
	}
}

// TestMessageQueuedAsATurnEndsIsAnswered pins the intake gate against the end of
// a turn. The loop decides to stop when its queue is empty, but it keeps its
// claim for a while after that, until finishStrategyRun releases it. A send that
// arrives in that window sees the thread busy and is queued, and the loop will
// not look at its queue again. The finishing run's last look, taken after the
// release, is what answers it.
func TestMessageQueuedAsATurnEndsIsAnswered(t *testing.T) {
	w := NewConversationWorker("conv-queued-at-turn-end", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	w.setMockResponses([]MockResponse{
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "answer to the late message"}}, StopReason: "end_turn"},
	})
	stop := make(chan struct{})
	defer close(stop)
	feedEngine(w, stop)

	if !r.claimLLM("") {
		t.Fatal("could not claim the root")
	}
	tr := r.beginTurn("")
	tr.storeState(StateProcessing)
	r.runTurn(tr, func(tr *run) {
		// The loop has already found its queue empty and returned. The send lands
		// now, through the intake gate exactly as handleSendMessage asks it.
		busy, queued := tr.queueIfBusy("", func() []ConversationItem {
			return []ConversationItem{newUserItem(UserMessageInput{Text: "late message"})}
		})
		if !busy || !queued {
			t.Errorf("queueIfBusy on a claimed root = busy %v, queued %v; want both", busy, queued)
		}
		tr.finishStrategyRun()
	})
	w.quiesce(t)

	if w.hasPendingItems("") {
		t.Fatal("the late message is still queued under an idle conversation")
	}
	if n := w.mock().remaining(); n != 0 {
		t.Fatalf("%d scripted turn(s) left; the late message was never answered", n)
	}
	items := w.doc.GetItems()
	if len(items) < 2 || items[len(items)-2].Content != "late message" ||
		items[len(items)-1].Content != "answer to the late message" {
		t.Errorf("transcript does not end with the late message and its answer: %+v", items)
	}
}

// TestRootReadsBusyUntilItsIdleFrame pins the other side of the intake gate. A
// send that finds the root idle takes the idle path: it writes the message and
// marks the root's run entry awaiting_llm. A root turn's idle frame deletes that
// entry, so a send that saw the root idle before the frame went out would have
// its dispatch swept away and sit unanswered under an idle conversation
// (TestStrategyLoopLLMError's second turn, once, under load). So at every
// document write a finishing root turn makes, the root reads busy until the
// frame says idle.
func TestRootReadsBusyUntilItsIdleFrame(t *testing.T) {
	w := NewConversationWorker("conv-busy-until-idle-frame", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	stop := make(chan struct{})
	defer close(stop)
	feedEngine(w, stop)

	var watching atomic.Bool
	var gaps []string // written and read under ycrdtMu
	w.doc.doc.On("afterTransactionCleanup", ycrdt.NewObserverHandler(func(...interface{}) {
		if !watching.Load() {
			return
		}
		// Writers hold ycrdtMu across the transaction, so its cleanup does too.
		state, _ := fromYcrdt(w.doc.metadata.Get(keyProcessingState)).(map[string]any)
		if state[runFieldStatus] != "idle" && !w.threadBusyLocked("") {
			gaps = append(gaps, fmt.Sprintf("%v", state))
		}
	}))

	if !r.claimLLM("") {
		t.Fatal("could not claim the root")
	}
	tr := r.beginTurn("")
	tr.storeState(StateProcessing)
	r.runTurn(tr, func(tr *run) {
		watching.Store(true)
		tr.finishStrategyRun()
		watching.Store(false)
	})
	w.quiesce(t)

	w.doc.ycrdtMu.Lock()
	defer w.doc.ycrdtMu.Unlock()
	if len(gaps) > 0 {
		t.Fatalf("the finishing root read idle before its idle frame, so an idle-path send's dispatch would be swept by the frame; frames seen: %v", gaps)
	}
}

// TestShellCommandQueuedWhileBusyRunsWithoutATurn pins `! cmd` typed while a
// turn is in flight. Its bash call is queued, not written under the running
// turn; when the turn ends it lands in the transcript and runs — and nothing
// more. Neither landing nor finishing asks for a model turn: the call is the
// user's, and answering its result would spend the model call the user ran the
// command to avoid.
func TestShellCommandQueuedWhileBusyRunsWithoutATurn(t *testing.T) {
	w := NewConversationWorker("conv-shell-queued", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	// One turn's worth of script, so a turn wrongly started is answered and
	// shows up as a consumed response rather than as an exhausted-script error.
	w.setMockResponses([]MockResponse{
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "nobody asked"}}, StopReason: "end_turn"},
	})
	stop := make(chan struct{})
	defer close(stop)
	feedEngine(w, stop)

	if !r.claimLLM("") {
		t.Fatal("could not claim the root")
	}
	tr := r.beginTurn("")
	tr.storeState(StateProcessing)
	r.runTurn(tr, func(tr *run) {
		payload, _ := json.Marshal(SendMessageMessage{ShellCommand: "echo hi"})
		tr.handleSendMessage(payload)
		if !w.hasPendingItems("") {
			t.Error("a shell command sent to a busy thread must be queued")
		}
		tr.finishStrategyRun()
	})
	w.quiesce(t)

	if w.hasPendingItems("") {
		t.Fatal("the queued shell command is still queued under an idle conversation")
	}
	bash := bashActions(w.doc.GetItems())
	if len(bash) != 1 {
		t.Fatalf("the queued shell command never reached the transcript: %+v", w.doc.GetItems())
	}

	// The engine finishes the command.
	w.doc.UpdateToolActionFieldsRecursive(bash[0].ToolUseID, map[string]any{
		"state": StateCompleted, "result": map[string]any{"content": "hi", "isError": false},
	})
	w.sched.markReconcile(reconcileTestDriven)
	w.quiesce(t)

	if n := w.mock().remaining(); n != 1 {
		t.Fatalf("a model turn ran for the user's shell command (%d scripted response(s) left, want 1)", n)
	}
	if a := w.currentRun().threadActivity(""); a != ActivityNone {
		t.Fatalf("the conversation was left %q, not at rest, by the user's shell command", a)
	}
}

// TestQueuedShellCommandIsASendOfItsOwn: a `! cmd` and a message typed after
// it during the same turn are two sends, though the command queues no message
// of its own. Remove on either takes that one alone.
func TestQueuedShellCommandIsASendOfItsOwn(t *testing.T) {
	w := NewConversationWorker("conv-shell-own-send", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.tracker.EnsureInitialized()

	if !r.claimLLM("") {
		t.Fatal("could not claim the root")
	}
	tr := r.beginTurn("")
	tr.storeState(StateProcessing)
	r.runTurn(tr, func(tr *run) {
		send := func(msg SendMessageMessage) {
			payload, _ := json.Marshal(msg)
			tr.handleSendMessage(payload)
		}
		remove := func(itemID string) {
			payload, _ := json.Marshal(QueuedEntryMessage{Type: msgRemoveQueued, ItemID: itemID})
			tr.handleRemoveQueued(payload)
		}
		send(SendMessageMessage{ShellCommand: "echo hi"})
		send(SendMessageMessage{Text: "after"})
		queued := queuedLabels(t, w, "")
		if len(queued) != 2 || queued[1] != "after" {
			t.Fatalf("queue = %q, want the shell command then the message", queued)
		}
		shellID := queued[0]

		remove(queuedUserID(t, w, "", "after"))
		requireLabels(t, "queue after removing the message", queuedLabels(t, w, ""), []string{shellID})
		remove(shellID)
		requireLabels(t, "queue after removing the shell command", queuedLabels(t, w, ""), nil)
		tr.finishStrategyRun()
	})
	w.quiesce(t)
}

// TestPromotePendingKeepsReadGroupedWithMessage verifies the guarantee the
// "queue reads with the message" fix depends on: when a mid-turn @-mention
// enqueues a file-content read onto pendingItems ahead of the queued user
// message, promoting the queue lands the read immediately before its message
// (grouped, in order) with its context-item payload intact — never separated by
// the in-flight turn's output.
func TestPromotePendingKeepsReadGroupedWithMessage(t *testing.T) {
	w := NewConversationWorker("conv-pending-read-group", "user:test")
	defer w.doc.Destroy()

	// Some in-flight turn output already sits in items.
	w.doc.InsertMessage(w.doc.GetItemsLength(), ConversationItem{
		Type: ItemTypeAssistant, ItemID: "a-1", Content: "working",
		Timestamp: time.Now().Format(time.RFC3339),
	})

	// Client enqueues the read first, then the worker queues the user message.
	enqueuePendingItemForTest(w, "", ConversationItem{
		Type: "file-content", ItemID: "FILE_1", IsNew: true,
		Data: json.RawMessage(`{"path":"foo.txt"}`),
	})
	w.enqueuePendingMessage("", UserMessageInput{Text: "look at @foo.txt"})

	if n := w.currentRun().promotePendingItems("", restDrain(time.Now())); n != 2 {
		t.Fatalf("expected 2 items promoted (read + message), got %d", n)
	}
	if w.hasPendingItems("") {
		t.Error("expected the pending queue to be empty after promotion")
	}

	items := w.doc.GetItems()
	fileIdx, userIdx := -1, -1
	for i, it := range items {
		switch {
		case it.ItemID == "FILE_1":
			fileIdx = i
		case it.Type == ItemTypeUser && it.Content == "look at @foo.txt":
			userIdx = i
		}
	}
	if fileIdx < 0 || userIdx < 0 {
		t.Fatalf("promoted items missing: fileIdx=%d userIdx=%d items=%+v", fileIdx, userIdx, items)
	}
	// The read must sit immediately before its message — grouped, not separated.
	if userIdx != fileIdx+1 {
		t.Errorf("expected the read immediately before the message, got fileIdx=%d userIdx=%d", fileIdx, userIdx)
	}
	// The context-item payload survives the promote round-trip.
	if got := items[fileIdx]; got.Type != "file-content" || !strings.Contains(string(got.Data), "foo.txt") {
		t.Errorf("read payload lost through promotion: type=%q data=%s", got.Type, string(got.Data))
	}
}

// feedEngine answers the engine's context and tools requests until stop closes,
// so each dispatched turn completes. Two independent feeders avoid any
// ctx-vs-tools ordering dependency.
func feedEngine(w *ConversationWorker, stop chan struct{}) {
	ctxResp, _ := json.Marshal(map[string]any{
		"type": "render-context-items-result", "systemPrompt": "sys", "contexts": []any{},
	})
	toolsResp, _ := json.Marshal(map[string]any{"type": "tools-result", "tools": []any{}})
	go func() {
		for {
			if !w.engine.contextReply.inject(stop, ctxResp) {
				return
			}
		}
	}()
	go func() {
		for {
			if !w.engine.toolsReply.inject(stop, toolsResp) {
				return
			}
		}
	}()
}
