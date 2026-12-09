//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"

	ycrdt "github.com/skyterra/y-crdt"
)

const defaultSummarizationPromptMarker = "You are creating a handoff summary of the conversation so far. Another instance of yourself will use ONLY this summary"

// beginCompactionStatus publishes the busy frame a compaction run is shown by.
// The summarizer works entirely through hidden calls, so nothing streams into
// the transcript while it runs — this doc write is the only evidence the UI has:
// it raises the spinner, labels it, and anchors the elapsed digit. Flushed
// immediately so the label lands before the first hidden call rather than at the
// batcher's next tick.
func (r *run) beginCompactionStatus(status msg.Message) {
	r.sendStatusText("compacting", status)
	r.batcher.Flush()
}

// tryBoundedCompaction handles only browser-folded summary threads. It is the
// folded-thread orchestrator for the pure bounded reducer: snapshot the thread's
// Yjs state, canonicalize it, run the reducer, commit the summary.
func (r *run) tryBoundedCompaction(limitErr *provider.ContextLimitExceededError, modelConfig *ModelConfig) (bool, error) {
	threadID := r.t.thread.itemID
	if threadID == "" || !r.isBoundedCompactionThread(threadID) {
		return false, nil
	}
	if r.compactionCancelled() {
		return true, errBoundedCompactionCancelled
	}
	pinnedModel, err := validateCompactionModel(modelConfig, "bounded compaction")
	if err != nil {
		return true, err
	}

	items := r.getTargetItems()
	promptID, failReason := r.resolveCompactionPromptItemID(threadID, items)
	if failReason != "" {
		message := "bounded compaction cannot prove which legacy item is the summarization prompt"
		if failReason == BoundedCompactionMissingPrompt {
			message = "bounded compaction cannot find the thread's recorded summarization prompt item (it may have been deleted)"
		}
		return true, &BoundedCompactionError{Reason: failReason, Message: message}
	}
	records, err := canonicalCompactionRecords(items, promptID)
	if err != nil {
		return true, &BoundedCompactionError{
			Reason:  BoundedCompactionSourceEncoding,
			Message: "bounded compaction could not encode canonical source: " + err.Error(),
			Cause:   err,
		}
	}
	if len(records) == 0 {
		return true, &BoundedCompactionError{Reason: BoundedCompactionEmptySource, Message: "bounded compaction source is empty"}
	}

	budget := boundedCompactionBudget{
		window:           limitErr.ContextWindowTokens,
		reserve:          limitErr.OutputReserveTokens,
		providerOverhead: limitErr.Breakdown.ProviderOverheadTokens,
		// The rejected original request is seeded into the reported accounting;
		// spend gates nothing (see boundedCompactionBudget).
		spend: provider.SaturatingAdd(limitErr.EstimatedInputTokens, limitErr.OutputReserveTokens),
		calls: 1,
	}

	r.beginCompactionStatus(msg.New("Summarizing conversation"))
	r.recordCompactionStart(compactionKindFolded, limitErr.ContextWindowTokens, limitErr.OutputReserveTokens, limitErr.Breakdown.ProviderOverheadTokens)
	result, err := r.runReducer(compactionKindFolded, pinnedModel, budget, records)
	if err != nil {
		return true, err
	}
	if !r.writeBoundedCompactionResult(threadID, result) {
		r.recordCompactionOutcome(compactionKindFolded, "error", result, map[string]any{"reason": string(BoundedCompactionSourceChanged)})
		return true, &BoundedCompactionError{
			Reason: BoundedCompactionSourceChanged, Message: "bounded compaction thread disappeared before result commit",
			Pass: result.Passes, Calls: result.Calls, Spend: result.EstimatedSpend,
			Window: budget.window, Usage: result.Usage,
		}
	}
	r.recordCompactionOutcome(compactionKindFolded, "result", result, nil)
	return true, nil
}

