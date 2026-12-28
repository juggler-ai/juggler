//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"juggler/cmd/juggler/providers/provider"
)

// foldedHistoryWorker is a conversation whose root holds a summarized
// compaction fold of `turns` user/assistant pairs, with tool calls left
// unfinished in it — one approved, one never evaluated, one running with no
// result — and a sub-thread th-inner nested in it holding another approved
// call. Nothing beneath the fold may run again. The engine is attached and
// every tool command sent to it is recorded.
type foldedHistoryWorker struct {
	w        *ConversationWorker
	commands chan string
}

func newFoldedHistoryWorker(t *testing.T, convID string, turns int) *foldedHistoryWorker {
	t.Helper()
	h := &foldedHistoryWorker{w: newReattachHarness(t, convID).w, commands: make(chan string, 256)}
	h.w.SetCallback("engine", func(b []byte) {
		var m ToolCommand
		if json.Unmarshal(b, &m) == nil && m.ToolUseID != "" {
			select {
			case h.commands <- fmt.Sprintf("%s %s", m.Type, m.ToolUseID):
			default:
			}
		}
	})
	inner := ConversationItem{Type: ItemTypeThread, ItemID: "th-inner", Goal: "inner", Items: json.RawMessage(mustJSON(t, []ConversationItem{
		{Type: ItemTypeUser, ItemID: "inner-u", Content: "inner question"},
		{Type: ItemTypeToolAction, ItemID: "ta-inner", ToolUseID: "tu-inner", ToolName: "bash", State: StateApproved},
	}))}
	var folded []ConversationItem
	for i := range turns {
		folded = append(folded,
			ConversationItem{Type: ItemTypeUser, ItemID: fmt.Sprintf("fu-%d", i), Content: "question"},
			ConversationItem{Type: ItemTypeAssistant, ItemID: fmt.Sprintf("fa-%d", i), Content: "answer"})
	}
	folded = append(folded,
		ConversationItem{Type: ItemTypeToolAction, ItemID: "ta-approved", ToolUseID: "tu-approved", ToolName: "bash", State: StateApproved},
		ConversationItem{Type: ItemTypeToolAction, ItemID: "ta-fresh", ToolUseID: "tu-fresh", ToolName: "bash"},
		ConversationItem{Type: ItemTypeToolAction, ItemID: "ta-running", ToolUseID: "tu-running", ToolName: "bash", State: StateRunning},
		inner)
	h.w.doc.InsertMessage(0, ConversationItem{Type: ItemTypeUser, ItemID: "root-u", Content: "hello"})
	h.w.doc.InsertMessage(1, ConversationItem{
		Type: ItemTypeThread, ItemID: "th-fold", Goal: "Compacted conversation history",
		BoundedCompaction: true, Result: json.RawMessage(mustJSON(t, "old summary")),
		Items: json.RawMessage(mustJSON(t, folded)),
	})
	// Claimed long before any report, so only folded history keeps the
	// liveness backstop from finalizing it.
	h.w.doc.UpdateToolActionFieldsRecursive("tu-running", map[string]any{"runningEpoch": 1, "runningStartedAt": 1})
	return h
}

// tick runs what the run loop's liveness tick runs, after the two fresh
// accepted reports that let the finalize pass act.
func (h *foldedHistoryWorker) tick() {
	now := time.Now().UnixMilli()
	sendExecReport(h.w, "engine", 1, now-1, map[string]int64{})
	sendExecReport(h.w, "engine", 2, now, map[string]int64{})
	r := h.w.currentRun()
	r.finalizeToolsAbsentFromExecReportExcept(nil)
	r.driveToolActionsExcept(nil)
}

