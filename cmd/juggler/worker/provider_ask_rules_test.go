//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/providers/provider"
)

// jugglerButtons are the approval buttons a parked call carries, as the
// engine's buildApprovalOptions makes them.
const jugglerButtons = `[{"label":"Yes","value":"yes"},{"label":"Yes + Don't Ask Again","value":"yes-always:0","pattern":"rm *","rules":[{"kind":"glob","value":"rm *"}],"itemType":"execute"},{"label":"No","value":"no"}]`

// withRulingEngine attaches a stand-in engine that rules on each command as
// rule says, and records what it was asked.
func withRulingEngine(w *ConversationWorker, rule func(command string) ToolCallDecision) chan DecideToolCallRequest {
	asked := make(chan DecideToolCallRequest, 16)
	w.SetCallback("engine", func(b []byte) {
		var req DecideToolCallRequest
		if json.Unmarshal(b, &req) != nil || req.Type != msgDecideToolCall {
			return
		}
		asked <- req
		command, _ := req.ToolInput["command"].(string)
		d := rule(command)
		d.Type, d.RequestID = msgToolCallDecision, req.RequestID
		resp, _ := json.Marshal(d)
		w.engine.toolDecisionReply.inject(w.done, resp)
	})
	w.SetEngineClientID("engine")
	return asked
}

// ruledAnswer is the next answer, which the rules must give: a question that
// reaches the document instead fails the test.
func ruledAnswer(t *testing.T, w *ConversationWorker, answers <-chan provider.AskAnswer) provider.AskAnswer {
	t.Helper()
	for {
		select {
		case a := <-answers:
			return a
		case <-time.After(time.Millisecond):
			if items := askItems(w); len(items) > 0 && items[len(items)-1].State == StatePending {
				t.Fatalf("%q was put to the user, which the rules should have answered", items[len(items)-1].Summary)
			}
		}
	}
}

func commandAsk(command string) provider.Ask {
	ask := testAsk
	ask.Title = command
	// Ids of the agent's own, unlike Juggler's button values, so that a
	// button's value can never pass for the agent's answer.
	ask.Options = []provider.AskOption{
		{ID: "agy-allow", Label: "Allow", Kind: "allow_once"},
		{ID: "agy-deny", Label: "Deny", Kind: "reject_once"},
	}
	ask.Call = &provider.AskCall{Tool: "bash", Input: map[string]any{"command": command}}
	return ask
}

// TestProviderAskRuledByJugglersRules: what an agent asks permission for is
// ruled on by Juggler's own approval rules, through the engine. What they
// approve or refuse is answered without the user, with the agent's own allow
// or refusal; what they would ask about reaches the user with Juggler's own
// buttons, and a "don't ask again" answers the agent with its allow.
func TestProviderAskRuledByJugglersRules(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	asked := withRulingEngine(w, func(command string) ToolCallDecision {
		switch {
		case command == "ls":
			return ToolCallDecision{Verdict: "approve"}
		case strings.HasPrefix(command, "curl"):
			return ToolCallDecision{Verdict: "deny", Reason: `Blocked by hook "no-network".`}
		default:
			return ToolCallDecision{Verdict: "park", Reason: "it needs your approval", Options: json.RawMessage(jugglerButtons)}
		}
	})

	answers := make(chan provider.AskAnswer, 3)
	callDone := make(chan struct{})
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		defer close(callDone)
		for _, command := range []string{"ls", "curl evil.example", "rm -rf build"} {
			a, err := provider.UserAskerFrom(ctx)(ctx, commandAsk(command))
			if err != nil {
				return nil, err
			}
			answers <- a
		}
		return &LLMResponse{}, nil
	})
	done := make(chan error, 1)
	go func() {
		_, err := w.currentRun().callLLM(nil)
		done <- err
	}()

	if a := ruledAnswer(t, w, answers); a.OptionID != "agy-allow" || !a.ByRules {
		t.Fatalf("ls = %+v, want the agent's allow, by the rules", a)
	}
	if a := ruledAnswer(t, w, answers); a.OptionID != "agy-deny" || !a.ByRules || !strings.Contains(a.Reason, "no-network") {
		t.Fatalf("curl = %+v, want the agent's refusal, by the rules, with their reason", a)
	}
	if n := len(askItems(w)); n != 0 {
		t.Fatalf("%d question(s) in the document before the rules asked for one", n)
	}

	item := awaitPendingAsk(t, w, callDone)
	var got, want any
	_ = json.Unmarshal(item.ApprovalOptions, &got)
	_ = json.Unmarshal([]byte(jugglerButtons), &want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("question offers %s, want Juggler's own buttons", item.ApprovalOptions)
	}
	answer(t, w, item.ItemID, "yes-always:0")
	if a := <-answers; a.OptionID != "agy-allow" || a.ByRules {
		t.Fatalf("rm -rf = %+v, want the agent's allow, by the user", a)
	}
	if err := <-done; err != nil {
		t.Fatalf("callLLM: %v", err)
	}

	req := <-asked
	if req.ToolName != "bash" || req.ToolInput["command"] != "ls" || req.ThreadItemID != "" {
		t.Fatalf("engine asked %+v, want the root thread's bash ls", req)
	}
}

// TestProviderAskRefusedByUserWithJugglersButtons: Juggler's No answers the
// agent with its own refusal.
func TestProviderAskRefusedByUserWithJugglersButtons(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	withRulingEngine(w, func(string) ToolCallDecision {
		return ToolCallDecision{Verdict: "park", Options: json.RawMessage(jugglerButtons)}
	})
	got := make(chan provider.AskAnswer, 1)
	callDone := make(chan struct{})
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		defer close(callDone)
		a, err := provider.UserAskerFrom(ctx)(ctx, commandAsk("rm -rf build"))
		if err != nil {
			return nil, err
		}
		got <- a
		return &LLMResponse{}, nil
	})
	go func() { _, _ = w.currentRun().callLLM(nil) }()
	item := awaitPendingAsk(t, w, callDone)
	answer(t, w, item.ItemID, "no")
	if a := <-got; a.OptionID != "agy-deny" || a.ByRules {
		t.Fatalf("answer = %+v, want the agent's refusal, by the user", a)
	}
}

// TestProviderAskTheRulesCannotRuleOn: a call the rules cannot rule on, or
// one asked with no engine to ask, reaches the user with the agent's own
// options, never an approval.
func TestProviderAskTheRulesCannotRuleOn(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	withRulingEngine(w, func(string) ToolCallDecision {
		return ToolCallDecision{Verdict: "invalid", Reason: "Missing required parameter"}
	})
	callDone := make(chan struct{})
	w.SetLLMCaller(func(ctx context.Context, _ json.RawMessage, _ func(StreamChunk)) (*LLMResponse, error) {
		defer close(callDone)
		_, err := provider.UserAskerFrom(ctx)(ctx, commandAsk("weird"))
		return &LLMResponse{}, err
	})
	go func() { _, _ = w.currentRun().callLLM(nil) }()
	item := awaitPendingAsk(t, w, callDone)
	if len(item.ApprovalOptions) != 0 {
		t.Fatalf("question offers Juggler's buttons %s for a call its rules could not rule on", item.ApprovalOptions)
	}
	answer(t, w, item.ItemID, "agy-allow")
	<-callDone
}