// runFoldedThreadCompaction summarizes a browser-folded /compact (or /handoff)
// thread with a single probe-then-reduce pass, and is the folded thread's sole
// summarizer — it replaces the ordinary strategy turn. It dispatches the
// whole canonical transcript as one final-summary request; if the provider
// accepts it, that one-pass summary is committed. If the provider rejects it as
// too large, the reported context window seeds the bounded reducer
// (tryBoundedCompaction) to map/reduce the transcript. Either way the summary is
// committed through the one path, writeBoundedCompactionResult. Returns
// handled=false only when the thread is not a bounded compaction thread.
func (r *run) runFoldedThreadCompaction(modelConfig *ModelConfig, ctxResult *ContextResult, tools []ToolDefinition) (bool, error) {
	threadID := r.t.thread.itemID
	if threadID == "" || !r.isBoundedCompactionThread(threadID) {
		return false, nil
	}
	if r.compactionCancelled() {
		return true, errBoundedCompactionCancelled
	}
	pinnedModel, err := validateCompactionModel(modelConfig, "bounded compaction")
	if err != nil {
		return true, err
	}

	items := r.getTargetItems()
	promptID, failReason := r.resolveCompactionPromptItemID(threadID, items)
	if failReason != "" {
		message := "bounded compaction cannot prove which legacy item is the summarization prompt"
		if failReason == BoundedCompactionMissingPrompt {
			message = "bounded compaction cannot find the thread's recorded summarization prompt item (it may have been deleted)"
		}
		return true, &BoundedCompactionError{Reason: failReason, Message: message}
	}
	// records is the canonical source identity (fingerprint only here); the probe
	// request below is built from the same items. Both derive from the one
	// itemWireMessages projection — records per-item, the request batched — so the
	// fingerprint and the request describe the same wire form, not the old
	// divergent raw-item-dump versus wire-message pair.
	records, err := canonicalCompactionRecords(items, promptID)
	if err != nil {
		return true, &BoundedCompactionError{
			Reason:  BoundedCompactionSourceEncoding,
			Message: "bounded compaction could not encode canonical source: " + err.Error(),
			Cause:   err,
		}
	}
	if len(records) == 0 {
		return true, &BoundedCompactionError{Reason: BoundedCompactionEmptySource, Message: "bounded compaction source is empty"}
	}

	r.beginCompactionStatus(msg.New("Summarizing conversation"))
	r.recordCompactionStart(compactionKindFolded, 0, 0, 0)
	probe := r.newBoundedReducer(compactionKindFolded, pinnedModel, boundedCompactionBudget{})
	parentThreadID := r.doc.ParentThreadID(threadID)
	// Preserve the real turn's cacheable prefix: the folded history renders through
	// the same wire path as a live turn, and the summarization instruction is
	// appended as a final user message rather than swapping the system prompt.
	// Mirror the live turn's placement (buildMessages): each standing context item
	// renders where its item stands, and one whose item is not in this thread —
	// the parent's, which foldedCompactionContextItemIDs pulls in — leads. The
	// summarization instruction stays the final user message.
	sourceItems := itemsWithoutItemID(items, promptID)
	placed, unplaced := splitContextsByPlacement(sourceItems, ctxResult.Contexts)
	wire := prependContextItemMessages(nil, unplaced)
	wire = append(wire, r.buildMessagesFromItemsWithContexts(sourceItems, false, placed)...)
	history, err := providerMessages(wire)
	if err != nil {
		return true, &BoundedCompactionError{Reason: BoundedCompactionSourceEncoding, Message: "bounded compaction could not encode semantic history: " + err.Error(), Cause: err}
	}
	messages := history
	messages = append(messages, provider.Message{Type: ItemTypeUser, Content: DefaultSummarizationPrompt})
	probeReq := hiddenLLMRequest{
		Type: "message", SystemPrompt: ctxResult.SystemPrompt,
		Messages: messages, Tools: r.filterToolsForThreadID(tools, parentThreadID),
		ConversationID: r.conversationID, ThreadID: parentThreadID, ModelConfig: &pinnedModel,
		ToolChoice:    map[string]any{"mode": provider.ToolChoiceNone},
		TransactionID: generateTransactionID(), BypassContextGuard: true,
		// It rides under the parent thread's id, so without this marker its
		// measurement would be filed as that thread's measured prefix — a
		// summarization request no real turn resembles, standing in for one.
		SyntheticTranscript: true,
	}
	result, overflow, probeErr := probe.probeRequest(probeReq, compactionSourceFingerprint(records))
	if probeErr != nil {
		if errors.Is(probeErr, errBoundedCompactionCancelled) {
			r.recordCompactionOutcome(compactionKindFolded, "cancelled", result, nil)
			return true, &BoundedCompactionCancelledError{Result: result}
		}
		reason := "error"
		var bounded *BoundedCompactionError
		if errors.As(probeErr, &bounded) {
			reason = string(bounded.Reason)
		}
		r.recordCompactionOutcome(compactionKindFolded, "error", result, map[string]any{"reason": reason})
		return true, probeErr
	}
	if overflow != nil {
		// The transcript does not fit one call: chunk it with the reported
		// window through the bounded reducer's map/reduce path.
		return r.tryBoundedCompaction(overflow, modelConfig)
	}
	if r.compactionCancelled() {
		r.recordCompactionOutcome(compactionKindFolded, "cancelled", result, nil)
		return true, &BoundedCompactionCancelledError{Result: result}
	}
	if !r.writeBoundedCompactionResult(threadID, result) {
		r.recordCompactionOutcome(compactionKindFolded, "error", result, map[string]any{"reason": string(BoundedCompactionSourceChanged)})
		return true, &BoundedCompactionError{
			Reason: BoundedCompactionSourceChanged, Message: "bounded compaction thread disappeared before result commit",
			Pass: result.Passes, Calls: result.Calls, Spend: result.EstimatedSpend, Usage: result.Usage,
		}
	}
	r.recordCompactionOutcome(compactionKindFolded, "result", result, nil)
	return true, nil
}

func (r *run) foldedCompactionContextItemIDs(threadID string) []string {
	parentID := r.doc.ParentThreadID(threadID)
	var parentItems []ConversationItem
	if parentID == "" {
		parentItems = r.doc.GetItems()
	} else {
		parentItems = r.doc.GetThreadItems(parentID)
	}
	ids := make([]string, 0, len(parentItems)+len(r.getTargetItems()))
	for _, item := range parentItems {
		if item.ItemID != "" && item.ItemID != threadID {
			ids = append(ids, item.ItemID)
		}
	}
	for _, item := range r.getTargetItems() {
		if item.ItemID != "" && item.ItemID != r.compactionPromptItemID(threadID) {
			ids = append(ids, item.ItemID)
		}
	}
	return ids
}

