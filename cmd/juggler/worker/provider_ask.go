//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	ycrdt "github.com/skyterra/y-crdt"

	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/jlog"
)

// A provider running an agent loop of its own (an ACP agent) may ask the user
// something mid-call — permission for an action — and block until answered
// (provider.UserAsker). Juggler's own approvals happen between turns; this one
// happens inside one, so it has a path of its own:
//
//  1. callLLMWithSink puts askUser in the call's context, for every call with a
//     stream to show. A hidden call has no user watching and asks nobody.
//  2. askUser, on the provider's goroutine, first asks the engine how Juggler's
//     approval rules rule on the Juggler call the question amounts to
//     (decide-tool-call), when it has one. What they allow or refuse is
//     answered there, with the agent's own allow-once or reject-once, and
//     nothing reaches the document.
//  3. Otherwise it hands the question to the turn's wait loop
//     (turnState.asks). The loop ends the streamed block — so the question
//     stands after what the agent has said so far — registers the waiter, and
//     appends a pending provider-ask item to the turn's thread, carrying
//     Juggler's own approval buttons when the rules ruled it needs the user.
//  4. The browser shows it with those buttons, or the agent's options, and
//     writes the answer as state completed + approvalResponse (the button's
//     value or the option's id), or cancelled; a "don't ask again" saves its
//     Juggler rule first.
//  5. The doc observer (handleItemsChange → resolveProviderAsks) hands the
//     answer to the waiting askUser, which returns it to the provider, a
//     Juggler button as the agent's allow or refusal it stands for.
//
// While a question is open the call's no-output timeout is held off (a user
// deciding is not a provider gone silent) and restarts from the answer. A
// question the provider stops waiting for — its context ended, the call
// returned — is settled cancelled, so it never offers an answer to a turn that
// has moved on.
//
// The item is display and record only: the LLM projection, the reducer and
// search have no case for it, and a provider-ask never parks a thread — the
// call it belongs to is what waits.

// ItemTypeProviderAsk is a question a provider put to the user mid-call. Data
// holds the provider.Ask; State is pending until answered, then completed
// with approvalResponse naming the option chosen, or cancelled.
const ItemTypeProviderAsk = "provider-ask"

var errAskOutlivedWorker = errors.New("worker stopped")

// askRequest is a question on its way to the turn's wait loop. buttons, when
// set, are Juggler's own approval buttons, offered instead of the agent's
// options.
type askRequest struct {
	itemID  string
	ask     provider.Ask
	buttons json.RawMessage
	reply   chan string
}

// askWaiter is a question in the document, waiting for its answer.
type askWaiter struct {
	thread threadContext
	reply  chan string
	t      *turnState
}

// askRegistry holds the open questions by item id, in a one-slot channel owned
// by whoever has taken the map out (with): the turn goroutine adds to it, the
// run loop's observer resolves from it, and the provider goroutine withdraws.
type askRegistry struct{ slot chan map[string]askWaiter }

func newAskRegistry() askRegistry {
	slot := make(chan map[string]askWaiter, 1)
	slot <- map[string]askWaiter{}
	return askRegistry{slot: slot}
}

func (a askRegistry) with(fn func(map[string]askWaiter)) {
	m := <-a.slot
	defer func() { a.slot <- m }()
	fn(m)
}

// The verdicts of a ToolCallDecision.
const (
	verdictApprove = "approve"
	verdictDeny    = "deny"
	verdictPark    = "park"
)

