//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"

	ycrdt "github.com/skyterra/y-crdt"
)

// TestWakeFoldCooldown verifies a machine that wakes repeatedly does not fold on
// every notification: a second wake inside the cooldown is ignored even when the
// conversation is over the threshold again.
func TestWakeFoldCooldown(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	feedCompactionContextAndTools(w)
	w.SetWindowResolver(func(ModelConfig) ContextWindowInfo {
		return ContextWindowInfo{WindowTokens: 20_000, ReserveTokens: 2_000}
	})
	calls := 0
	w.SetLLMCaller(func(_ context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		calls++
		return &LLMResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: "short summary"}}}, nil
	})
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		arr := w.doc.ensureItems()
		for i := 0; i < 10; i++ {
			arr.Push(ycrdt.ArrayAny{conversationItemToYMap(ConversationItem{
				Type: ItemTypeUser, ItemID: generateItemID(), Content: strings.Repeat("x", 2_000),
			})})
		}
	}, w.doc.authorID)

	r.handleWakeFold(wakeFoldRequest{awayMs: 3_600_000, at: 1_000_000})
	first := r.t.wakeFoldAt.Load()
	if first == 0 || calls == 0 {
		t.Fatalf("the first wake did not fold: foldAt=%d calls=%d", first, calls)
	}
	folded := calls

	// Grow it back over the threshold and wake again inside the cooldown.
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		w.doc.ensureItems().Push(ycrdt.ArrayAny{conversationItemToYMap(ConversationItem{
			Type: ItemTypeUser, ItemID: generateItemID(), Content: strings.Repeat("y", 20_000),
		})})
	}, w.doc.authorID)
	r.handleWakeFold(wakeFoldRequest{awayMs: 3_600_000, at: 1_000_000 + wakeFoldCooldown.Milliseconds() - 1})
	if calls != folded {
		t.Fatalf("a wake inside the cooldown folded again: %d calls, want %d", calls, folded)
	}
}

// TestWakeFoldFoldsAnOversizedConversation verifies the behaviour the sleep
// case exists for: a conversation over wakeFoldFraction of its window is folded
// when the machine wakes, so the next task starts on a small history. Without
// this a machine that only ever sleeps never compacts — the app is never
// restarted, and no message was sent while the conversation was too large.
func TestWakeFoldFoldsAnOversizedConversation(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	feedCompactionContextAndTools(w)
	w.SetWindowResolver(func(ModelConfig) ContextWindowInfo {
		return ContextWindowInfo{WindowTokens: 20_000, ReserveTokens: 2_000}
	})
	w.SetLLMCaller(func(_ context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		return &LLMResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: "short summary"}}}, nil
	})

	// 40k characters of user/assistant pairs is well over the 15k-token wake
	// threshold of the 20k window, and folds into a handful of items.
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		arr := w.doc.ensureItems()
		for i := 0; i < 20; i++ {
			typ := ItemTypeUser
			if i%2 == 1 {
				typ = ItemTypeAssistant
			}
			arr.Push(ycrdt.ArrayAny{conversationItemToYMap(ConversationItem{
				Type: typ, ItemID: generateItemID(), Content: strings.Repeat("x", 2_000),
			})})
		}
	}, w.doc.authorID)

	before := len(w.doc.GetItems())
	r.handleWakeFold(wakeFoldRequest{awayMs: 3_600_000, at: 1})

	after := w.doc.GetItems()
	if len(after) >= before {
		t.Fatalf("items = %d after the wake, want fewer than the %d before it", len(after), before)
	}
	found := false
	for _, it := range after {
		if summarizedCompactionThread(it) || pendingCompactionFold(it) {
			found = true
		}
	}
	if !found {
		t.Fatal("the wake folded nothing: no compaction thread was written")
	}
}

// TestWakeFoldLeavesASmallConversationAlone verifies the other half: a wake on
// a conversation with room to spare does no work at all.
func TestWakeFoldLeavesASmallConversationAlone(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()
	r.storeState(StateIdle)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	w.SetWindowResolver(func(ModelConfig) ContextWindowInfo {
		return ContextWindowInfo{WindowTokens: 200_000, ReserveTokens: 20_000}
	})
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		w.doc.ensureItems().Push(ycrdt.ArrayAny{conversationItemToYMap(ConversationItem{
			Type: ItemTypeUser, ItemID: generateItemID(), Content: "a short history",
		})})
	}, w.doc.authorID)

	before := len(w.doc.GetItems())
	r.handleWakeFold(wakeFoldRequest{awayMs: 3_600_000, at: 1})
	if got := len(w.doc.GetItems()); got != before {
		t.Fatalf("a wake with room to spare changed %d items into %d", before, got)
	}
	if r.t.wakeFoldAt.Load() != 0 {
		t.Fatal("a wake below the threshold recorded a fold")
	}
}

// TestMeasuredFreezeOnlyCountsLongGaps verifies the fallback path for machines
// whose OS does not report a wake: a short measured gap is not a wake, a long
// one is.
func TestMeasuredFreezeOnlyCountsLongGaps(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	r := w.currentRun()

	r.noteMeasuredFreeze([]freezeSpan{{endMs: 1000, ms: 5_000}})
	select {
	case req := <-r.t.wakeFold:
		t.Fatalf("a %dms gap was taken for a wake: %+v", 5_000, req)
	default:
	}
	r.noteMeasuredFreeze([]freezeSpan{{endMs: 2000, ms: 3 * 60 * 1000}})
	select {
	case req := <-r.t.wakeFold:
		if req.awayMs != 3*60*1000 {
			t.Fatalf("wake carried %dms, want the measured gap", req.awayMs)
		}
	default:
		t.Fatal("a three-minute gap was not taken for a wake")
	}
}
