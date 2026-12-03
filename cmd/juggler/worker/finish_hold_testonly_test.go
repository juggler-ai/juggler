//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

// Tests for finish_hold.go. They need the scripted provider, so a test-capable
// build.

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const testHoldSource = "test hold"

// finishHoldHarness is a worker whose engine offers one delegating tool, says a
// beforeFinish hook is registered, and answers each finish with onAsk.
type finishHoldHarness struct {
	*ConversationWorker
	asks chan RunFinishHooksRequest
}

// newFinishHoldHarness builds the harness. A nil onAsk holds every finish it is
// asked about, so that only the worker's own limits can stop a run being held.
func newFinishHoldHarness(t *testing.T, finishHooks bool, mocks []MockResponse, onAsk func(*ConversationWorker, int) []FinishHold) finishHoldHarness {
	t.Helper()
	w := NewConversationWorker("conv-finish-hold", "user:test")
	t.Cleanup(func() { w.doc.Destroy() })
	h := finishHoldHarness{w, make(chan RunFinishHooksRequest, 32)}

	initPayload, err := json.Marshal(InitMessage{
		Type:         "init",
		Conversation: SerializedConversation{ID: "conv-finish-hold"},
		Config:       WorkerConfig{ProjectPath: t.TempDir()},
	})
	if err != nil {
		t.Fatalf("marshal init: %v", err)
	}
	w.currentRun().handleInit(initPayload)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	w.doc.SetMetadata(metaUnattended, true)

	asked := 0
	w.SetCallback("engine", func(b []byte) {
		var req RunFinishHooksRequest
		if json.Unmarshal(b, &req) != nil {
			return
		}
		switch req.Type {
		case msgBuildSubthreadSpec:
			resp, _ := json.Marshal(BuildSubthreadSpecResponse{
				Type: msgBuildSubthreadSpecResponse, RequestID: req.RequestID,
				Spec: &SubthreadSpec{Goal: "child", Prompt: "do the child's work"},
			})
			w.engine.subthreadSpecReply.inject(w.done, resp)
		case msgRunFinishHooks:
			asked++
			h.asks <- req
			holds := []FinishHold{{Source: testHoldSource, Text: "look again"}}
			if onAsk != nil {
				holds = onAsk(w, asked)
			}
			resp, _ := json.Marshal(FinishHooksResponse{Type: msgFinishHooksResponse, RequestID: req.RequestID, Holds: holds})
			w.engine.finishHooksReply.inject(w.done, resp)
		}
	})
	w.SetEngineClientID("engine")

	ctxResp, _ := json.Marshal(RenderContextItemsResponse{Type: msgRenderContextItemsResponse, SystemPrompt: "sys"})
	toolsResp, _ := json.Marshal(ToolsResultMessage{
		Type:        msgToolsResult,
		FinishHooks: finishHooks,
		Tools: []ToolDefinition{{
			Name: "WebFetch", Category: "read", DelegatesToSubthread: true, InputSchema: json.RawMessage(`{"type":"object"}`),
		}},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	go func() {
		for w.engine.contextReply.inject(stop, ctxResp) {
		}
	}()
	go func() {
		for w.engine.toolsReply.inject(stop, toolsResp) {
		}
	}()

	w.setMockResponses(mocks)
	return h
}

// taken returns the finishes the engine has been asked about.
func (h finishHoldHarness) taken() []RunFinishHooksRequest {
	var out []RunFinishHooksRequest
	for {
		select {
		case req := <-h.asks:
			out = append(out, req)
		default:
			return out
		}
	}
}

func says(text string) MockResponse {
	return MockResponse{Blocks: []LLMResponseBlock{textBlock(text)}, StopReason: "end_turn"}
}

func delegates(id string) MockResponse {
	return MockResponse{
		Blocks:     []LLMResponseBlock{{Type: "tool_use", ID: id, Name: "WebFetch", Input: json.RawMessage(`{}`)}},
		StopReason: "tool_use",
	}
}

// held counts the hold reminders standing in items.
func held(items []ConversationItem) int {
	n := 0
	for _, it := range items {
		if it.Type == ItemTypeSystemReminder && it.Source == testHoldSource {
			n++
		}
	}
	return n
}

// A run that ends is held once, told why, and its second answer is its last:
// the hook would hold every finish if it were asked.
func TestFinishIsHeldOnce(t *testing.T) {
	h := newFinishHoldHarness(t, true, []MockResponse{says("first"), says("second"), says("SURPLUS")}, nil)
	h.driveStrategyLoop(t, "do it", false)

	if n := h.mock().remaining(); n != 1 {
		t.Fatalf("leftover responses = %d, want 1 (the answer and one second look)", n)
	}
	items := h.doc.GetItems()
	if held(items) != 1 || selectThreadFallbackResult(items) != "second" {
		t.Errorf("held %d time(s), ending on %q; want once, ending on the second answer", held(items), selectThreadFallbackResult(items))
	}
	asks := h.taken()
	if len(asks) != 1 || asks[0].Run != runKindUnattended || asks[0].FinalText != "first" {
		t.Errorf("asks = %+v, want one, for the unattended run's first answer", asks)
	}

	// The next message is a run of its own.
	h.setMockResponses([]MockResponse{says("third"), says("fourth"), says("SURPLUS")})
	h.driveStrategyLoop(t, "and this", false)
	if n := h.mock().remaining(); n != 1 {
		t.Errorf("leftover responses after a second run = %d, want 1: it is held too", n)
	}
}

// A hold is spent for the run, not for the dispatch: the second look calls a tool
// the run parks on, and the dispatch that resumes it is not held again. The
// children it parks on are runs of their own, started by the reducer's walk, and
// each is held once with its second answer going to the parent.
func TestFinishHoldIsOncePerRunAcrossToolCalls(t *testing.T) {
	h := newFinishHoldHarness(t, true, []MockResponse{
		delegates("tu-1"), says("child one, first"), says("child one, second"),
		says("root, first"),
		delegates("tu-2"), says("child two, first"), says("child two, second"),
		says("root, second"),
		says("SURPLUS"),
	}, nil)
	h.driveStrategyLoop(t, "do it", false)

	if n := h.mock().remaining(); n != 1 {
		t.Fatalf("leftover responses = %d, want 1", n)
	}
	if n := held(h.doc.GetItems()); n != 1 {
		t.Errorf("the root run was held %d times, want once", n)
	}
	var kinds []string
	for _, ask := range h.taken() {
		kinds = append(kinds, string(ask.Run)+":"+strings.Join(ask.ToolsUsed, ","))
	}
	if got := strings.Join(kinds, " "); got != "subagent: unattended:WebFetch subagent:" {
		t.Errorf("asked about %q, want each child and the root once", got)
	}
	results := map[string]string{}
	for _, m := range h.currentRun().buildMessages(nil) {
		if m["type"] == "tool-result" {
			id, _ := m["toolUseId"].(string)
			results[id], _ = m["content"].(string)
		}
	}
	if !strings.Contains(results["tu-1"], "child one, second") || !strings.Contains(results["tu-2"], "child two, second") {
		t.Errorf("the parent read %v, want each child's second answer", results)
	}
}

// The other way a sub-thread reaches the model: the doc-driven pickup. A fold
// takes the same pickup and is never held.
func TestFinishHoldOnPickedUpThreads(t *testing.T) {
	for _, tc := range []struct {
		name  string
		opts  threadOpts
		asks  int
		final string
	}{
		{"a thread", threadOpts{goal: "g", needsStrategyRun: true, userMessage: "do it"}, 1, "second"},
		{"a fold", threadOpts{goal: "g", needsStrategyRun: true, noAutoSelect: true, boundedCompaction: true, userMessage: "history"}, 0, "first"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newFinishHoldHarness(t, true, []MockResponse{says("first"), says("second"), says("SURPLUS")}, nil)
			id := insertThreadWithOpts(h.ConversationWorker, tc.opts)
			h.quiesce(t)
			if n := len(h.taken()); n != tc.asks {
				t.Errorf("asked about %d finish(es), want %d", n, tc.asks)
			}
			if got, _ := h.doc.GetThreadYMap(id).Get("result").(string); !strings.Contains(got, tc.final) {
				t.Errorf("thread result = %q, want %q", got, tc.final)
			}
		})
	}
}

// Until the second look says or does something, the first answer stands: a run
// that had finished is not made a failed one by looking again.
func TestFirstAnswerStandsWhenTheSecondLookFails(t *testing.T) {
	const providerError = "400 invalid_request_error: no"
	for name, second := range map[string]MockResponse{
		"provider error":         {Error: providerError},
		"error part-way through": {Blocks: []LLMResponseBlock{textBlock("half an ans")}, Error: providerError},
		"nothing said":           {Blocks: []LLMResponseBlock{thinkingBlock("hmm")}, StopReason: "end_turn"},
		"cut off while thinking": {Blocks: []LLMResponseBlock{thinkingBlock("hmm")}, StopReason: "max_tokens"},
		"refused":                {Blocks: []LLMResponseBlock{textBlock("I can't")}, StopReason: "refusal"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newFinishHoldHarness(t, true, []MockResponse{says("first"), second, says("SURPLUS")}, nil)
			h.driveStrategyLoop(t, "do it", false)

			if n := h.mock().remaining(); n != 1 {
				t.Fatalf("leftover responses = %d, want 1 (the second look is not retried)", n)
			}
			items := h.doc.GetItems()
			if got := items[len(items)-1]; got.Type != ItemTypeAssistant || got.Content != "first" {
				t.Errorf("the run ends on %s %q, want the first answer and nothing after it", got.Type, got.Content)
			}
			if h.hasActiveRun() {
				t.Error("the run left a claim behind")
			}
		})
	}
}

