//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"testing"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// How long a turn worked: the figure a thread keeps once its turn rests
// (lastTurnMs), and the anchor of a turn parked on its tools. A parked turn has
// no live run — its goroutine has retired and its anchor is in its boundary — so
// everything that corrects or ends the timer has to reach it there.

// parkedTurn is a worker whose root turn began a minute ago and is parked on one
// tool in the given state, its goroutine retired.
func parkedTurn(t *testing.T, toolState string) (w *ConversationWorker, anchor int64) {
	t.Helper()
	w = NewConversationWorker("test-turn-time", "user:test")
	t.Cleanup(func() { w.doc.Destroy() })
	w.doc.InsertMessage(0, ConversationItem{Type: ItemTypeUser, ItemID: "u-1", Content: "do work"})
	w.doc.InsertMessage(1, ConversationItem{
		Type: ItemTypeToolAction, ItemID: "ta-1", ToolUseID: "tu-1", ToolName: "bash", State: toolState,
	})

	anchor = time.Now().Add(-60 * time.Second).UnixMilli()
	turn := newTurnState()
	turn.processingStartedAt.Store(anchor)
	w.registerLiveRun("", turn)
	w.currentRun().finishRetiredTurn(turn)
	w.doc.SetMetadata("processingState", map[string]any{
		"status": "processing_tools", "startedAt": anchor,
		"runs": map[string]any{rootRunKey: map[string]any{
			"activity": ActivityAwaitingLLM, "threadItemId": "", "status": "processing_tools", "startedAt": anchor,
		}},
	})
	return w, anchor
}

// nextTurnAnchor is the anchor the root's next dispatch would start from.
func nextTurnAnchor(w *ConversationWorker) int64 {
	next := newTurnState()
	w.sched.seedBoundary("", next)
	return next.processingStartedAt.Load()
}

func reconcileOnce(w *ConversationWorker) {
	w.sched.markReconcile(reconcileItemsChange)
	w.currentRun().tryReconcile()
}

// backdateApprovalWait makes the parked root turn's approval wait ms longer.
func backdateApprovalWait(t *testing.T, w *ConversationWorker, ms int64) {
	t.Helper()
	b := w.sched.turnBoundaries[""]
	if b.approvalWaitStartedAt == 0 {
		t.Fatal("a turn parked on an approval did not record when the wait began")
	}
	b.approvalWaitStartedAt -= ms
	w.sched.turnBoundaries[""] = b
}

func requireAbout(t *testing.T, what string, got, want int64) {
	t.Helper()
	if got < want-1000 || got > want+5000 {
		t.Errorf("%s = %dms, want about %dms", what, got, want)
	}
}

func TestParkedTurnTimeExcludesApprovalWait(t *testing.T) {
	w, anchor := parkedTurn(t, StatePending)
	reconcileOnce(w)
	if startedAtPresent(t, w) {
		t.Error("the elapsed digit must be hidden while the turn waits on an approval")
	}
	backdateApprovalWait(t, w, 30_000)

	w.doc.updateToolActionsWhere(func(*ycrdt.YMap, string) bool { return true }, map[string]any{keyState: StateApproved})
	reconcileOnce(w)
	requireAbout(t, "anchor advance", nextTurnAnchor(w)-anchor, 30_000)
}

func TestParkedTurnTimeExcludesFrozenGap(t *testing.T) {
	w, anchor := parkedTurn(t, StateRunning)
	sampleFreezeEndingNow(w, 30_000)
	w.currentRun().detectFrozenGap()
	requireAbout(t, "anchor advance", nextTurnAnchor(w)-anchor, 30_000)
}

func TestStoppingParkedTurnKeepsItsTimeAndEndsItsTimer(t *testing.T) {
	w, _ := parkedTurn(t, StateRunning)
	w.currentRun().handleCancel(cancelReasonUnspecified)
	requireAbout(t, "lastTurnMs", docInt64(w.doc.GetMetadata("lastTurnMs")), 60_000)
	if got := nextTurnAnchor(w); got != 0 {
		t.Errorf("the next turn inherits the stopped turn's anchor %d, want a fresh start", got)
	}
}

func TestTurnStoppedAtApprovalKeepsTimeBeforeTheWait(t *testing.T) {
	w, _ := parkedTurn(t, StatePending)
	reconcileOnce(w)
	w.currentRun().restPromotingQueue("")
	requireAbout(t, "lastTurnMs", docInt64(w.doc.GetMetadata("lastTurnMs")), 60_000)
}

func TestRestingTurnKeepsItsTime(t *testing.T) {
	w := NewConversationWorker("test-turn-time-rest", "user:test")
	t.Cleanup(func() { w.doc.Destroy() })
	r := w.currentRun()
	r.t.processingStartedAt.Store(time.Now().Add(-60 * time.Second).UnixMilli())
	r.sendStatus("streaming", "")
	r.sendStatus("idle", "")
	requireAbout(t, "lastTurnMs", docInt64(w.doc.GetMetadata("lastTurnMs")), 60_000)

	// A rest with no turn behind it says nothing about the last one.
	r.sendStatus("idle", "")
	requireAbout(t, "lastTurnMs after a second rest", docInt64(w.doc.GetMetadata("lastTurnMs")), 60_000)
}
