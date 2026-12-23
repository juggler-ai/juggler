//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/attention"
)

var testAsk = provider.Ask{Title: "rm -rf build", Kind: "execute", Agent: "Antigravity", Options: []provider.AskOption{
	{ID: "ok", Label: "Allow once", Kind: "allow_once"},
	{ID: "no", Label: "Reject", Kind: "reject_once"},
}}

// askItems is every provider-ask item in the root, in order.
func askItems(w *ConversationWorker) []ConversationItem {
	var out []ConversationItem
	for _, it := range w.doc.GetItems() {
		if it.Type == ItemTypeProviderAsk {
			out = append(out, it)
		}
	}
	return out
}

// awaitPendingAsk waits for the provider's question to reach the document,
// for as long as the call that asks it is still running.
func awaitPendingAsk(t *testing.T, w *ConversationWorker, callDone <-chan struct{}) ConversationItem {
	t.Helper()
	for {
		if items := askItems(w); len(items) > 0 && items[0].State == StatePending {
			return items[0]
		}
		select {
		case <-callDone:
			t.Fatal("the call ended without the question reaching the document")
		case <-time.After(time.Millisecond):
		}
	}
}

// answer is the user choosing optionID on the question, as the browser writes
// it, followed by the observer the write wakes.
func answer(t *testing.T, w *ConversationWorker, itemID, optionID string) {
	t.Helper()
	if err := w.doc.UpdateItemByID(itemID, keyApprovalResponse, optionID); err != nil {
		t.Fatal(err)
	}
	if err := w.doc.UpdateItemByID(itemID, keyState, StateCompleted); err != nil {
		t.Fatal(err)
	}
	w.currentRun().resolveProviderAsks()
}

// TestProviderAskReachesTheUserAndBack: a provider that asks mid-call gets a
// pending question in the turn's thread, carrying the agent's options, and
// is handed the option the user chose.
func TestProviderAskReachesTheUserAndBack(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()

	asked := make(chan struct{})
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		defer close(asked)
		ask := provider.UserAskerFrom(ctx)
		if ask == nil {
			t.Error("the call carries no asker")
			return &LLMResponse{}, nil
		}
		a, err := ask(ctx, testAsk)
		if err != nil {
			return nil, err
		}
		return &LLMResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: "chose " + a.OptionID}}}, nil
	})

	type result struct {
		resp *LLMResponse
		err  error
	}
	done := make(chan result, 1)
	go func() {
		resp, err := w.currentRun().callLLM(nil)
		done <- result{resp, err}
	}()

	item := awaitPendingAsk(t, w, asked)
	var data provider.Ask
	if err := json.Unmarshal(item.Data, &data); err != nil || data.Title != "rm -rf build" || len(data.Options) != 2 || data.Options[1].Kind != "reject_once" {
		t.Fatalf("question data = %s (%v)", item.Data, err)
	}
	answer(t, w, item.ItemID, "ok")

	r := <-done
	if r.err != nil {
		t.Fatalf("callLLM: %v", r.err)
	}
	if len(r.resp.Blocks) != 1 || r.resp.Blocks[0].Content != "chose ok" {
		t.Fatalf("response = %+v, want the provider handed the user's choice", r.resp.Blocks)
	}
	if got := askItems(w)[0].State; got != StateCompleted {
		t.Fatalf("question state = %q, want it left answered", got)
	}
}

// TestProviderAskHoldsTheTimeoutOff: a user deciding is not a provider gone
// silent — the call's no-output timeout does not run out while a question is
// open.
func TestProviderAskHoldsTheTimeoutOff(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.llmTimeout = 20 * time.Millisecond

	asked := make(chan struct{})
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		defer close(asked)
		a, err := provider.UserAskerFrom(ctx)(ctx, testAsk)
		if err != nil {
			return nil, err
		}
		return &LLMResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: a.OptionID}}}, nil
	})
	done := make(chan error, 1)
	go func() {
		_, err := w.currentRun().callLLM(nil)
		done <- err
	}()
	item := awaitPendingAsk(t, w, asked)
	// Many timeouts' worth of deciding.
	time.Sleep(10 * w.llmTimeout)
	answer(t, w, item.ItemID, "no")
	if err := <-done; err != nil {
		t.Fatalf("callLLM: %v — the timeout ran out while the user was deciding", err)
	}
}

// TestProviderAskLeftOpenIsCancelled: a question the call stopped waiting for
// is settled cancelled when the call ends, so no answer can be given to a turn
// that has moved on.
func TestProviderAskLeftOpenIsCancelled(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()

	release := make(chan struct{})
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		askCtx, cancel := context.WithCancel(ctx)
		go func() { <-release; cancel() }()
		if _, err := provider.UserAskerFrom(ctx)(askCtx, testAsk); err == nil {
			t.Error("an abandoned question returned an answer")
		}
		return &LLMResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: "gave up"}}}, nil
	})
	done := make(chan error, 1)
	go func() {
		_, err := w.currentRun().callLLM(nil)
		done <- err
	}()
	// The provider gives up only when released, so the question's arrival is
	// the only thing to wait on.
	awaitPendingAsk(t, w, make(chan struct{}))
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("callLLM: %v", err)
	}
	if got := askItems(w)[0].State; got != StateCancelled {
		t.Fatalf("question state = %q, want cancelled", got)
	}
}

// TestHiddenCallsAskNobody: a call with no stream to show — a compaction, an
// out-of-band completion — carries no asker, so a provider falls back to its
// own answer rather than parking a question nobody is shown.
func TestHiddenCallsAskNobody(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		if provider.UserAskerFrom(ctx) != nil {
			t.Error("a hidden call carries an asker")
		}
		return &LLMResponse{}, nil
	})
	if _, err := w.currentRun().callLLMWithSink(nil, nil); err != nil {
		t.Fatal(err)
	}
}

// TestPendingAskNeedsTheUser: a question waiting on the user puts the
// conversation's tab in the waiting state, as a pending approval does.
func TestPendingAskNeedsTheUser(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	data, _ := json.Marshal(testAsk)
	w.doc.InsertMessage(0, ConversationItem{
		Type: ItemTypeProviderAsk, ItemID: "ask-1", State: StatePending, Data: data,
		Timestamp: time.Now().Format(time.RFC3339),
	})
	e := attentionNow(w, attention.Entry{}, time.Now())
	if e.State != attention.Waiting || e.Wait != attention.Approval || e.Excerpt == "" {
		t.Fatalf("attention = %+v, want waiting with what is asked", e)
	}
}