// A Pause during the second look's backoff finishes the run on its first answer.
// Rested as paused, the run would never settle: the reducer does not restart a
// thread whose last message is the assistant's.
func TestPauseDuringTheSecondLookFinishesTheRun(t *testing.T) {
	h := newFinishHoldHarness(t, true, []MockResponse{says("first"), {Error: "connection reset by peer"}, says("SURPLUS")}, nil)
	stop := make(chan struct{})
	defer close(stop)
	h.SetCallback("client", func(b []byte) {
		var status StatusMessage
		if json.Unmarshal(b, &status) != nil || status.Status != "retrying" {
			return
		}
		h.storePoliteStops(func(next map[string]bool) { next[""] = true })
		go func() {
			for {
				select {
				case <-stop:
					return
				case <-time.After(time.Millisecond):
					h.nudgePoliteStop()
				}
			}
		}()
	})
	id := insertThreadWithOpts(h.ConversationWorker, threadOpts{goal: "g", needsStrategyRun: true, userMessage: "do it"})
	h.quiesce(t)

	if n := h.mock().remaining(); n != 1 {
		t.Fatalf("leftover responses = %d, want 1", n)
	}
	if got, _ := h.doc.GetThreadYMap(id).Get("result").(string); got != "first" {
		t.Errorf("thread result = %q, want the first answer", got)
	}
	if n := held(threadItems(h.ConversationWorker, id)); n != 0 {
		t.Errorf("%d hold reminder(s) left behind", n)
	}
}