// askUser is the provider.UserAsker of one call in threadID. A question about
// a Juggler tool call (ask.Call) is first ruled on by Juggler's own approval
// rules, as the model's own call in that thread would be: what they approve
// or refuse is answered at once with the agent's own allow or refusal, and
// what they would ask about goes to the user with Juggler's own buttons, so a
// "don't ask again" saves a Juggler rule. Anything else — no call, a call the
// rules cannot rule on, no engine to ask — goes to the user with the agent's
// options. It waits for the answer, or for ctx to end.
func (r *run) askUser(ctx context.Context, threadID string, ask provider.Ask) (provider.AskAnswer, error) {
	var buttons json.RawMessage
	if ask.Call != nil {
		decision, ok := r.decideProviderCall(ctx, threadID, *ask.Call)
		if err := ctx.Err(); err != nil {
			return provider.AskAnswer{}, err
		}
		switch {
		case !ok:
		case decision.Verdict == verdictApprove:
			return provider.AskAnswer{OptionID: agentAllow(ask.Options), ByRules: true}, nil
		case decision.Verdict == verdictDeny:
			return provider.AskAnswer{OptionID: agentReject(ask.Options), ByRules: true, Reason: decision.Reason}, nil
		case decision.Verdict == verdictPark && len(decision.Options) > 0:
			buttons = decision.Options
		}
	}
	choice, err := r.putToUser(ctx, askRequest{itemID: generateItemID(), ask: ask, buttons: buttons, reply: make(chan string, 1)})
	if err != nil {
		return provider.AskAnswer{}, err
	}
	if len(buttons) > 0 {
		choice = agentAnswer(choice, ask.Options)
	}
	return provider.AskAnswer{OptionID: choice}, nil
}

// putToUser puts req to the user through the turn's wait loop and returns the
// option they chose, "" for none.
func (r *run) putToUser(ctx context.Context, req askRequest) (string, error) {
	select {
	case r.t.asks <- req:
	case <-ctx.Done():
		return "", ctx.Err()
	case <-r.done:
		return "", errAskOutlivedWorker
	}
	select {
	case choice := <-req.reply:
		return choice, nil
	case <-ctx.Done():
		r.withdrawProviderAsk(req.itemID)
		return "", ctx.Err()
	case <-r.done:
		return "", errAskOutlivedWorker
	}
}

// decideProviderCall asks the engine how Juggler's rules rule on call in
// threadID. It reports false when there is no engine to ask, or the one asked
// goes away or does not answer within the bound of a turn's wait for it. Run
// on the provider's goroutine: the turn's is waiting on the call, and the run
// loop delivers the reply.
func (r *run) decideProviderCall(ctx context.Context, threadID string, call provider.AskCall) (ToolCallDecision, bool) {
	asked := r.callbacks.engineClientID()
	if asked == "" {
		return ToolCallDecision{}, false
	}
	requestID := generateRequestID()
	reply, unregister := r.engine.toolDecisionReply.register(requestID)
	defer unregister()
	data, err := json.Marshal(DecideToolCallRequest{
		Type:         msgDecideToolCall,
		RequestID:    requestID,
		ThreadItemID: threadID,
		ToolName:     call.Tool,
		ToolInput:    call.Input,
	})
	if err != nil {
		r.log.Error("[worker] marshal decide-tool-call: %v", err)
		return ToolCallDecision{}, false
	}
	started := time.Now()
	r.callbacks.sendToEngine(data)
	check := time.NewTicker(r.contextCheck)
	defer check.Stop()
	for {
		select {
		case raw := <-reply:
			var d ToolCallDecision
			if json.Unmarshal(raw, &d) == nil {
				return d, true
			}
		case <-check.C:
			if r.callbacks.engineClientID() != asked || time.Since(started) > r.contextCeiling {
				r.log.Error("[worker] the rules' ruling on %s went unanswered after %s — asking the user", call.Tool, time.Since(started).Round(time.Millisecond))
				return ToolCallDecision{}, false
			}
		case <-ctx.Done():
			return ToolCallDecision{}, false
		case <-r.done:
			return ToolCallDecision{}, false
		}
	}
}

// agentAnswer is the agent's option a choice among Juggler's buttons stands
// for: "no" its refusal, a "yes" (with or without a rule) its allow, and no
// choice none.
func agentAnswer(choice string, options []provider.AskOption) string {
	switch {
	case choice == "no":
		return agentReject(options)
	case choice == "yes" || strings.HasPrefix(choice, "yes-"):
		return agentAllow(options)
	default:
		return ""
	}
}

// agentAllow is the agent's allow-once option, else the first that neither
// refuses nor allows always, else "" — never an allow-always, which would leave
// a standing rule in the agent's settings that Juggler's rules never see.
func agentAllow(options []provider.AskOption) string {
	for _, o := range options {
		if strings.EqualFold(o.Kind, "allow_once") {
			return o.ID
		}
	}
	for _, o := range options {
		kind := strings.ToLower(o.Kind)
		if !strings.HasPrefix(kind, "reject") && kind != "allow_always" {
			return o.ID
		}
	}
	return ""
}

