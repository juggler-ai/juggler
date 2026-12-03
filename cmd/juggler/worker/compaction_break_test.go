//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// todoCall is a finished todo call listing one item per status.
func todoCall(txn string, statuses ...string) ConversationItem {
	todos := make([]map[string]string, 0, len(statuses))
	for _, s := range statuses {
		todos = append(todos, map[string]string{"content": "step", "status": s})
	}
	input, _ := json.Marshal(map[string]any{"todos": todos})
	return ConversationItem{
		Type: ItemTypeToolAction, ItemID: "todo-" + txn, ToolUseID: "tu-" + txn, TransactionID: txn,
		ToolName: "todo", ToolInput: input, State: StateCompleted, Result: json.RawMessage(`{"content":"ok"}`),
	}
}

// planCall is a finished plan step action whose result lists every step's status.
func planCall(action string, statuses ...string) ConversationItem {
	steps := make([]map[string]string, 0, len(statuses))
	for _, s := range statuses {
		steps = append(steps, map[string]string{"content": "step", "status": s})
	}
	input, _ := json.Marshal(map[string]any{"action": action, "index": 1})
	result, _ := json.Marshal(map[string]any{
		"content":    "ok",
		"fullResult": map[string]any{"result": map[string]any{"planSnapshot": map[string]any{"steps": steps}}},
	})
	return ConversationItem{
		Type: ItemTypeToolAction, ItemID: "plan-1", ToolUseID: "tu-plan", TransactionID: "txn-plan",
		ToolName: "plan", ToolInput: input, State: StateCompleted, Result: result,
	}
}

func readCall(txn string) ConversationItem {
	return ConversationItem{
		Type: ItemTypeToolAction, ItemID: "read-" + txn, ToolUseID: "tu-read-" + txn, TransactionID: txn,
		ToolName: "read", ToolInput: json.RawMessage(`{}`), State: StateCompleted, Result: json.RawMessage(`{"content":"ok"}`),
	}
}

// TestRequestAfterCompletedStepAsksForEarlyCeiling pins which requests ask
// admission for the lower ceiling: only one that answers a tool batch which
// completed a step and left others to do.
func TestRequestAfterCompletedStepAsksForEarlyCeiling(t *testing.T) {
	before := todoCall("a", "in_progress", "pending")
	failed := todoCall("b", "completed", "in_progress")
	failed.Result = json.RawMessage(`{"content":"no","isError":true}`)
	user := ConversationItem{Type: ItemTypeUser, ItemID: "u", Content: "no, the other one"}
	notice := ConversationItem{Type: ItemTypeNotice, ItemID: "n", Summary: "notice"}

	for _, tc := range []struct {
		name  string
		items []ConversationItem
		early bool
	}{
		{"todo item completed", []ConversationItem{before, todoCall("b", "completed", "in_progress")}, true},
		{"completed beside another call", []ConversationItem{before, todoCall("b", "completed", "in_progress"), readCall("b")}, true},
		{"notice after the call", []ConversationItem{before, todoCall("b", "completed", "in_progress"), notice}, true},
		{"plan step completed", []ConversationItem{planCall("complete_step", "completed", "pending")}, true},
		{"last todo item completed", []ConversationItem{before, todoCall("b", "completed", "completed")}, false},
		{"last plan step completed", []ConversationItem{planCall("complete_step", "completed", "skipped")}, false},
		{"plan step started", []ConversationItem{planCall("start_step", "completed", "in_progress")}, false},
		{"nothing newly completed", []ConversationItem{todoCall("a", "completed", "pending"), todoCall("b", "completed", "in_progress")}, false},
		{"no earlier list to compare", []ConversationItem{todoCall("b", "completed", "in_progress")}, false},
		{"failed call", []ConversationItem{before, failed}, false},
		{"work since the step", []ConversationItem{before, todoCall("b", "completed", "in_progress"), readCall("c")}, false},
		{"user message since the step", []ConversationItem{before, todoCall("b", "completed", "in_progress"), user}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := NewConversationWorker("test-conv", "user:test")
			defer w.doc.Destroy()
			w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
			w.doc.InsertMessage(0, tc.items...)
			got := requestedCeiling(t, w)
			if want := map[bool]float64{true: 0.75}[tc.early]; got != want {
				t.Fatalf("contextCeilingFraction = %v, want %v", got, want)
			}
		})
	}
}

// requestedCeiling is the contextCeilingFraction of the next request, 0 when it
// carries none.
func requestedCeiling(t *testing.T, w *ConversationWorker) float64 {
	t.Helper()
	var req struct {
		ContextCeilingFraction float64 `json:"contextCeilingFraction"`
	}
	if err := json.Unmarshal(w.currentRun().buildLLMRequest(&ContextResult{}, nil, "txn-next", false), &req); err != nil {
		t.Fatal(err)
	}
	return req.ContextCeilingFraction
}

