//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

// A handoff replaces the model's own context, in place, with a note it wrote
// to itself. It is the automatic fold (compactToFit) without a summarizer or a
// verbatim tail: everything in the thread up to and including the handoff's
// result folds into one thread item whose result is the note, and the history
// stays browsable inside it and one undo away.
//
// The fold is made as the fresh_context call is answered (executeMetaTool). The
// call is the response's only one, so the response has nothing left to run:
// its thinking, its text and the call's result all fold together, and no tool
// pair is left half inside. Nothing can come between the call and the fold, so
// there is no pending handoff to keep in the doc, and an undone one stays
// undone.
//
// What stays, in order, after the fold: every standing (non-conversational)
// item, the run's opening message, and the items no fold may take — a sticky
// PreventUserDeletion item, a fold still owed its summary
// (pendingCompactionFold), and the thread's latest invocation message
// (lastInvocationIndex). The automatic fold treats those last three as walls
// and stops at the first; a handoff steps around them instead, or a sub-thread
// on its second run would keep the very run it asked to be rid of. They stand
// after the fold because the fold holds history from before them: with the
// latest invocation ahead of a fold carrying earlier calls, transcript order
// would no longer be call order (threadRunRecords).

// handoffNoteWireHeader prefixes a handoff fold's note on the wire. Unlike a
// summary (compactionSummaryWireHeader) the note is the model's own
// instructions to itself, so it is framed as that and not as an inert record.
const handoffNoteWireHeader = "[Handoff note: you wrote this note to yourself when you replaced your earlier context with it. The history it replaced is no longer in your context.]\n\n"

// handoffFoldGoal is a handoff fold's goal. The wire keys on HandedOff and
// the UI on FoldedBy, never on this string.
const handoffFoldGoal = "Handed off"

// handoffPromptMarker is the content of a handoff fold's prompt item, the
// nested item CompactionPromptItemID names. No summarizer ever reads it: it is
// there because every bounded-compaction fold ends in one (refoldFromLive).
const handoffPromptMarker = "[handoff: the model replaced the history above with the note in this fold's result]"

// handoffFoldPlan is the range a handoff folds: items[start:end] are replaced,
// except the indices in kept, which stay.
type handoffFoldPlan struct {
	start, end int
	kept       []int
	folded     []ConversationItem
	// foldedAt holds the index of each item of folded.
	foldedAt []int
}

// holdsRunningThread reports whether the plan would fold a thread whose run has
// not settled. A thread's transcript is its own, so a fold that only rewrites
// this thread's array touches nothing another run reads — except the tile of a
// child standing in the range, which would move into the fold while it runs.
func (p handoffFoldPlan) holdsRunningThread(items []ConversationItem) bool {
	for _, i := range p.foldedAt {
		if i >= len(items) {
			return true
		}
		if it := items[i]; it.Type == ItemTypeThread && it.AliasOf == "" && !threadRunSettled(it) {
			return true
		}
	}
	return false
}

// planHandoffFold chooses the range for a handoff whose result stands at
// items[last]. opening names the items kept verbatim as the run's opening
// message.
func planHandoffFold(items []ConversationItem, last int, opening []string) handoffFoldPlan {
	keepIDs := make(map[string]bool, len(opening))
	for _, id := range opening {
		keepIDs[id] = true
	}
	pinnedInvocation := lastInvocationIndex(items)
	stays := func(i int) bool {
		it := items[i]
		return !isConversationalItemType(it.Type) || it.PreventUserDeletion || pendingCompactionFold(it) ||
			i == pinnedInvocation || keepIDs[it.ItemID]
	}
	plan := handoffFoldPlan{start: -1, end: last + 1}
	for i := 0; i <= last; i++ {
		if stays(i) {
			if plan.start >= 0 {
				plan.kept = append(plan.kept, i)
			}
			continue
		}
		if plan.start < 0 {
			plan.start = i
		}
		plan.folded = append(plan.folded, items[i])
		plan.foldedAt = append(plan.foldedAt, i)
	}
	return plan
}