// agentReject is the agent's reject-once option, else "": never a
// reject-always, for the same reason as agentAllow.
func agentReject(options []provider.AskOption) string {
	for _, o := range options {
		if strings.EqualFold(o.Kind, "reject_once") {
			return o.ID
		}
	}
	return ""
}

// openProviderAsk puts a question in the turn's thread. Turn goroutine only,
// so the question lands in order with the stream around it.
func (r *run) openProviderAsk(req askRequest) {
	data, err := json.Marshal(req.ask)
	if err != nil {
		req.reply <- ""
		return
	}
	r.finalizeStreaming()
	// Registered before it is visible, so no answer can arrive unheard.
	r.providerAsks.with(func(m map[string]askWaiter) {
		m[req.itemID] = askWaiter{thread: r.t.thread, reply: req.reply, t: r.t}
	})
	r.appendTargetMessage(ConversationItem{
		Type:            ItemTypeProviderAsk,
		ItemID:          req.itemID,
		State:           StatePending,
		Summary:         req.ask.Title,
		Data:            data,
		ApprovalOptions: req.buttons,
		Timestamp:       time.Now().Format(time.RFC3339),
	})
}

// hasOpenProviderAsk reports whether this turn has a question waiting.
func (r *run) hasOpenProviderAsk() bool {
	open := false
	r.providerAsks.with(func(m map[string]askWaiter) {
		for _, w := range m {
			if w.t == r.t {
				open = true
				return
			}
		}
	})
	return open
}

// resolveProviderAsks hands each question the user has answered to the
// provider waiting on it. Called from handleItemsChange, on the run loop.
func (r *run) resolveProviderAsks() {
	type resolved struct {
		w      askWaiter
		choice string
	}
	var done []resolved
	r.providerAsks.with(func(m map[string]askWaiter) {
		for id, w := range m {
			state, choice, found := r.readProviderAsk(id)
			if found && state == StatePending {
				continue
			}
			delete(m, id)
			if state != StateCompleted {
				choice = ""
			}
			done = append(done, resolved{w, choice})
		}
	})
	now := time.Now().UnixNano()
	for _, d := range done {
		// The call's no-output timeout counts again from the answer.
		d.w.t.lastOutputAt.Store(now)
		select {
		case d.w.reply <- d.choice:
		default:
		}
	}
}

// readProviderAsk is the state and chosen option of question id, and whether
// it is still in the document.
func (r *run) readProviderAsk(id string) (state, choice string, found bool) {
	r.doc.withYDoc(func() {
		walkAllItems(r.doc.getItems(), "", func(m *ycrdt.YMap, _ string) bool {
			if yMapString(m, keyItemID) != id {
				return false
			}
			state, choice, found = yMapString(m, keyState), yMapString(m, keyApprovalResponse), true
			return true
		})
	})
	return state, choice, found
}

// withdrawProviderAsk settles question id cancelled when nobody waits for its
// answer any longer, unless it was answered meanwhile.
func (r *run) withdrawProviderAsk(id string) {
	var w askWaiter
	var open bool
	r.providerAsks.with(func(m map[string]askWaiter) {
		w, open = m[id]
		delete(m, id)
	})
	if !open {
		return
	}
	if state, _, found := r.readProviderAsk(id); !found || state != StatePending {
		return
	}
	var err error
	if w.thread.itemID != "" {
		err = r.doc.UpdateItemByIDInThread(w.thread.itemID, id, keyState, StateCancelled)
	} else {
		err = r.doc.UpdateItemByID(id, keyState, StateCancelled)
	}
	if err != nil {
		jlog.Debug("[worker] settle abandoned question %s: %v", id, err)
	}
}

// closeProviderAsks settles every question this turn's call left open, as the
// wait for the call ends.
func (r *run) closeProviderAsks() {
	var ids []string
	r.providerAsks.with(func(m map[string]askWaiter) {
		for id, w := range m {
			if w.t == r.t {
				ids = append(ids, id)
			}
		}
	})
	for _, id := range ids {
		r.withdrawProviderAsk(id)
	}
}
