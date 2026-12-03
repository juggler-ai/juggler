//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"time"

	"juggler/cmd/juggler/providers/provider"
)

// Holding a finish.
//
// A run that is about to end on the agent's answer can be held open for one more
// turn by a beforeFinish hook (web/sdk/hook-type.js). Hooks decide what is worth
// a second look; the limits are here, where no hook can loosen them:
//
//   - A run is held at most once, however many hooks hold it and however many
//     dispatches the extra turn's tools take.
//   - A hold never outranks the user or a limit (mayHoldFinish), asked both
//     before the hooks are and after they answer.
//   - The run had finished, so a hold may only improve on that. Until the extra
//     turn says or does something, the first answer stands: anything else that
//     turn comes to takes the hold back out (withdrawFinishHold) and the run
//     ends where it would have.

// finishHoldState is what one run's hold amounts to. Like runBudgetState it is
// turn state, carried between the run's dispatches by turnBoundary.
type finishHoldState struct {
	// starter is the message that began the run, for a thread that records its
	// runs; "" at the root. See bindFinishHold.
	starter string
	// held records that the run has had its one hold.
	held bool
	// unanswered is the hold's reminder items, until the turn they asked for has
	// said or done something.
	unanswered []string
	// toolsUsed is the tools the run has called, by name. Kept here rather than
	// read from the transcript, which a compaction may have folded.
	toolsUsed map[string]bool
}

// bindFinishHold starts a fresh state when the loop is starting a new run rather
// than resuming one. A sub-thread's run is named by the message that began it.
// The root records no runs, so there a dispatch resumes one exactly when it
// follows a batch of tools; that holds however the last run ended, including a
// Stop while it was parked, which no turn is live to see.
func (r *run) bindFinishHold(explicitContinuation bool) {
	starter := r.currentRunStarterID(r.t.thread.itemID)
	if starter != "" {
		if starter == r.t.finishHold.starter {
			return
		}
	} else if !explicitContinuation && r.followsToolBatch() {
		return
	}
	r.t.finishHold = finishHoldState{starter: starter}
}

// followsToolBatch reports whether the run's thread ends on dispatched work.
func (r *run) followsToolBatch() bool {
	var items []ConversationItem
	if id := r.t.thread.itemID; id != "" {
		items = r.doc.GetReducerItemsFromArray(r.doc.GetThreadItemsArray(id))
	} else {
		items = r.doc.GetReducerItems()
	}
	return len(currentBatch(effectiveItems(items))) > 0
}

// noteToolUsed records a tool the run called, for the hooks that match on it.
func (r *run) noteToolUsed(name string) {
	if r.t.finishHold.toolsUsed == nil {
		r.t.finishHold.toolsUsed = map[string]bool{}
	}
	r.t.finishHold.toolsUsed[name] = true
}

// holdFinish asks the beforeFinish hooks about a run ending on response, and
// reports whether the run goes on: its thread then ends on what they want the
// model told.
func (r *run) holdFinish(response *LLMResponse) bool {
	if !r.t.finishHooks || r.t.finishHold.held || !hasAssistantText(response) ||
		response.StopReason == provider.StopReasonMaxTokens || response.StopReason == provider.StopReasonRefusal ||
		!r.mayHoldFinish() {
		return false
	}
	holds := r.askFinishHooks(response)
	if len(holds) == 0 || !r.mayHoldFinish() {
		return false
	}
	r.t.finishHold.held = true
	// What the last call streamed is the answer being held, and is the run's to
	// keep whatever becomes of the next one (withdrawFinishHold).
	r.t.attemptOutput = nil
	var sources []string
	for _, hold := range holds {
		item := ConversationItem{
			Type:      ItemTypeSystemReminder,
			ItemID:    generateItemID(),
			Content:   hold.Text,
			Source:    hold.Source,
			Timestamp: time.Now().Format(time.RFC3339),
		}
		r.appendTargetMessage(item)
		r.t.finishHold.unanswered = append(r.t.finishHold.unanswered, item.ItemID)
		sources = append(sources, hold.Source)
	}
	r.batcher.Flush()
	r.log.Info("[worker] thread %q held open for one more turn by: %s", r.t.thread.itemID, strings.Join(sources, ", "))
	return true
}

// mayHoldFinish reports whether anything outranks a hold: a Stop, a Pause, a
// message waiting to be answered, a spending limit close enough to matter, or a
// thread that is never held.
func (r *run) mayHoldFinish() bool {
	threadID := r.t.thread.itemID
	if r.loadState() == StateCancelling || r.stopping() || r.politeStopCovers(threadID) ||
		r.hasPromotablePending(threadID, restDrain(r.clock.Now())) {
		return false
	}
	if r.runBudgetNearlySpent() || r.spendCeilingReached() {
		return false
	}
	if skip, _ := r.doc.GetMetadata(metaNoFinishHooks).(bool); skip {
		return false
	}
	return !r.threadIsReadOnly(threadID) && (threadID == "" || !r.isBoundedCompactionThread(threadID))
}