// Runs the engine is never asked about.
func TestFinishesThatAreNotHeld(t *testing.T) {
	for _, tc := range []struct {
		name        string
		finishHooks bool
		first       MockResponse
		setup       func(w *ConversationWorker)
	}{
		{"no hook registered", false, says("first"), nil},
		{"an agent run", true, says("first"), func(w *ConversationWorker) { w.doc.SetMetadata(metaNoFinishHooks, true) }},
		{"at the spend ceiling", true, MockResponse{Blocks: []LLMResponseBlock{textBlock("first")}, StopReason: "end_turn", InputTokens: 100},
			func(w *ConversationWorker) { w.SetSpendLimit(func() int64 { return 50 }) }},
		{"an answer cut off", true, MockResponse{Blocks: []LLMResponseBlock{textBlock("first")}, StopReason: "max_tokens"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newFinishHoldHarness(t, tc.finishHooks, []MockResponse{tc.first, says("SURPLUS")}, nil)
			if tc.setup != nil {
				tc.setup(h.ConversationWorker)
			}
			h.driveStrategyLoop(t, "do it", false)
			if asks, left := len(h.taken()), h.mock().remaining(); asks != 0 || left != 1 {
				t.Errorf("asked %d time(s) with %d response(s) left, want 0 and 1", asks, left)
			}
		})
	}
}

// A child near its run budget is asked to report, not to look again.
func TestFinishNearTheRunBudgetIsNotHeld(t *testing.T) {
	h := newFinishHoldHarness(t, true, []MockResponse{
		delegates("tu-1"),
		{Blocks: []LLMResponseBlock{textBlock("child")}, StopReason: "end_turn", InputTokens: 900},
		says("root, first"), says("root, second"), says("SURPLUS"),
	}, nil)
	h.SetRunBudget(func() int64 { return 1000 })
	h.driveStrategyLoop(t, "do it", false)
	asks := h.taken()
	if len(asks) != 1 || asks[0].Run != runKindUnattended {
		t.Errorf("asks = %+v, want the root's alone", asks)
	}
}

// What happens while the hooks are deciding outranks what they decide.
func TestFinishHoldYieldsToWhatHappensMeanwhile(t *testing.T) {
	hold := []FinishHold{{Source: testHoldSource, Text: "look again"}}
	for _, tc := range []struct {
		name      string
		meanwhile func(w *ConversationWorker)
	}{
		{"pause", func(w *ConversationWorker) {
			w.storePoliteStops(func(next map[string]bool) { next[""] = true })
		}},
		{"stop", func(w *ConversationWorker) {
			for _, e := range w.sched.runs() {
				w.runFor(e.t).acceptCancel()
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newFinishHoldHarness(t, true, []MockResponse{says("first"), says("SURPLUS")}, func(w *ConversationWorker, _ int) []FinishHold {
				tc.meanwhile(w)
				return hold
			})
			h.driveStrategyLoop(t, "do it", false)
			if asks, left := len(h.taken()), h.mock().remaining(); asks != 1 || left != 1 || held(h.doc.GetItems()) != 0 {
				t.Errorf("asked %d time(s), %d response(s) left, held %d; want 1, 1 and 0", asks, left, held(h.doc.GetItems()))
			}
		})
	}

	t.Run("queued message", func(t *testing.T) {
		h := newFinishHoldHarness(t, true, []MockResponse{says("first"), says("answer"), says("SURPLUS")}, func(w *ConversationWorker, n int) []FinishHold {
			if n > 1 {
				return nil
			}
			w.enqueuePendingMessage("", UserMessageInput{Text: "one more thing"})
			return hold
		})
		h.driveStrategyLoop(t, "do it", false)
		items := h.doc.GetItems()
		if h.mock().remaining() != 1 || held(items) != 0 || selectThreadFallbackResult(items) != "answer" {
			t.Errorf("%d response(s) left, held %d, ending on %q; want the queued message answered instead",
				h.mock().remaining(), held(items), selectThreadFallbackResult(items))
		}
	})
}
