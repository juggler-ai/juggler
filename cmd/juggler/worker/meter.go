//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"

	"juggler/cmd/juggler/providers/provider"
)

// The meter: one line, appended to the thread before each model call that is
// offered fresh_context, telling the model how full its context is.
//
// A model cannot see its own context fill, and fresh_context is worth calling
// only when the context it replaces is large; without a reading the only thing
// that acts on a full window is the automatic fold, at a ceiling the model never
// knew it was nearing. The meter is said only where the model can act on it:
// a turn not offered fresh_context (the capability switched off, a strategy or
// subagent that withholds it) is told nothing. It states the context and the
// window and nothing else — not spend, time or a call count, which tell the
// model nothing about whether to hand off and invite it to wind down early.
//
// The context is this thread's own: a thread has its own context, so a
// sub-thread is never shown its parent's.
//
// It is a system-reminder, as the date notice is, appended so the request
// stays append-only; old lines are conversational and fold with the rest of the
// history. The transcript draws no row for it — the person has the footer's
// context pill, which reads the same anchor (meterContext), so the two never
// disagree.

// meterSource tags the meter's system-reminder.
const meterSource = "meter"

// meterReading is what one meter line states.
type meterReading struct {
	// Context is the prompt size of the thread's latest round-trip that measured
	// one. ContextApproximate marks a local estimate.
	Context            int64
	ContextApproximate bool
	// Window is the thread's model's context window, 0 when unknown.
	Window int64
}

// announceMeter appends this thread's meter line once the turn's tools are
// known, after everything else the boundary appends, so it is the last thing
// the model reads before it answers. Nothing is said on a turn not offered
// fresh_context, or before any round-trip of the thread has measured its prompt
// since its last fold (meterContext).
//
// Once per round-trip: a boundary re-entered with no round-trip since the last
// line — a barren turn retried, a request rebuilt after a compaction — adds
// nothing, since nothing it would say has changed. In a recovery loop whose
// trouble is the context's size, a line per pass would grow the context with
// every attempt to shrink it.
//
// On a provider whose cheap continuation takes tool results and nothing after
// them (ContinuesOnToolResultsOnly — the Claude Code CLI) the line is left out
// where the request would otherwise end on those results, and said where it
// already carries something else: the message a run starts on, a steering
// message, another notice. Said after the results, it would cost a CLI respawn
// at every tool round-trip.
//
// A provider that keeps its own history (KeepsOwnHistory — an ACP agent) is
// told nothing: it is sent only what is new, so the prompt measured here is not
// its context, and a fresh_context would fold a transcript it never reads back.
func (r *run) announceMeter() {
	if !r.t.offeredTools[freshContextToolName] || keepsOwnHistory(r.resolveModelConfig()) {
		return
	}
	items := r.getTargetItems()
	for _, it := range slices.Backward(items) {
		if namesRoundTrip(it) {
			break
		}
		if it.Type == ItemTypeSystemReminder && it.Source == meterSource {
			return
		}
	}
	if r.continuesOnToolResultsOnly() && endsOnToolResults(items) {
		return
	}
	var reading meterReading
	reading.Context, reading.ContextApproximate = r.meterContext()
	if reading.Context <= 0 {
		return
	}
	if info, _, ok := r.windowInfo(nil); ok && info.WindowTokens > 0 {
		reading.Window = int64(info.WindowTokens)
	}
	id := generateItemID()
	// The line has no row, so it never stands as an undo step of its own: it is
	// undone with the input of the call it opens (AppendJoiningStepBelow).
	r.tracker.AppendJoiningStepBelow(r.t.thread.itemID, ConversationItem{
		Type:      ItemTypeSystemReminder,
		ItemID:    id,
		Content:   meterLine(reading),
		Source:    meterSource,
		Timestamp: r.clock.Now().Format(time.RFC3339),
	})
	// A turn a finish hook asked for is withdrawn whole when it comes to
	// nothing, so the run ends on the answer it was held at
	// (withdrawFinishHold); the line said for it goes with it.
	if len(r.t.finishHold.unanswered) > 0 {
		r.t.finishHold.unanswered = append(r.t.finishHold.unanswered, id)
	}
}

// continuesOnToolResultsOnly reports whether the thread's provider is one whose
// cheap continuation carries tool results alone. An unregistered provider is
// assumed not to be, as providerHonorsForcedTools assumes the common case.
func (r *run) continuesOnToolResultsOnly() bool {
	cfg := r.resolveModelConfig()
	if cfg == nil {
		return false
	}
	info, ok := provider.GetProviderInfo(cfg.Provider)
	return ok && info.ContinuesOnToolResultsOnly
}