// TestTickLeavesFoldedHistoryAlone: the liveness tick commands nothing and
// finalizes nothing nested in a summarized fold — the fold's calls are history —
// and its walks cost the same however much history the fold holds.
func TestTickLeavesFoldedHistoryAlone(t *testing.T) {
	small := newFoldedHistoryWorker(t, "conv-fold-tick-small", 5)
	large := newFoldedHistoryWorker(t, "conv-fold-tick-large", 500)

	for _, h := range []*foldedHistoryWorker{small, large} {
		h.tick()
		var commands []string
		for len(h.commands) > 0 {
			commands = append(commands, <-h.commands)
		}
		if len(commands) != 0 {
			t.Errorf("%s: the tick commanded calls inside a summarized fold: %v", h.w.conversationID, commands)
		}
		for id, want := range map[string]string{
			"tu-approved": StateApproved, "tu-fresh": "", "tu-running": StateRunning, "tu-inner": StateApproved,
		} {
			if got := toolState(h.w, id); got != want {
				t.Errorf("%s: %s inside the fold went %q → %q", h.w.conversationID, id, want, got)
			}
		}
	}

	cost := func(h *foldedHistoryWorker) int { return arrayLookups(h.tick) }
	if s, l := cost(small), cost(large); s != l {
		t.Errorf("a tick made %d array lookups with 5 folded turns and %d with 500: its walks descend into folded history", s, l)
	}
}

// TestSendIntoFoldedThreadIsRefused: a sub-thread nested in a fold is history.
// A send naming it is refused with an error, and nothing is written into it or
// run there.
func TestSendIntoFoldedThreadIsRefused(t *testing.T) {
	h := newFoldedHistoryWorker(t, "conv-fold-send", 2)
	w := h.w
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	w.SetLLMCaller(func(_ context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		return &LLMResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: "ran"}}}, nil
	})
	before := len(w.doc.GetThreadItems("th-inner"))

	payload, _ := json.Marshal(map[string]any{"type": "send-message", "threadItemId": "th-inner", "text": "wake up"})
	r.handleSendMessage(payload)

	if got := len(w.doc.GetThreadItems("th-inner")); got != before {
		t.Errorf("the send wrote into a thread inside the fold: %d → %d items", before, got)
	}
	if a := r.threadActivity("th-inner"); a != ActivityNone {
		t.Errorf("the send started the folded thread: activity %q", a)
	}
	refused := false
	for _, it := range w.doc.GetItems() {
		if it.Type == ItemTypeError {
			refused = true
		}
	}
	if !refused {
		t.Error("the send into a folded thread was not refused with an error")
	}
}

// TestImmediateCompactRefusesToolInFlight: a /compact that does not ask to
// queue, on a conversation at rest whose thread still holds a call awaiting
// approval, folds nothing — a fold would archive the call unsettled.
func TestImmediateCompactRefusesToolInFlight(t *testing.T) {
	w := NewConversationWorker("conv-compact-tool-in-flight", "user:test")
	t.Cleanup(w.doc.Destroy)
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	for i, it := range []ConversationItem{
		{Type: ItemTypeUser, ItemID: generateItemID(), Content: "run the tests"},
		{Type: ItemTypeAssistant, ItemID: generateItemID(), Content: "running them"},
		{Type: ItemTypeToolAction, ItemID: generateItemID(), ToolUseID: "tu-pending", ToolName: "bash", State: StatePending},
	} {
		w.doc.InsertMessage(i, it)
	}

	waitAck := captureAck(t, w, "client-1", "c1")
	payload, _ := json.Marshal(CompactMessage{Type: msgCompact, AckID: "c1"})
	r.handleCompact(payload)
	result, _ := waitAck()["result"].(map[string]any)

	if result["folded"] == true || result["error"] == nil {
		t.Errorf("ack = %v, want {folded:false} with an error", result)
	}
	if n := rootThreads(w); n != 0 {
		t.Errorf("/compact folded over a call awaiting approval: %d thread(s) at the root", n)
	}
	if got := toolState(w, "tu-pending"); got != StatePending {
		t.Errorf("the call awaiting approval went to %q", got)
	}
}