// runKind is who this run is for, as the hooks are told it.
func (r *run) runKind() runKind {
	threadID := r.t.thread.itemID
	switch {
	case threadID == "" && r.unattended():
		return runKindUnattended
	case threadID == "" || r.doc.threadFlag(threadID, keyCanSpawnThreads):
		return runKindChat
	default:
		return runKindSubagent
	}
}

// askFinishHooks puts the finish to the engine, where hooks run, and returns the
// holds. The engine bounds each hook, so the wait is bounded by the engine: it
// ends when the one that was asked goes away, as the wait for a turn's context
// does (ContextTimeout). No answer lets the run finish.
func (r *run) askFinishHooks(response *LLMResponse) []FinishHold {
	var text strings.Builder
	for _, block := range response.Blocks {
		if block.Type == provider.ContentBlockTypeText {
			text.WriteString(block.Content)
		}
	}
	requestID := generateRequestID()
	reply, unregister := r.engine.finishHooksReply.register(requestID)
	defer unregister()
	data, err := json.Marshal(RunFinishHooksRequest{
		Type:         msgRunFinishHooks,
		RequestID:    requestID,
		ThreadItemID: r.t.thread.itemID,
		Run:          r.runKind(),
		ToolsUsed:    append([]string{}, slices.Sorted(maps.Keys(r.t.finishHold.toolsUsed))...),
		FinalText:    text.String(),
	})
	if err != nil {
		r.log.Error("[worker] marshal run-finish-hooks: %v", err)
		return nil
	}
	asked := r.callbacks.engineClientID()
	started := time.Now()
	r.callbacks.sendToEngine(data)

	match := func(raw json.RawMessage) ([]FinishHold, bool) {
		var resp FinishHooksResponse
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, false
		}
		return resp.Holds, true
	}
	for {
		if holds, ok := waitForEngineReply(r, reply, r.contextCheck, match, nil); ok {
			return holds
		}
		if r.loadState() == StateCancelling || r.stopping() {
			return nil
		}
		if asked == "" || r.callbacks.engineClientID() != asked || time.Since(started) > r.contextCeiling {
			r.log.Error("[worker] finish hooks went unanswered after %s — letting the run finish", time.Since(started).Round(time.Millisecond))
			return nil
		}
	}
}

// finishHoldCameToNothing takes in the answer to a hold's turn, and reports
// whether it leaves the run where it was: nothing said or done, or a refusal.
func (r *run) finishHoldCameToNothing(response *LLMResponse) bool {
	if r.turnProducedAction(response) && (response.StopReason != provider.StopReasonRefusal || hasToolUse(response)) {
		r.t.finishHold.unanswered = nil
		return false
	}
	return r.withdrawFinishHold()
}

// withdrawFinishHold takes an unanswered hold back out of the transcript, with
// anything its turn had begun to write, so the thread ends on the answer it was
// held at. Reports whether there was one.
func (r *run) withdrawFinishHold() bool {
	reminders := r.t.finishHold.unanswered
	if len(reminders) == 0 {
		return false
	}
	r.t.finishHold.unanswered = nil
	r.finalizeStreaming()
	r.discardAttemptOutput()
	// Chunks the abandoned call still has buffered belong to no turn.
	r.t.llmTurnID = ""
	r.t.txnID = ""
	r.tracker.RemoveItemsByID(r.t.thread.itemID, reminders)
	r.batcher.Flush()
	r.log.Info("[worker] thread %q: the held turn came to nothing — its first answer stands", r.t.thread.itemID)
	return true
}

// restAtPause ends the turn under a Pause. A run paused before its held turn
// answered has finished, so it settles on its first answer; rested as paused it
// never would, since the reducer does not resume a thread that ends on the
// assistant's words. A message the pause promotes is still owed an answer, so
// that run does rest.
func (r *run) restAtPause() turnVerdict {
	if r.withdrawFinishHold() && !r.hasPromotablePending(r.t.thread.itemID, restDrain(r.clock.Now())) {
		return turnDone
	}
	r.restPolitely()
	return turnDone
}

// endRun ends the run, unless a message queued for its end is there to answer.
func (r *run) endRun() turnVerdict {
	if r.promoteAtRest(r.t.thread.itemID) > 0 {
		return turnContinue
	}
	return turnDone
}