// TestEarlyCeilingYieldsToSettings: the off switch still asks for the hard
// window at a break, and a guessed window is no basis for compacting early.
func TestEarlyCeilingYieldsToSettings(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	w.doc.InsertMessage(0, todoCall("a", "in_progress", "pending"), todoCall("b", "completed", "in_progress"))

	w.SetWindowResolver(assumedResolver(true))
	if got := requestedCeiling(t, w); got != 0 {
		t.Fatalf("assumed window: contextCeilingFraction = %v, want none", got)
	}
	w.SetWindowResolver(assumedResolver(false))
	if got := requestedCeiling(t, w); got != 0.75 {
		t.Fatalf("reported window: contextCeilingFraction = %v, want 0.75", got)
	}
	w.SetAutoCompactGate(func() bool { return false })
	if got := requestedCeiling(t, w); got != 1 {
		t.Fatalf("auto-compaction off: contextCeilingFraction = %v, want 1", got)
	}
}

// earlyLimitErr is a measured advisory below the ordinary ceiling: 3,100 of a
// 4,000-token window. estimated is what the character estimator made of the same
// request, which says how far the per-item estimates overcount.
func earlyLimitErr(estimated int64) *provider.ContextLimitExceededError {
	return &provider.ContextLimitExceededError{
		EstimatedInputTokens: 2_800,
		OutputReserveTokens:  300,
		ContextWindowTokens:  4_000,
		MeasuredPrefix:       true,
		Breakdown: provider.RequestTokenEstimate{
			Total: estimated, MessageTokens: estimated - 200, ProviderOverheadTokens: 50,
		},
	}
}

// TestEarlyAdvisoryFoldsOnlyWhenWorthwhile: an advisory below the ordinary
// ceiling folds when that frees a real share of the window, and otherwise sends
// the request on with nothing said and nothing changed.
func TestEarlyAdvisoryFoldsOnlyWhenWorthwhile(t *testing.T) {
	for _, tc := range []struct {
		name      string
		items     []ConversationItem
		estimated int64
		folds     bool
	}{
		{"frees enough", recoveryTestItems(), 9_500, true},
		{"frees too little once measured", recoveryTestItems(), 60_000, false},
		{"nothing to fold", recoveryTestItems()[4:], 2_800, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := NewConversationWorker("test-conv", "user:test")
			defer w.doc.Destroy()
			w.currentRun().storeState(StateProcessing)
			w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
			w.doc.InsertMessage(0, tc.items...)
			pinned := &ModelConfig{Provider: "original", Model: "rejected"}
			calls, stub := newRecoveryStub(t, pinned)
			w.SetLLMCaller(stub)

			retry, err := w.ownedRun(t).handleContextOverflow(testOverflow(earlyLimitErr(tc.estimated), true), &compactionAttempts{}, pinned)
			if !retry || err != nil {
				t.Fatalf("retry = %v, err = %v; want the request to go on", retry, err)
			}
			items := w.doc.GetItems()
			if folded := items[0].Type == ItemTypeThread; folded != tc.folds || (*calls > 0) != tc.folds {
				t.Fatalf("folded = %v with %d hidden calls, want folded = %v", folded, *calls, tc.folds)
			}
			if !tc.folds && len(items) != len(tc.items) {
				t.Fatalf("items changed %d -> %d without a fold: %s", len(tc.items), len(items), itemIDs(items))
			}
		})
	}
}

// TestEarlyFoldFailureDoesNotEndTheTurn: the request fitted without the fold, so
// a summary that fails must not become the turn's error.
func TestEarlyFoldFailureDoesNotEndTheTurn(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.currentRun().storeState(StateProcessing)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	w.doc.InsertMessage(0, recoveryTestItems()...)
	calls := 0
	w.SetLLMCaller(func(context.Context, json.RawMessage, func(StreamChunk)) (*LLMResponse, error) {
		calls++
		return nil, errors.New("server dropped the connection")
	})
	pinned := &ModelConfig{Provider: "original", Model: "rejected"}

	retry, err := w.ownedRun(t).handleContextOverflow(testOverflow(earlyLimitErr(9_500), true), &compactionAttempts{}, pinned)
	if calls == 0 {
		t.Fatal("the fold was never attempted")
	}
	if !retry || err != nil {
		t.Fatalf("retry = %v, err = %v; want the request to go on unfolded", retry, err)
	}
	if ids := itemIDs(w.doc.GetItems()); !strings.Contains(ids, "old-0") {
		t.Fatalf("history changed after a failed fold: %s", ids)
	}
}