// endsOnToolResults reports whether the newest item that reaches the wire is a
// tool's result: a tool call, a meta-tool result, or a thread's tile, each of
// which renders as a tool_use and its tool_result. A compaction fold is the
// exception among threads: its summary or note is a user message
// (buildThreadResultMap).
func endsOnToolResults(items []ConversationItem) bool {
	for _, it := range slices.Backward(items) {
		switch it.Type {
		case ItemTypeThread:
			if it.Superseded != "" {
				continue // reaches no wire
			}
			return !it.BoundedCompaction
		case ItemTypeToolAction, ItemTypeMetaToolResult:
			return true
		case ItemTypeUser, ItemTypeAssistant, ItemTypeThinking, ItemTypeSystemReminder, ItemTypeGuidance:
			return false
		}
	}
	return false
}

// meterAnchorLookback is how many round-trips back the context reading walks
// for one that measured its prompt: MAX_ANCHOR_LOOKBACK in conversation-usage.js,
// so the meter and the footer's pill stop at the same place.
const meterAnchorLookback = 5

// meterContext reads the thread's round-trips the way the footer's pill does
// (transaction-anchor.js, findRoundTripTxnIds; contextReadingFromBlob): a
// round-trip is named by the items it produced — its text, its reasoning, its
// tool calls and its meta-tool results, never the user message on its input
// side — and its prompt size by its transaction blob. It returns the prompt
// size of the newest round-trip that measured one, and whether that is a local
// estimate; 0 when none within meterAnchorLookback did.
//
// Only round-trips since the thread's last fold count: a fold shrank the
// context, and every call before it measured the history it took. The walk
// stops at a fold, and at a round-trip a fold left standing in its kept tail
// (TailTxnIDs), which sits after the fold but is just as old. Between a fold
// and the next call there is no reading, and the meter says nothing.
func (r *run) meterContext() (int64, bool) {
	items := r.getTargetItems()
	var stale []string
	for _, it := range items {
		if it.Type == ItemTypeThread && it.BoundedCompaction {
			stale = append(stale, it.TailTxnIDs...)
		}
	}
	var seen []string
	for _, it := range slices.Backward(items) {
		if len(seen) == meterAnchorLookback {
			break
		}
		if it.Type == ItemTypeThread && it.BoundedCompaction {
			break
		}
		if !namesRoundTrip(it) {
			continue
		}
		if slices.Contains(stale, it.TransactionID) {
			break
		}
		if !slices.Contains(seen, it.TransactionID) {
			seen = append(seen, it.TransactionID)
		}
	}
	for _, txnID := range seen {
		if tokens, approx, ok := r.measuredPrompt(txnID); ok {
			return tokens, approx
		}
	}
	return 0, false
}

// namesRoundTrip reports whether it is a round-trip's output carrying that
// round-trip's id (isRoundTripOutput).
func namesRoundTrip(it ConversationItem) bool {
	return it.TransactionID != "" && isRoundTripOutput(it.Type)
}

// measuredPrompt reads a round-trip's prompt size from its transaction blob,
// reporting false when the blob is gone or the call never measured its prompt
// (stopped before usage arrived, or failed).
func (r *run) measuredPrompt(txnID string) (int64, bool, bool) {
	if r.txnStore == nil {
		return 0, false, false
	}
	data, err := r.txnStore.Load(r.conversationID, txnID)
	if err != nil {
		return 0, false, false
	}
	var blob struct {
		InputTokens            int64 `json:"inputTokens"`
		InputTokensApproximate bool  `json:"inputTokensApproximate"`
	}
	if json.Unmarshal(data, &blob) != nil || blob.InputTokens <= 0 {
		return 0, false, false
	}
	return blob.InputTokens, blob.InputTokensApproximate, true
}

// meterLine renders a reading. The window is left out when it is not known
// rather than stated as zero.
func meterLine(m meterReading) string {
	ctx := groupDigits(m.Context)
	if m.ContextApproximate {
		ctx = "~" + ctx
	}
	if m.Window > 0 {
		ctx += " / " + groupDigits(m.Window)
	}
	return "meter: context " + ctx + " tokens"
}

// groupDigits renders n with thousands separators. The meter states exact
// counts, unlike formatTokenCount's 48k: a model deciding whether a handoff is
// worth it is comparing figures a few thousand apart.
func groupDigits(n int64) string {
	s := strconv.FormatInt(n, 10)
	neg := strings.HasPrefix(s, "-")
	if neg {
		s = s[1:]
	}
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(c)
	}
	if neg {
		return "-" + b.String()
	}
	return b.String()
}