func itemsWithoutItemID(items []ConversationItem, excludedID string) []ConversationItem {
	filtered := make([]ConversationItem, 0, len(items))
	for _, item := range items {
		if item.ItemID != excludedID {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

func providerMessages(messages []map[string]any) ([]provider.Message, error) {
	encoded, err := json.Marshal(messages)
	if err != nil {
		return nil, err
	}
	var result []provider.Message
	if err := json.Unmarshal(encoded, &result); err != nil {
		return nil, err
	}
	return result, nil
}

// threadHasResult reports whether the thread already carries a committed result.
func (w *ConversationWorker) threadHasResult(threadID string) bool {
	return w.doc.threadString(threadID, keyResult) != ""
}

// validateCompactionModel returns the pinned model config or a typed
// MissingModel error. label prefixes the message ("bounded compaction" /
// "context recovery") so the caller's wording is preserved.
func validateCompactionModel(modelConfig *ModelConfig, label string) (ModelConfig, error) {
	if modelConfig == nil || modelConfig.Provider == "" || modelConfig.Model == "" {
		return ModelConfig{}, &BoundedCompactionError{Reason: BoundedCompactionMissingModel, Message: label + " requires the rejected request's model config"}
	}
	return *modelConfig, nil
}

// newBoundedReducer builds a reducer with the worker's shared wiring
// (conversation/thread ids, hidden-call dispatcher, cancellation probe, and the
// tape hooks for this kind). Only the pinned model and pre-computed budget vary
// between the folded, recovery, and shrink orchestrators.
func (r *run) newBoundedReducer(kind string, pinnedModel ModelConfig, budget boundedCompactionBudget) *boundedReducer {
	// The folded /compact orchestrator produces a user-facing handoff summary, so
	// its final call uses the rich DefaultSummarizationPrompt. Shrink condenses a
	// tool result, not a conversation. The automatic fold keeps the reducer's own.
	finalPrompt := ""
	switch kind {
	case compactionKindFolded:
		finalPrompt = DefaultSummarizationPrompt
	case compactionKindShrink:
		finalPrompt = boundedCompactionToolResultPrompt
	}
	return &boundedReducer{
		conversationID: r.conversationID,
		threadID:       r.t.thread.itemID,
		modelConfig:    pinnedModel,
		budget:         budget,
		dispatcher:     r,
		cancelled:      r.compactionCancelled,
		hooks:          r.compactionTapeHooks(kind),
		finalPrompt:    finalPrompt,
	}
}

// runReducer builds the reducer, runs it, and records the outcome. On error the
// returned error is already typed (BoundedCompactionCancelledError /
// BoundedCompactionError) and the outcome has been recorded, so callers add only
// their unique commit/fold step. The post-run cancellation re-check lives here
// too, since both the folded and recovery orchestrators duplicated it. The
// shrink orchestrator records per-tool-result outcomes and so builds its reducer
// via newBoundedReducer directly rather than through this helper.
func (r *run) runReducer(kind string, pinnedModel ModelConfig, budget boundedCompactionBudget, records []string) (CompactionResult, error) {
	reducer := r.newBoundedReducer(kind, pinnedModel, budget)
	result, err := reducer.run(records)
	if err != nil {
		if errors.Is(err, errBoundedCompactionCancelled) {
			r.recordCompactionOutcome(kind, "cancelled", result, nil)
			return result, &BoundedCompactionCancelledError{Result: result}
		}
		reason := "error"
		var bounded *BoundedCompactionError
		if errors.As(err, &bounded) {
			reason = string(bounded.Reason)
		}
		r.recordCompactionOutcome(kind, "error", result, map[string]any{"reason": reason})
		return result, err
	}
	if r.compactionCancelled() {
		r.recordCompactionOutcome(kind, "cancelled", result, nil)
		return result, &BoundedCompactionCancelledError{Result: result}
	}
	return result, nil
}

// isBoundedCompactionThread recognizes a fold thread the summarizer still owes a
// result. The boundedCompaction flag is the sole authority: it is stamped on
// every fold the browser and the auto-compaction path produce, and the
// summarizer runs tool-free, so nothing about a fold's identity is carried by a
// tool name.
func (w *ConversationWorker) isBoundedCompactionThread(threadID string) bool {
	return w.doc.threadFlag(threadID, keyBoundedCompaction)
}

func (w *ConversationWorker) compactionPromptItemID(threadID string) string {
	return w.doc.threadString(threadID, keyCompactionPromptItemID)
}

// resolveCompactionPromptItemID returns the thread's summarization-prompt item
// id and an empty reason on success, or "" and a typed failure reason. The two
// failure modes are distinct: a marked thread whose recorded
// compactionPromptItemId no longer resolves to an item (deleted) reports
// BoundedCompactionMissingPrompt; an unmarked (legacy) thread whose heuristic
// finds zero or multiple candidate prompts reports
// BoundedCompactionUnsafeLegacyPrompt.
func (w *ConversationWorker) resolveCompactionPromptItemID(threadID string, items []ConversationItem) (string, BoundedCompactionReason) {
	if id := w.compactionPromptItemID(threadID); id != "" {
		for _, item := range items {
			if item.ItemID == id {
				return id, ""
			}
		}
		return "", BoundedCompactionMissingPrompt
	}
	matches := ""
	for _, item := range items {
		if item.Type != ItemTypeUser || !strings.HasPrefix(item.Content, defaultSummarizationPromptMarker) {
			continue
		}
		if matches != "" {
			return "", BoundedCompactionUnsafeLegacyPrompt
		}
		matches = item.ItemID
	}
	if matches == "" {
		return "", BoundedCompactionUnsafeLegacyPrompt
	}
	return matches, ""
}

// dispatchHiddenCompaction sends one pre-planned hidden call through the
// normal server/provider path (registry admission included) with stream chunks
// discarded, and maps engine-side cancellation onto the reducer's sentinel.
func (r *run) dispatchHiddenCompaction(encoded json.RawMessage) (*LLMResponse, error) {
	response, err := r.callLLMWithSink(encoded, nil)
	// A hidden call is hidden from the transcript, not from the bill. The
	// operation keeps its own accounting for its own budget (CompactionUsage);
	// this counts the same tokens once into the conversation's lifetime total,
	// which is the only figure that answers what the conversation has cost.
	r.recordTurnSpend(response)
	if err != nil && (errors.Is(err, ErrCancelled) || r.compactionCancelled() || r.t.wakeInterrupt.Load()) {
		return nil, errBoundedCompactionCancelled
	}
	return response, err
}

// writeBoundedCompactionResult commits the final summary onto the folded
// thread's Y.Map along with the operation's durable accounting. Returns false
// when the thread disappeared mid-reduce.
func (w *ConversationWorker) writeBoundedCompactionResult(threadID string, result CompactionResult) bool {
	ycrdtMu.Lock()
	defer ycrdtMu.Unlock()
	m := findThreadYMap(w.doc.getItems(), threadID)
	if m == nil {
		return false
	}
	if existing := yMapString(m, keyResult); existing != "" {
		return true
	}
	accounting := convertToYcrdt(compactionAccountingMap(result))
	unsummarized := yMapBool(m, keyCompactionUnsummarized)
	w.doc.transactTracked(func(_ *ycrdt.Transaction) {
		m.Set(keyResult, result.Summary)
		m.Set(keyCompactionAccounting, accounting)
		// A summary exists again, so any marker left by an earlier failed or
		// cancelled attempt goes with it, in the same transaction that made it
		// untrue.
		if unsummarized {
			m.Delete(keyCompactionUnsummarized)
		}
	})
	return true
}

// handleCompact folds the history of one thread — the one /compact was typed in,
// the root for /handoff — on request from the browser command: the single Go
// fold. The command framework has already settled
// the worker to idle and closed the undo capture window (cancelAndSettle +
// stop-undo-capturing on the same ordered channel), so the fold starts a fresh
// undo group and the checkForNewThreads pickup merges fold + summary into one
// group (undoGrouping.markCompactionStart), matching the old browser-fold undo semantics.
//
// It replies BEFORE driving the pickup so the browser command returns promptly;
// the summarization then runs on the worker loop without blocking the command —
// exactly as a browser-synced fold's pickup ran synchronously inside handleYjsSync.
func (r *run) handleCompact(payload json.RawMessage) {
	var msg CompactMessage
	if !r.decodePayload("compact", payload, &msg) {
		return
	}
	ack := AckMessage{Type: msgAck, AckID: msg.AckID}
	dest, found := r.resolveThread(msg.ThreadItemID)
	if !found {
		ack.Result = map[string]any{"folded": false, "error": "thread not found"}
		r.reply(ack)
		return
	}
	// Busy means BOTH the run state and the doc-native LLM claim, matching every
	// other intake (handleSendMessage, task delivery). State alone is not enough:
	// a turn can leave state Idle while still holding the claim, and folding then
	// commits a thread the pickup cannot claim — leaving a fold that never
	// summarizes while the conversation reports idle. Refusing here says so.
	//
	// The claim asked about is the folded thread's. The run-state half is the
	// conversation's — this is the one intake Phase E does NOT narrow to its
	// target thread, because a fold rewrites the array every live descendant
	// hangs off, and folding under a running turn rewrites the array that turn is
	// writing into.
	//
	// A request that asks to queue (/compact) waits in the thread's queue instead
	// of being refused, and so does one finding a tool call still in flight in the
	// thread it would fold (compaction_queued.go).
	busy := r.threadActivity(dest.itemID) != ActivityNone || r.anyRunState() != StateIdle
	if msg.QueueIfBusy && (busy || r.toolInFlightUnder(dest.itemID)) && r.queueCompaction(dest.itemID, msg.KeepRecent) {
		ack.Result = map[string]any{"folded": false, "queued": true}
		r.reply(ack)
		return
	}
	if busy {
		ack.Result = map[string]any{"folded": false, "error": "conversation is busy"}
		r.reply(ack)
		return
	}
	r.compactNow(dest, compactFoldOptions{handoffPromote: msg.HandoffPromote, keepRecent: msg.KeepRecent}, func(folded bool, err error) {
		if err != nil {
			ack.Result = map[string]any{"folded": false, "error": err.Error()}
		} else {
			ack.Result = map[string]any{"folded": folded}
		}
		r.reply(ack)
	})
}

// compactNow folds dest and starts its summary, on a conversation the caller
// found at rest: handleCompact's fold, and a queued /compact's when it fires.
// answer, when given, hears the outcome before the summary run is started, so a
// command waiting on it returns promptly.
func (r *run) compactNow(dest threadContext, opts compactFoldOptions, answer func(folded bool, err error)) {
	// Folding the history is human intent, so it lifts any pause standing over
	// the thread it folds, exactly as a send or Continue does. The
	// fold commits whatever the marks say — the busy gate passes, since a landed
	// pause holds no claim — and the summarization it owes runs on a thread the
	// mark would then cover, leaving a conversation folded into a thread that
	// never gets its summary and that nothing re-drives.
	r.dropPoliteStopsCovering(dest.itemID)

	_, folded, err := r.foldConversationForCompaction(dest, opts)
	if err != nil {
		r.log.Error("[compact] fold failed: %v", err)
	}
	if answer != nil {
		answer(folded, err)
	}
	if err == nil && folded {
		// In the folded thread, beside the fold: the fold thread's own items are
		// the summarizer's source, and a notice there would be summarized with
		// them. The window it names is that thread's model's.
		if notice, ok := r.assumedWindowNotice(r.doc.ResolveEffectiveModelConfig(dest.itemID)); ok {
			r.appendMessageTo(dest, notice)
		}
		r.checkForNewThreads()
	}
}

// pendingCompactionFold reports whether an item is an in-flight bounded-
// compaction fold that has not yet committed its summary. Such a thread is
// pinned: the pickup still owes it a summarization run, so a fold must not
// nest it. A summarized compaction thread is ordinary foldable content.
func pendingCompactionFold(it ConversationItem) bool {
	return it.Type == ItemTypeThread && it.BoundedCompaction && !hasThreadResult(it)
}

// summarizedCompactionThread reports whether an item is a compaction summary
// thread carrying its committed result.
func summarizedCompactionThread(it ConversationItem) bool {
	return it.Type == ItemTypeThread && it.BoundedCompaction && hasThreadResult(it)
}

// maxNestedCompactionTranscripts bounds how many compaction transcripts one
// chain keeps. Re-folding merely moves history, so an earlier fold never needs
// its own transcript to summarize the next one: a thread's wire form is its
// goal + result. Without a bound each fold nests the whole chain again, so a
// conversation compacted on every long day doubles its document per fold — a
// few dozen folds reach hundreds of megabytes, past what a load can finish.
// The newest transcripts are kept because they are the ones a reader is
// likeliest to open; everything older stays as its summary.
const maxNestedCompactionTranscripts = 2

// condenseForRefold returns the form in which an item nests inside a new
// compaction fold. A summarized prior compaction thread sheds its prompt pointer
// and run-control flags, which belonged to the summarization run it has
// finished. Every other item nests verbatim.
//
// Its folded transcript (Items) nests with it, so the compactions just behind
// the new one stay browsable: compaction moves history, it never deletes it.
// Keeping it costs the model nothing — a thread's wire form (appendThreadMessages)
// is its goal + result and never reads Items, so the reducer's source and
// fingerprint see the prior summary exactly as the live conversation rendered it.
// FoldedRuns survive for the same reason: they are the caller's pairing for
// calls that have already returned.
//
// depth is how many compaction threads already stand between the root and this
// item. At maxNestedCompactionTranscripts and beyond the transcript is dropped
// and the item nests as its summary alone; see condenseTranscript.
func condenseForRefold(it ConversationItem, depth int) ConversationItem {
	if !summarizedCompactionThread(it) {
		return it
	}
	return ConversationItem{
		Type:              ItemTypeThread,
		ItemID:            it.ItemID,
		Timestamp:         it.Timestamp,
		Goal:              it.Goal,
		Result:            it.Result,
		BoundedCompaction: true,
		// A handoff fold stays one when nested: its result is still the model's
		// note, not a summary, and it is still shown as its tool's.
		HandedOff:  it.HandedOff,
		FoldedBy:   it.FoldedBy,
		Items:      condenseTranscript(it.Items, depth),
		FoldedRuns: it.FoldedRuns,
	}
}

// condenseTranscript returns a compaction thread's transcript as it should nest
// at depth, with every compaction thread inside it condensed in turn. At the
// bound it returns nil, dropping the transcript and everything under it.
//
// The recursion has to work on the transcript's own JSON rather than on the
// ConversationItem values the caller holds: condenseForRefold returns a copy,
// and a fold re-reads its source from the live document (refoldFromLive), so a
// copy made at one level does not survive into the next.
func condenseTranscript(raw json.RawMessage, depth int) json.RawMessage {
	if len(raw) == 0 || depth >= maxNestedCompactionTranscripts {
		return nil
	}
	var items []ConversationItem
	if json.Unmarshal(raw, &items) != nil {
		return raw
	}
	condensed := make([]ConversationItem, len(items))
	changed := false
	for i, it := range items {
		if summarizedCompactionThread(it) {
			condensed[i] = condenseForRefold(it, depth+1)
			changed = true
			continue
		}
		condensed[i] = it
	}
	if !changed {
		return raw
	}
	out, err := json.Marshal(condensed)
	if err != nil {
		return raw
	}
	return out
}

// foldedItemSnapshot reads one item of a range being folded in the form it nests
// in the fold, every key and every value's shape included: verbatim, except that
// a summarized prior compaction thread keeps only the fields condenseForRefold
// keeps, with its transcript once the chain is deep enough.
//
// depth is the number of compaction threads between the root and this item; the
// caller counts as it descends (see compactionDepthOf). Callers MUST hold ycrdtMu.
func foldedItemSnapshot(v any, depth int) yNode {
	n := snapshotYValue(v)
	m, ok := v.(*ycrdt.YMap)
	if !ok {
		return n
	}
	item := yMapToConversationItem(m)
	if !summarizedCompactionThread(item) {
		return n
	}
	data, err := json.Marshal(condenseForRefold(item, depth))
	var keep map[string]json.RawMessage
	if err != nil || json.Unmarshal(data, &keep) != nil {
		return n
	}
	for key := range n.entries {
		if _, ok := keep[key]; !ok {
			delete(n.entries, key)
		}
	}
	return n
}

// compactionDepthOf counts the summarized compaction threads above item, on the
// path from the root to it. A compaction item's nested transcript is a child of
// it, so the item stands one deeper than the compaction thread holding it.
//
// This is the same measure the reader sees: the root's summary is depth 0, the
// one it swallowed depth 1, and so on. Callers must hold at least a read hold.
func compactionDepthOf(parent ycrdt.IAbstractType) int {
	depth := 0
	for p := parent; p != nil; {
		item := p.GetItem()
		if item == nil || item.Parent == nil {
			break
		}
		holder, ok := item.Parent.(ycrdt.IAbstractType)
		if !ok {
			break
		}
		holderMap, ok := holder.(*ycrdt.YMap)
		if !ok || !summarizedCompactionThread(yMapToConversationItem(holderMap)) {
			break
		}
		depth++
		p = holder
	}
	return depth
}

// targetCompactionDepth is how far the run's target array stands below the
// root: 0 for the root's own array, 1 inside the newest summary's transcript,
// and so on.
func (r *run) targetCompactionDepth() int {
	return r.compactionDepthOfThread(r.t.thread.itemID)
}

// compactionDepthOfThread is compactionDepthOf for the transcript of the thread
// threadItemID names, or 0 when the document has no such thread. It takes the
// hold compactionDepthOf expects and gives it straight back.
func (r *run) compactionDepthOfThread(threadItemID string) int {
	ycrdtMu.Lock()
	defer ycrdtMu.Unlock()
	arr := r.doc.threadItemsArrayLocked(threadItemID)
	if arr == nil {
		return 0
	}
	return compactionDepthOf(arr)
}

// compactFoldOptions shapes a /compact or /handoff fold.
type compactFoldOptions struct {
	// handoffPromote tags the thread so the browser promotes its summary into
	// the continued tab's parked first message.
	handoffPromote bool
	// keepRecent leaves the recent conversation verbatim after the fold
	// (chooseTail). Without it everything after the leading standing context
	// folds.
	keepRecent bool
}

// foldConversationForCompaction folds dest's foldable history (dest is the root
// or a sub-thread) into an UNSUMMARIZED bounded-compaction thread spliced into
// dest — the worker-side port of the browser /compact fold. It relocates the
// leading contiguous run of foldable items into a new thread carrying the
// /compact control flags and a summarization prompt, leaving the leading
// standing-context run (rules, plans, the sticky system prompt) at the parent.
//
// The thread is spliced UNSUMMARIZED (needsStrategyRun, no result); the caller
// then lets checkForNewThreads pick it up and run it through the Phase-3
// folded-compaction summarizer, which also merges the whole operation into one
// undo group (undoGrouping.markCompactionStart).
//
// Convergence invariant: each fold SWALLOWS prior summarized compaction
// threads (nested whole, transcript included, see condenseForRefold),
// so the conversation always converges to [standing context][one summary
// thread][recent tail] — summaries never accumulate, and each new summary
// carries the prior one's content forward as part of its source. A session
// thread converges the same way: earlier invocation messages fold like any
// other content, with their run records preserved on the fold (foldedRunsIn).
// Only an in-flight fold that has not yet committed its summary is pinned
// (pendingCompactionFold), along with sticky preventUserDeletion items and the
// thread's most recent invocation message (lastInvocationIndex).
//
// Returns the new thread's item id and true when a fold happened, ("", false,
// nil) when there was nothing foldable, and a BoundedCompactionError when
// encoding or the fingerprinted commit failed.
func (r *run) foldConversationForCompaction(dest threadContext, opts compactFoldOptions) (string, bool, error) {
	items := r.itemsIn(dest)

	// Classify by POSITION, matching the browser /compact fold (not recovery's
	// per-item token rule): keep only the LEADING run of standing context — rules,
	// agents files, memory, and sticky preventUserDeletion items — at the parent.
	// Once the first conversational item appears, sweep EVERYTHING after it into
	// the thread, including mid-conversation context/file items the model produced
	// (those are standing context only while leading). foldStart is the first item
	// we fold.
	// The thread's most recent invocation message is the one item a fold may not
	// take (lastInvocationIndex): the open run's outcome is stamped there, and
	// the thread's liveness is read off it.
	pinnedInvocation := lastInvocationIndex(items)

	foldStart := -1
	inLeading := true
	for i := range items {
		it := items[i]
		if it.PreventUserDeletion {
			continue // sticky — stays at parent, transparent to the leading run
		}
		if i == pinnedInvocation {
			// Pinned, but conversational, so it still ends the leading
			// standing-context run.
			inLeading = false
			continue
		}
		if inLeading {
			if isConversationalItemType(it.Type) {
				inLeading = false // first conversational item ends the leading run; it folds
			} else if it.ItemID != "" && it.ToolUseID == "" {
				continue // a leading standing-context item — keep at parent
			}
		}
		if pendingCompactionFold(it) {
			continue // an in-flight fold awaiting its summary — pinned, never nested
		}
		foldStart = i
		break
	}
	if foldStart < 0 {
		return "", false, nil
	}

	// Extend the contiguous fold to the end, stopping before the first interior
	// pin — an in-flight unsummarized fold or a sticky item that must stay put.
	// Summarized compaction threads are content and fold along with everything
	// else, so with no interior pins this covers everything after the leading
	// context.
	prefixStart := foldStart
	prefixEnd := foldStart + 1
	for prefixEnd < len(items) {
		it := items[prefixEnd]
		if it.PreventUserDeletion || pendingCompactionFold(it) || prefixEnd == pinnedInvocation {
			break
		}
		prefixEnd++
	}

	// keep is the current turn's request when the tail opens partway through that
	// turn: it stays in place, ahead of the summary, while the rest folds.
	var keep []int
	if opts.keepRecent {
		tailStart, request := r.manualTailStart(dest, items, prefixStart, pinnedInvocation)
		prefixEnd = min(prefixEnd, tailStart)
		if request >= prefixStart && request < prefixEnd {
			keep = []int{request}
		}
	}
	folding := make([]ConversationItem, 0, prefixEnd-prefixStart)
	for i := prefixStart; i < prefixEnd; i++ {
		if len(keep) == 0 || i != keep[0] {
			folding = append(folding, items[i])
		}
	}
	if opts.keepRecent && (len(folding) == 0 || estimateItemsWireTokens(folding, items) < minManualFoldTokens) {
		return "", false, nil
	}

	// A range holding nothing but already-summarized compaction threads would
	// only re-summarize existing summaries — nothing new to compact.
	hasFresh := false
	for _, it := range folding {
		if !summarizedCompactionThread(it) {
			hasFresh = true
			break
		}
	}
	if !hasFresh {
		return "", false, nil
	}

	// Fingerprint the exact snapshot being folded so the splice aborts if the doc
	// changed underneath (an undo, a queued-message promotion). The synthesized
	// prompt id lives only inside the folded thread's nested items — it matches
	// nothing in the target array, excluding nothing from the fingerprint.
	promptID := generateItemID()
	records, err := canonicalCompactionRecords(items, promptID)
	if err != nil {
		return "", false, &BoundedCompactionError{Reason: BoundedCompactionSourceEncoding, Message: "compaction fold could not encode canonical source: " + err.Error(), Cause: err}
	}
	fingerprint := compactionSourceFingerprint(records)

	// Nested items: the folded run (prior summaries stripped of their run-control
	// flags, everything else verbatim) + the summarization prompt item. Its content is
	// DefaultSummarizationPrompt, the same text the summarizer sends as the
	// final user message, so the visible item states the instruction that
	// actually ran; CompactionPromptItemID excludes it from the source history.
	promptItem := ConversationItem{
		Type:    ItemTypeUser,
		ItemID:  promptID,
		Content: DefaultSummarizationPrompt,
	}
	// These items are about to be lifted into the new summary thread, so each
	// stands one compaction deeper than the array they leave.
	depth := 1 + r.compactionDepthOfThread(dest.itemID)
	nested := make([]ConversationItem, 0, len(folding)+1)
	for _, it := range folding {
		nested = append(nested, condenseForRefold(it, depth))
	}
	nested = append(nested, promptItem)
	nestedJSON, err := json.Marshal(nested)
	if err != nil {
		return "", false, &BoundedCompactionError{Reason: BoundedCompactionSourceEncoding, Message: "compaction fold could not encode folded items: " + err.Error(), Cause: err}
	}

	threadID := generateItemID()
	summaryItem := ConversationItem{
		Type:                   ItemTypeThread,
		ItemID:                 threadID,
		Timestamp:              time.Now().Format(time.RFC3339),
		Goal:                   "Compacted conversation history",
		BoundedCompaction:      true,
		CompactionPromptItemID: promptID,
		NeedsStrategyRun:       true,
		NoAutoSelect:           true,
		NoContextSeed:          true,
		HandoffPromote:         opts.handoffPromote,
		Items:                  nestedJSON,
		FoldedRuns:             foldedRunsIn(folding),
	}

	if !r.foldPrefixIntoSummaryTracked(dest.itemID, prefixStart, prefixEnd-prefixStart, keep, summaryItem, promptID, fingerprint) {
		return "", false, &BoundedCompactionError{Reason: BoundedCompactionSourceChanged, Message: "conversation changed during compaction; nothing was folded"}
	}
	return threadID, true, nil
}

// manualTailStart is the item index where /compact's verbatim tail begins in
// dest's items, by the rule the automatic fold uses (chooseTail). The pins are
// /compact's own: sticky items, an in-flight fold and the thread's latest
// invocation message. The window is that of dest's effective model.
//
// /compact has no rejected request to read the envelope (system prompt and
// tools) from, so B here is the window less the output reserve and summary
// floor. That overstates B by the envelope, which matters only at the top of
// the setting's range on a conversation already near the window. With no known
// window there is no headroom bound and the share alone decides.
//
// request is the item index of the user message the tail's turn began with,
// when it lies before the tail and stays verbatim ahead of the summary
// (tailCut.request); -1 when there is none.
func (r *run) manualTailStart(dest threadContext, items []ConversationItem, foldStart, pinnedInvocation int) (start, request int) {
	units := recoveryAtomicUnits(items)
	lo := 0
	for lo < len(units) && units[lo].start < foldStart {
		lo++
	}
	bounds := tailBounds{keepFraction: r.keepRecentFraction(), headroom: math.MaxInt64, newestBudget: math.MaxInt64}
	if info, _, _ := r.windowInfo(r.doc.ResolveEffectiveModelConfig(dest.itemID)); info.WindowTokens > 0 {
		fullBudget := int64(info.WindowTokens-info.ReserveTokens) - recoverySummaryFloorTokens
		bounds.headroom = int64(float64(fullBudget) * compactionHeadroomFraction)
		bounds.newestBudget = fullBudget
	}
	cut := chooseTail(items, units, lo, func(u recoveryUnit) tailRole {
		it := items[u.start]
		switch {
		case it.PreventUserDeletion || pendingCompactionFold(it) || u.start == pinnedInvocation:
			return tailPinned
		case !isConversationalItemType(it.Type):
			return tailStanding
		}
		return tailFoldable
	}, bounds)
	request = -1
	if cut.request >= 0 {
		request = units[cut.request].start
	}
	if cut.k >= len(units) {
		return len(items), request
	}
	return units[cut.k].start, request
}

// foldPrefixIntoSummaryTracked commits a recovery fold as a single, atomically
// undoable operation. It performs the same fingerprint recheck-and-splice under
// one ycrdtMu hold as ConversationDocument.FoldPrefixIntoSummaryIfUnchanged, but
// runs the splice under the author origin with the UndoManager capturing,
// bracketed by StopCapturing so the whole delete+insert forms its own undo group.
// This gives recovery folds the same undo semantics as the browser /compact
// fold: one undo restores the pre-fold history and removes the summary thread,
// instead of the fold lingering as an un-undoable item while the rest of the
// conversation undoes around it. Returns false without mutating when the source
// changed under the recheck, or when the thread threadItemID ("" is the root) has
// gone; the array is found in the same hold as the splice. The summary's nested
// copy of the range is rebuilt from that same read (refoldFromLive), so a folded
// sub-thread lands as it stands, not as it stood before the reduce. keep is
// spliceSummaryIntoPrefix's: indices inside the range left in place rather than
// folded.
func (w *ConversationWorker) foldPrefixIntoSummaryTracked(threadItemID string, start, count int, keep []int, summary ConversationItem, promptID, expectedFingerprint string) bool {
	return w.foldPrefixIntoSummaryTrackedWith(threadItemID, start, count, keep, summary, promptID, expectedFingerprint, trackedFold{})
}

// trackedFold is what foldPrefixIntoSummaryTrackedWith asks beyond the fold
// itself.
type trackedFold struct {
	// allow, when set, is asked in the splice's hold, of the array as read
	// there, whether the fold may still be made: for a condition the fingerprint
	// cannot see, since it holds only the range's wire form steady (a thread's is
	// its call and result, never whether it is running).
	allow func(current []ConversationItem) bool
	// summaryFirst places the summary ahead of the kept items rather than after
	// them (spliceSummaryIntoPrefix).
	summaryFirst bool
}

// foldPrefixIntoSummaryTrackedWith is foldPrefixIntoSummaryTracked with opts.
func (w *ConversationWorker) foldPrefixIntoSummaryTrackedWith(threadItemID string, start, count int, keep []int, summary ConversationItem, promptID, expectedFingerprint string, opts trackedFold) bool {
	if count <= 0 {
		return false
	}
	ycrdtMu.Lock()
	defer ycrdtMu.Unlock()
	arr := w.doc.threadItemsArrayLocked(threadItemID)
	if arr == nil {
		return false
	}
	current, ok := w.doc.foldFingerprintUnchangedLocked(arr, start, count, promptID, expectedFingerprint)
	if !ok {
		return false
	}
	if summary, ok = refoldFromLive(summary, current, start, count, keep); !ok {
		return false
	}
	if opts.allow != nil && !opts.allow(current) {
		return false
	}
	// Bind the UndoManager to the current items array before capturing, so a
	// post-load array-pointer swap can't leave the fold untracked.
	w.tracker.refreshScopeIfNeeded()
	um := w.tracker.ensureUndoManager()
	um.StopCapturing()
	before := w.tracker.markNextLocked()
	ycrdt.Transact(w.doc.doc, func(_ *ycrdt.Transaction) {
		spliceSummaryIntoPrefix(arr, start, count, keep, summary, opts.summaryFirst)
	}, w.doc.authorID, true)
	um.StopCapturing()
	// A fold still owed its summary is merged with that summary's run on idle,
	// starting from this group — not from whatever tops the stack by the time
	// the pickup runs.
	if summary.NeedsStrategyRun && w.tracker.markNextLocked() != before {
		w.tracker.noteFoldGroupLocked(summary.ItemID)
	}
	return true
}

func (r *run) compactionCancelled() bool {
	if r.loadState() == StateCancelling {
		return true
	}
	select {
	case <-r.done:
		return true
	default:
		return false
	}
}