// foldForHandoff folds the turn's thread up to and including the item
// resultID (a handoff's meta-tool-result) into a handoff fold whose result is
// note. opening lists the items kept verbatim as the run's opening message. It
// commits as one undo group, and never while the range holds a running thread.
// It returns "" when the fold is made, else the refusal the model is to read
// instead.
//
// Other live runs do not hold it back. Each turn's request is built from its
// own thread's array only, so a sub-thread folding itself rewrites nothing a
// sibling or its caller reads; the conversation-wide exclusion compactToFit
// takes is for the case holdsRunningThread asks about.
func (r *run) foldForHandoff(resultID, note string, opening []string) string {
	prepared, refusal := r.prepareHandoffFold(resultID, note, opening)
	if refusal != "" {
		return refusal
	}
	return r.commitHandoffFold(prepared)
}

// preparedHandoffFold is a handoff fold built from one read of the thread,
// ready to commit against it.
type preparedHandoffFold struct {
	plan                  handoffFoldPlan
	fold                  ConversationItem
	promptID, fingerprint string
}

// prepareHandoffFold reads the thread and builds the fold foldForHandoff
// commits, or returns the refusal that stops it.
func (r *run) prepareHandoffFold(resultID, note string, opening []string) (preparedHandoffFold, string) {
	items := r.getTargetItems()
	last := -1
	for i, it := range items {
		if it.ItemID == resultID {
			last = i
			break
		}
	}
	if last < 0 {
		r.log.Error("[handoff] the fresh_context result %s is not in the turn's thread", resultID)
		return preparedHandoffFold{}, freshContextFailedRefusal
	}
	plan := planHandoffFold(items, last, opening)
	if plan.start < 0 {
		return preparedHandoffFold{}, freshContextNothingRefusal
	}
	if plan.holdsRunningThread(items) {
		return preparedHandoffFold{}, freshContextRunningRefusal
	}

	promptID := generateItemID()
	records, err := canonicalCompactionRecords(items, promptID)
	if err != nil {
		r.log.Error("[handoff] could not encode the thread for the fold: %v", err)
		return preparedHandoffFold{}, freshContextFailedRefusal
	}

	// The plan's items are lifted into the handoff thread, so they stand one
	// compaction deeper than the array they leave.
	depth := 1 + r.targetCompactionDepth()
	nested := make([]ConversationItem, 0, len(plan.folded)+1)
	for _, it := range plan.folded {
		nested = append(nested, condenseForRefold(it, depth))
	}
	nested = append(nested, ConversationItem{Type: ItemTypeUser, ItemID: promptID, Content: handoffPromptMarker})
	nestedJSON, err := json.Marshal(nested)
	if err != nil {
		r.log.Error("[handoff] could not encode the folded items: %v", err)
		return preparedHandoffFold{}, freshContextFailedRefusal
	}
	noteJSON, _ := json.Marshal(note)
	fold := ConversationItem{
		Type:                   ItemTypeThread,
		ItemID:                 generateItemID(),
		Timestamp:              time.Now().Format(time.RFC3339),
		Goal:                   handoffFoldGoal,
		Summary:                fmt.Sprintf("Replaced %d earlier items with the model's handoff note", len(plan.folded)),
		BoundedCompaction:      true,
		HandedOff:              true,
		FoldedBy:               freshContextToolName,
		CompactionPromptItemID: promptID,
		Items:                  nestedJSON,
		Result:                 noteJSON,
		FoldedRuns:             foldedRunsIn(plan.folded),
		// A thread item is the auto-select fallback; left selectable, the fold
		// would take the column out from under the reader, as the automatic
		// fold's would.
		NoAutoSelect: true,
	}
	return preparedHandoffFold{plan: plan, fold: fold, promptID: promptID, fingerprint: compactionSourceFingerprint(records)}, ""
}

// commitHandoffFold splices a prepared fold in, provided the thread still reads
// as it did. The fingerprint holds the range's wire form, which says nothing of
// whether a thread in it has started running since, so that is asked again in
// the splice's hold.
func (r *run) commitHandoffFold(f preparedHandoffFold) string {
	blocked := false
	opts := trackedFold{
		allow: func(current []ConversationItem) bool {
			blocked = f.plan.holdsRunningThread(current)
			return !blocked
		},
		summaryFirst: true,
	}
	plan := f.plan
	if !r.foldPrefixIntoSummaryTrackedWith(r.t.thread.itemID, plan.start, plan.end-plan.start, plan.kept, f.fold, f.promptID, f.fingerprint, opts) {
		if blocked {
			return freshContextRunningRefusal
		}
		return freshContextChangedRefusal
	}
	r.log.Info("[handoff] folded %d items into a handoff note (kept %d beside it)", len(plan.folded), len(plan.kept))
	return ""
}

