//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	ycrdt "github.com/skyterra/y-crdt"

	"juggler/cmd/juggler/providers/provider"
)

// TestCompactRefusedForAnAgentThatKeepsItsHistory: a conversation on an agent
// that keeps the conversation's history itself (an ACP agent) is never
// compacted by Juggler. A fold would summarize a transcript the agent never
// reads back, and the summary would be asked of the agent as a prompt of
// Juggler's own making. /compact refuses, says why, and sends nothing.
func TestCompactRefusedForAnAgentThatKeepsItsHistory(t *testing.T) {
	name := "keeps-history-" + generateRequestID()
	provider.RegisterProvider(provider.ProviderInfo{Name: name, KeepsOwnHistory: true},
		func(provider.Config) (provider.Provider, error) {
			return nil, errors.New("not dispatched in this test")
		})
	t.Cleanup(func() { provider.UnregisterProvider(name) })

	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": name, "model": "test"})
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		arr := w.doc.ensureItems()
		arr.Push(ycrdt.ArrayAny{conversationItemToYMap(ConversationItem{Type: ItemTypeUser, ItemID: generateItemID(), Content: "hello"})})
	}, w.doc.authorID)
	var calls atomic.Int32
	w.SetLLMCaller(func(context.Context, json.RawMessage, func(StreamChunk)) (*LLMResponse, error) {
		calls.Add(1)
		return &LLMResponse{}, nil
	})

	waitAck := captureAck(t, w, "client-1", "a1")
	w.currentRun().handleCompact(json.RawMessage(`{"type":"compact","ackId":"a1","queueIfBusy":true}`))
	w.quiesce(t)

	result, _ := waitAck()["result"].(map[string]any)
	if folded, _ := result["folded"].(bool); folded || result["queued"] != nil {
		t.Fatalf("ack result = %v, want it refused, neither folded nor queued", result)
	}
	if msg, _ := result["error"].(string); !strings.Contains(msg, "its own") {
		t.Fatalf("ack error = %q, want it to say the agent keeps its own history", msg)
	}
	if n := calls.Load(); n != 0 {
		t.Fatalf("%d call(s) sent to the agent, want none", n)
	}
	if len(w.doc.GetItems()) != 1 {
		t.Fatalf("root = %d items, want it unfolded", len(w.doc.GetItems()))
	}
}
