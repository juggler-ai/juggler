//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

import (
	"encoding/json"
	"errors"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// meterWorker is an idle worker that keeps transaction blobs, so its round-trips
// measure their prompts and the meter has a context to state.
func meterWorker(t *testing.T, convID string) *ConversationWorker {
	t.Helper()
	w := idleWorkerOn(t, convID, newFakeClock())
	dir := t.TempDir()
	w.txnStore = NewTransactionStore(func(string) (string, bool) { return dir, true })
	return w
}

// dropCall is a response calling drop_context_items alone, having read a prompt
// of in tokens.
func dropCall(id string, in int) MockResponse {
	return MockResponse{
		Blocks:      []LLMResponseBlock{{Type: "tool_use", ID: id, Name: "drop_context_items", Input: json.RawMessage(`{"itemIds":[]}`)}},
		StopReason:  "tool_use",
		InputTokens: in, OutputTokens: 10,
	}
}

// meterTranscript lists the root's user, assistant and meta-tool items by type,
// and its meter lines by content.
func meterTranscript(w *ConversationWorker) []string {
	var got []string
	for _, it := range w.doc.GetItems() {
		switch {
		case it.Type == ItemTypeSystemReminder && it.Source == meterSource:
			got = append(got, it.Content)
		case it.Type == ItemTypeUser || it.Type == ItemTypeAssistant || it.Type == ItemTypeMetaToolResult:
			got = append(got, it.Type)
		}
	}
	return got
}

// TestMeterPrecedesEveryModelCallOfferedFreshContext: one meter line before each
// model call that is offered fresh_context — not once per user message — each
// stating the context the thread's latest round-trip measured, so the model
// watches it grow across a long run. A turn not offered fresh_context (the
// capability off, a strategy or subagent that withholds it) is told nothing:
// it cannot act on the figure.
func TestMeterPrecedesEveryModelCallOfferedFreshContext(t *testing.T) {
	for _, offered := range []bool{true, false} {
		w := meterWorker(t, "conv-meter-calls")
		w.setMockResponses([]MockResponse{
			dropCall("tu-1", 1000),
			dropCall("tu-2", 1500),
			{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn", InputTokens: 2000, OutputTokens: 30},
		})
		stop := make(chan struct{})
		names := []string{"drop_context_items"}
		if offered {
			names = append(names, freshContextToolName)
		}
		feedEngineOffering(w, stop, names...)

		sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "go"})
		w.quiesce(t)
		close(stop)

		want := []string{ItemTypeUser, ItemTypeMetaToolResult, ItemTypeMetaToolResult, ItemTypeAssistant}
		if offered {
			// The first call has no measured context to state.
			want = []string{
				ItemTypeUser,
				ItemTypeMetaToolResult,
				"meter: context 1,000 tokens",
				ItemTypeMetaToolResult,
				"meter: context 1,500 tokens",
				ItemTypeAssistant,
			}
		}
		requireLabels(t, "transcript", meterTranscript(w), want)
	}
}

// TestMeterIsSaidOncePerRoundTrip: the boundary is re-entered without a new
// round-trip in the transcript — a barren turn retried, a request rebuilt after
// a compaction — and each pass must not stack another line. In a recovery loop
// whose trouble is the size of the context, a meter that grew with every pass
// would be feeding the thing it measures.
func TestMeterIsSaidOncePerRoundTrip(t *testing.T) {
	w := meterWorker(t, "conv-meter-barren")
	w.setMockResponses([]MockResponse{
		dropCall("tu-1", 1000),
		{Blocks: []LLMResponseBlock{{Type: "text", Content: ""}}, StopReason: "end_turn", InputTokens: 1100, OutputTokens: 1},
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn", InputTokens: 1100, OutputTokens: 5},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, "drop_context_items", freshContextToolName)

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "go"})
	w.quiesce(t)

	requireLabels(t, "transcript", meterTranscript(w), []string{
		ItemTypeUser,
		ItemTypeMetaToolResult,
		"meter: context 1,000 tokens",
		ItemTypeAssistant,
	})
}

// TestMeterLeavesAToolResultsOnlyContinuationAlone: a provider whose cheap
// continuation carries tool results and nothing after them (the Claude Code
// CLI's parked process, regime.go) would lose it at every tool round-trip to a
// line after the results, and pay a process respawn each time. There the meter
// is said only where the request already carries something else — the user's
// message at the start of a run — and never between a tool's result and the
// model's next step.
func TestMeterLeavesAToolResultsOnlyContinuationAlone(t *testing.T) {
	name := "meter-parked-" + generateRequestID()
	provider.RegisterProvider(provider.ProviderInfo{Name: name, ContinuesOnToolResultsOnly: true},
		func(provider.Config) (provider.Provider, error) {
			return nil, errors.New("not dispatched in this test")
		})
	t.Cleanup(func() { provider.UnregisterProvider(name) })

	w := meterWorker(t, "conv-meter-parked")
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": name, "model": "test"})
	w.setMockResponses([]MockResponse{
		dropCall("tu-1", 1000),
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn", InputTokens: 1200, OutputTokens: 20},
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "again"}}, StopReason: "end_turn", InputTokens: 1300, OutputTokens: 20},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, "drop_context_items", freshContextToolName)

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "go"})
	w.quiesce(t)
	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "more"})
	w.quiesce(t)

	requireLabels(t, "transcript", meterTranscript(w), []string{
		ItemTypeUser,
		ItemTypeMetaToolResult,
		ItemTypeAssistant,
		ItemTypeUser,
		"meter: context 1,200 tokens",
		ItemTypeAssistant,
	})
}

// TestMeterSilentForAProviderKeepingItsOwnHistory: an agent that keeps its own
// history (an ACP agent) is sent only what is new each turn, and Juggler never
// compacts it, so the prompt Juggler measures is not the agent's context and a
// fresh_context would fold a transcript the agent never reads back. Nothing it
// could act on, so it is told nothing, even when fresh_context is offered.
func TestMeterSilentForAProviderKeepingItsOwnHistory(t *testing.T) {
	name := "meter-own-history-" + generateRequestID()
	provider.RegisterProvider(provider.ProviderInfo{Name: name, KeepsOwnHistory: true},
		func(provider.Config) (provider.Provider, error) {
			return nil, errors.New("not dispatched in this test")
		})
	t.Cleanup(func() { provider.UnregisterProvider(name) })

	w := meterWorker(t, "conv-meter-own-history")
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": name, "model": "test"})
	w.setMockResponses([]MockResponse{
		dropCall("tu-1", 1000),
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn", InputTokens: 1200, OutputTokens: 20},
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "again"}}, StopReason: "end_turn", InputTokens: 1300, OutputTokens: 20},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, "drop_context_items", freshContextToolName)

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "go"})
	w.quiesce(t)
	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "more"})
	w.quiesce(t)

	requireLabels(t, "transcript", meterTranscript(w), []string{
		ItemTypeUser,
		ItemTypeMetaToolResult,
		ItemTypeAssistant,
		ItemTypeUser,
		ItemTypeAssistant,
	})
}