// freshContextToolName is the meta tool a model calls to hand off in place.
const freshContextToolName = "fresh_context"

// freshContextAccepted answers an accepted call. The model reads it only if an
// undo brings the folded history back.
const freshContextAccepted = "Accepted. Your context will be replaced by your note: everything up to this call folds away, and the note becomes your prompt."

// The refusals a model can read and act on. Each says nothing was replaced.
const (
	freshContextSiblingsRefusal = "fresh_context refused: call it on its own, in a response with no other tool calls, once their results have come back. A note written beside other calls is written before their results exist. Nothing was replaced."
	freshContextEmptyRefusal    = "fresh_context refused: `note` must be a non-empty string; it becomes your whole prompt. Nothing was replaced."
	freshContextNothingRefusal  = "fresh_context refused: there is nothing to replace yet, since your context holds only what a handoff keeps. Nothing was replaced."
	freshContextRunningRefusal  = "fresh_context refused: a thread started from this one is still running, and its history would fold away with it. Call fresh_context again once that thread has returned. Nothing was replaced."
	freshContextChangedRefusal  = "fresh_context refused: this thread changed while your context was being replaced. Nothing was replaced; call fresh_context again if you still want to."
	freshContextFailedRefusal   = "fresh_context refused: your context could not be replaced. Nothing was replaced."
)

// execFreshContext validates a fresh_context call made on its own and returns
// the text of its result and whether that is a refusal. An accepted call is
// folded once its result is written (handOff).
func (r *run) execFreshContext(input map[string]any) (string, bool) {
	note, _ := input[keyNote].(string)
	if strings.TrimSpace(note) == "" {
		return freshContextEmptyRefusal, true
	}
	items := r.getTargetItems()
	if len(items) == 0 {
		return freshContextNothingRefusal, true
	}
	// The result is not written yet; it would stand after the last item and
	// fold with the rest.
	plan := planHandoffFold(items, len(items)-1, r.handoffOpening())
	if !handoffReplacesSomething(items, plan, r.t.attemptOutput) {
		return freshContextNothingRefusal, true
	}
	if plan.holdsRunningThread(items) {
		return freshContextRunningRefusal, true
	}
	return freshContextAccepted, false
}

// handOff makes the fold an accepted fresh_context call asked for, whose
// acceptance stands in the items thinkingID (its log line) and resultID. The
// response's streamed output is written out first, so the fold takes it whole
// and nothing later writes into an item the fold has moved. A fold that cannot
// be made turns the acceptance into the refusal saying why.
func (r *run) handOff(note, thinkingID, resultID string) {
	r.drainStreamChunks()
	r.finalizeStreaming()
	refusal := r.foldForHandoff(resultID, note, r.handoffOpening())
	if refusal == "" {
		return
	}
	r.log.Info("[handoff] not folded: %s", refusal)
	r.updateRunItem(thinkingID, keyContent, refusal)
	r.updateRunItem(resultID, keyResult, map[string]any{keyContent: refusal, keyIsError: true})
	r.updateRunItem(resultID, keyIsError, true)
}

// handoffReplacesSomething reports whether the plan folds something the model
// had read before the response making the call: an item that reaches the wire,
// other than that response's own output (response, the ids the attempt wrote —
// its text, its thinking, its provider-state) and a meter line. Folding only
// those would replace nothing.
func handoffReplacesSomething(items []ConversationItem, plan handoffFoldPlan, response []string) bool {
	for _, i := range plan.foldedAt {
		it := items[i]
		if it.Type == ItemTypeSystemReminder || slices.Contains(response, it.ItemID) {
			continue
		}
		if len(itemWireMessages(it, items)) > 0 {
			return true
		}
	}
	return false
}

// handoffOpening lists what a handoff keeps verbatim as the run's opening
// message. The root keeps none: the note is the whole new prompt. A sub-thread
// keeps its current run's starter, which the run's outcome is stamped on and
// settlement reads.
func (r *run) handoffOpening() []string {
	if r.t.thread.itemID == "" {
		return nil
	}
	if id := r.currentRunStarterID(r.t.thread.itemID); id != "" {
		return []string{id}
	}
	return nil
}
