//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"sort"

	ycrdt "github.com/skyterra/y-crdt"
)

// OperationTracker provides undo/redo via ycrdt.UndoManager.
// UndoManager automatically observes the items Y.Array and records
// all inserts/deletes without manual snapshotting or recording.
//
// All public methods acquire ycrdtMu — callers must not hold it.
// The private emitUndoState is called under ycrdtMu from Yjs callbacks.
//
// The UndoManager is lazily initialized on first use so that
// NewOperationTracker can be called before state is loaded from disk
// without creating a competing empty items Y.Array that would conflict
// with the loaded state during Yjs merge.
type OperationTracker struct {
	doc         *ConversationDocument
	undoManager *ycrdt.UndoManager
	maxGroups   int
	// undoSeq counts undo-stack changes and rides along in the emitted
	// undoState. canUndo/canRedo alone cannot tell a client "the stack moved"
	// from "the same state re-emitted" — both stay true across a new operation —
	// so a UI holding a reference to one particular undo entry (the footer's
	// post-delete Undo offer) has no way to notice that entry is no longer on
	// top. The number changes on every emit, which is exactly that signal.
	undoSeq int
	// threadGroups holds, per thread item id, the undo group the latest message
	// appended to that thread landed in, so the run's settle can join it
	// (settleIntoThreadGroupLocked). Entries are by identity: one whose group has
	// left the stack matches nothing.
	threadGroups map[string]*ycrdt.StackItem
	// clientGroups holds, per client, the undo group that client's latest
	// tracked edit landed in, so its next edit can be grouped by the client's
	// clock (ApplyClientEdit). Entries are by identity, like threadGroups.
	clientGroups map[string]*ycrdt.StackItem
	// workerGroup is the undo group the worker's latest tracked write (origin
	// authorID) landed in, so its next one can join it however late it lands
	// (steerWorkerWriteLocked). By identity, like clientGroups.
	workerGroup *ycrdt.StackItem
	// steering is the worker transaction steerWorkerWriteLocked opened the
	// capture window for, with what it found there, so the cleanup can put the
	// clock back when the transaction turned out untracked.
	steering        *ycrdt.Transaction
	steeringFrom    ycrdt.Number
	steeringUndoSeq int
	// steerHooked records that the steering observers are on the document.
	// They read t.undoManager when they fire, so they outlive a replaced
	// manager and are registered once.
	steerHooked bool
	// stacked holds every StackItem on the undo or redo stack as of the last
	// releaseDroppedLocked, so the next one can tell which have left since.
	stacked map[*ycrdt.StackItem]bool
	// popped holds the StackItems an undo or redo has applied and taken off the
	// stacks. What they kept stays kept while a later undo or redo can follow
	// the Redone links through it, which is for as long as the manager lives;
	// ClearHistory and a replaced manager release it.
	popped []*ycrdt.StackItem
	// pruned counts every group that has left the undo stack from the front —
	// past maxGroups, by ClearHistory, or with a manager replaced by
	// refreshScopeIfNeeded — so an undoMark can turn the position it recorded
	// into the entry's index now.
	pruned int64
	// foldGroups holds, per fold thread item id, the mark of the undo group an
	// unsummarized fold landed in, until the pickup that runs its summarizer
	// takes it (CompactionMergeMark).
	foldGroups map[string]undoMark
}

// undoMark names a point in the undo stack that stays put while the stack is
// pruned from the front. A bare index does not: every push past maxGroups
// drops the oldest group and slides each entry down one place, so an index
// taken before a run names a later entry, or none, by the run's end.
//
// A mark is anchored on a stack entry by identity, together with that entry's
// position counted from the first group the tracker held (pruned + index).
type undoMark struct {
	// anchor is the entry the mark was taken on; nil when the stack was empty.
	anchor *ycrdt.StackItem
	// seq is anchor's position counted from the first group ever held; for a
	// nil anchor, the position just below the first entry pushed after the mark.
	seq int64
	// after makes the span start above anchor rather than at it.
	after bool
}

// undoMergeOutcome reports what a merge from an undoMark could do.
type undoMergeOutcome struct {
	// lost counts the span's oldest groups pruned past maxGroups before the
	// merge. What remained of the span was merged.
	lost int
	// gone is set when the anchor left the stack by an undo or by another
	// merge rather than by pruning. Nothing was merged.
	gone bool
}

// undoCaptureTimeoutMs is the UndoManager's capture window: a tracked change
// landing within it of the previous one merges into the same undo group, and
// streaming token updates (many rapid writes) coalesce into one undo that way.
// The UndoManager measures it on its own clock, when each transaction is
// applied here on the worker, which for a client's edit is not when the user
// made it — ApplyClientEdit corrects that from the client's own measurement.
// The worker's own writes are not grouped by any clock: one joins the group
// the worker's previous write opened however far apart they land
// (steerWorkerWriteLocked), so they split only at explicit boundaries.
// Logical boundaries are explicit: StopCapturing() fires at every turn-idle,
// slash command, context-item change, and undo/redo (which zeroes LastChange).
const undoCaptureTimeoutMs = 250

// auxiliaryTypes are inserted without starting a new undo group —
// they attach to whatever turn is currently being captured.
// Any type NOT listed here is treated as user-facing and starts a new group.
var auxiliaryTypes = map[string]bool{
	"thinking":         true,
	"tool-use":         true,
	"tool-action":      true,
	"tool-result":      true,
	"meta-tool-result": true,
	"guidance":         true,
	"system-reminder":  true,
}

// NewOperationTracker creates a tracker. The UndoManager is NOT initialized
// here — it is deferred to first use (or EnsureInitialized) to avoid calling
// doc.ensureItems() before loadStateFromDisk, which would create a competing
// empty Y.Array that could win the Yjs Y.Map conflict and discard loaded items.
func NewOperationTracker(doc *ConversationDocument) *OperationTracker {
	return &OperationTracker{doc: doc, maxGroups: 100}
}

// EnsureInitialized creates the UndoManager if it hasn't been created yet.
// Called explicitly after loadStateFromDisk so the UndoManager observes the
// correct (loaded) items Y.Array. Also called lazily on first mutation.
// Must be called while ycrdtMu is NOT held (it acquires the lock internally).
func (t *OperationTracker) EnsureInitialized() {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.ensureUndoManager()
}

// RefreshScope checks whether the UndoManager's scope Y.Array still matches
// the document's current items array, and re-creates the manager if they differ.
//
// This handles the Yjs Y.Map conflict that occurs on first sync: Go calls
// ensureItems() (creating array A) before the browser's initial state arrives.
// When the browser sends its own items array (B) and B wins the conflict
// (~50% of the time), root["items"] is replaced. The old UndoManager scope
// pointing at A becomes stale — subsequent browser operations modify B but
// the manager's afterTransaction hook checks ChangedParentTypes[A], which is
// never set, so nothing gets tracked and canUndo stays false.
// Must be called while ycrdtMu is NOT held (it acquires the lock internally).
func (t *OperationTracker) RefreshScope() {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.refreshScopeIfNeeded()
}

// refreshScopeIfNeeded is the lock-held implementation of RefreshScope.
func (t *OperationTracker) refreshScopeIfNeeded() {
	if t.undoManager == nil {
		t.ensureUndoManager()
		return
	}
	currentItems := t.doc.getItems()
	if currentItems == nil {
		return
	}
	if len(t.undoManager.Scopes) > 0 && t.undoManager.Scopes[0] == currentItems {
		return // scope is still valid
	}
	// Scope is stale — the browser's Y.Array won the conflict. The old
	// manager's afterTransaction handler will become a permanent no-op since
	// the old array is tombstoned. Re-create with the current array, releasing
	// what the old one's entries kept: nothing can undo them any more.
	old := t.undoManager
	t.undoManager = nil
	t.pruned += int64(len(old.UndoStack))
	t.foldGroups = nil
	t.releaseStackItemsLocked(old, slices.Concat(old.UndoStack, old.RedoStack, t.popped), nil)
	t.stacked = nil
	t.popped = nil
	t.ensureUndoManager()
}

// itemsArrayReachableFromRoot reports whether arr is a thread `items` Y.Array
// reachable from the root items array through nested thread Y.Maps at any depth.
// It climbs arr → wrapping item → thread map → wrapping item → containing array,
// repeating until it reaches root (allow) or hits a boundary it cannot traverse
// (reject). The ParentSub == "items" guard excludes sibling arrays such as
// pendingItems, whose elements must never be tombstoned by undo/redo.
func itemsArrayReachableFromRoot(arr ycrdt.IAbstractType, root *ycrdt.YArray) bool {
	for {
		arrItem := arr.GetItem() // Y.Item wrapping this nested array
		if arrItem == nil {
			return false
		}
		if arrItem.ParentSub != "items" {
			return false // e.g. a pendingItems array — not conversation content
		}
		ownerMap, ok := arrItem.Parent.(ycrdt.IAbstractType) // the thread Y.Map
		if !ok {
			return false
		}
		mapItem := ownerMap.GetItem() // Y.Item wrapping the thread Y.Map
		if mapItem == nil {
			return false
		}
		grand, ok := mapItem.Parent.(ycrdt.IAbstractType) // array holding the thread map
		if !ok {
			return false
		}
		if grand == root {
			return true // thread map sits directly in the root items array
		}
		next, ok := grand.(*ycrdt.YArray)
		if !ok {
			return false
		}
		arr = next // climb one level and repeat
	}
}

// ensureUndoManager initializes the UndoManager if needed. Called under ycrdtMu.
func (t *OperationTracker) ensureUndoManager() *ycrdt.UndoManager {
	if t.undoManager != nil {
		return t.undoManager
	}

	items := t.doc.ensureItems()

	origins := ycrdt.NewSet()
	origins.Add(t.doc.authorID)

	um := ycrdt.NewUndoManager(
		items,
		undoCaptureTimeoutMs,
		func(item *ycrdt.Item) bool {
			// Only allow tombstoning items that live within the conversation
			// `items` scope:
			// (a) elements of the root items Y.Array,
			// (b) elements of a nested thread.items Y.Array at any depth, and
			// (c) Y.Map field entries (e.g. resultSpec, data.content) inside
			//     a root- or thread-level item at any depth.
			// Everything else — notably elements of sibling arrays such as
			// pendingItems — must not be tombstoned by undo/redo.
			parent, ok := item.Parent.(ycrdt.IAbstractType)
			if !ok {
				return true
			}
			if parent == items {
				return true // (a) element of the root items array
			}
			if item.ParentSub == "" {
				// (b) element of a nested Y.Array. Allow iff that array is a
				// thread.items array reachable from root items through nested
				// thread maps at any depth.
				return itemsArrayReachableFromRoot(parent, items)
			}
			// (c) Y.Map field entry. Walk up through containing Y.Maps until we
			// reach the root items Y.Array (allow) or a Y.Array boundary. A
			// Y.Array boundary is allowed iff it is a thread.items array
			// reachable from root — so fields inside sub-thread items at any
			// depth are reversible, but fields inside non-items arrays are not.
			cur := parent
			for {
				parentItem := cur.GetItem()
				if parentItem == nil {
					return false
				}
				gp, ok2 := parentItem.Parent.(ycrdt.IAbstractType)
				if !ok2 {
					return false
				}
				if gp == items {
					return true
				}
				if arr, isArr := gp.(*ycrdt.YArray); isArr {
					return itemsArrayReachableFromRoot(arr, items)
				}
				cur = gp
			}
		},
		origins,
	)
	t.undoManager = um

	um.On("stack-item-added", ycrdt.NewObserverHandler(func(v ...interface{}) {
		if ev, ok := v[0].(ycrdt.Object); ok && ev["type"] == "undo" && ev["origin"] == t.doc.authorID {
			t.workerGroup, _ = ev["stackItem"].(*ycrdt.StackItem)
		}
		// Prune oldest group when stack grows beyond limit
		for len(um.UndoStack) > t.maxGroups {
			um.UndoStack = um.UndoStack[1:]
			t.pruned++
		}
		t.releaseDroppedLocked()
		t.emitUndoState()
	}))

	if !t.steerHooked {
		t.steerHooked = true
		t.doc.doc.On("beforeObserverCalls", ycrdt.NewObserverHandler(func(v ...interface{}) {
			if trans, ok := v[0].(*ycrdt.Transaction); ok {
				t.steerWorkerWriteLocked(trans)
			}
		}))
		t.doc.doc.On("afterTransactionCleanup", ycrdt.NewObserverHandler(func(v ...interface{}) {
			if trans, ok := v[0].(*ycrdt.Transaction); ok {
				t.endSteeringLocked(trans)
			}
		}))
	}

	return um
}

// steerWorkerWriteLocked makes a transaction the worker originated join the
// group its previous write landed in, however long ago that was. It runs once
// the transaction's changes are made and before the UndoManager looks at it,
// and holds the capture window open by moving the manager's last change into
// the future, which no clock reading can be outside of; the manager sets it to
// the present itself once it has merged.
//
// It acts only while that group is still on top with the window open, as
// ApplyClientEdit does for a client: an explicit boundary (StopCapturing, an
// undo), or another writer's group on top, leaves the decision to the
// UndoManager. Called from the document's observers, under ycrdtMu.
func (t *OperationTracker) steerWorkerWriteLocked(trans *ycrdt.Transaction) {
	um := t.undoManager
	if um == nil || trans.Origin != t.doc.authorID || t.steering != nil ||
		um.LastChange == 0 || len(um.UndoStack) == 0 || um.UndoStack[len(um.UndoStack)-1] != t.workerGroup {
		return
	}
	t.steering, t.steeringFrom, t.steeringUndoSeq = trans, um.LastChange, t.undoSeq
	um.LastChange = steeredLastChange
}

// endSteeringLocked puts the capture clock back after a steered transaction
// the UndoManager did not track — one outside its scope, such as a metadata
// write — so a write that was never captured cannot hold the window open for
// the next one. Every tracked transaction bumps undoSeq (stack-item-added).
func (t *OperationTracker) endSteeringLocked(trans *ycrdt.Transaction) {
	if t.steering != trans {
		return
	}
	t.steering = nil
	if um := t.undoManager; um != nil && t.undoSeq == t.steeringUndoSeq && um.LastChange == steeredLastChange {
		um.LastChange = t.steeringFrom
	}
}

// steeredLastChange is a last-change time later than any clock reading, so
// every transaction the UndoManager captures under it lands inside the window.
const steeredLastChange = ycrdt.Number(math.MaxInt64 / 2)

// =============================================================================
// MUTATIONS (record + apply in one step via UndoManager)
// =============================================================================

// InsertMessage inserts messages at index. Non-auxiliary types start a new undo
// group via StopCapturing so they form an independent undo unit.
func (t *OperationTracker) InsertMessage(index int, messages ...ConversationItem) {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	um := t.ensureUndoManager()
	if !allAuxiliary(messages) {
		um.StopCapturing()
	}
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		t.doc.insertMessage(index, messages...)
	}, t.doc.authorID, true)
}

// AppendMessage adds messages to the end of the root items array.
//
// It exists rather than leaving callers to write InsertMessage(length, msgs...)
// because that spelling reads the end position under one ycrdtMu hold and writes
// at it under another, and ycrdtMu is a library-safety lock: it promises no two
// y-crdt calls overlap, never that a sequence of holds is atomic. "Append" is a
// single question with a single answer, so it should be a single hold — that is
// what makes the position it writes at the position it measured.
//
// Grouping is InsertMessage's, unchanged.
func (t *OperationTracker) AppendMessage(messages ...ConversationItem) {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.appendMessageLocked(messages...)
}

// appendMessageLocked is AppendMessage for a caller already holding ycrdtMu.
func (t *OperationTracker) appendMessageLocked(messages ...ConversationItem) {
	um := t.ensureUndoManager()
	if !allAuxiliary(messages) {
		um.StopCapturing()
	}
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		t.doc.insertMessage(t.doc.getItemsLength(), messages...)
	}, t.doc.authorID, true)
}

// AppendMessageToThread adds messages to the end of the thread threadItemID,
// found by id in the same hold as the write, and reports false — writing
// nothing — when no thread has that id. A turn or a send names its thread long
// before it writes, and a viewer may delete the thread or replace it with a
// same-id copy in between; finding it at the write is what lands the messages
// in the thread the document now holds (see GetThreadItemsArray).
//
// The append is appendMessageIntoArrayLocked's.
func (t *OperationTracker) AppendMessageToThread(threadItemID string, messages ...ConversationItem) bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	arr := findThreadItemsArray(t.doc.getItems(), threadItemID)
	if arr == nil {
		return false
	}
	t.appendMessageIntoArrayLocked(arr, messages...)
	t.noteThreadGroupLocked(threadItemID)
	return true
}

// AppendJoiningStepBelow appends rowless messages to the thread threadItemID
// ("" = the root) as part of the undo step below them, never as a step of
// their own: an Undo that takes back only items the transcript draws no row
// for is a press that visibly does nothing. Auxiliary messages already join
// the step on top while its capture window is open (steerWorkerWriteLocked);
// this covers a window shut beforehand — a thread's creation shuts it, so its
// first turn's meter would otherwise stand alone. Reports false, writing
// nothing, when no thread has that id.
func (t *OperationTracker) AppendJoiningStepBelow(threadItemID string, messages ...ConversationItem) bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	um := t.ensureUndoManager()
	height := len(um.UndoStack)
	if threadItemID == "" {
		t.appendMessageLocked(messages...)
	} else {
		arr := findThreadItemsArray(t.doc.getItems(), threadItemID)
		if arr == nil {
			return false
		}
		t.appendMessageIntoArrayLocked(arr, messages...)
	}
	if stack := um.UndoStack; height > 0 && len(stack) == height+1 {
		t.mergeFromIndexLocked(height - 1)
		// The worker's next write steers into the merged step, as it would have
		// into the one the append opened.
		t.workerGroup = um.UndoStack[len(um.UndoStack)-1]
	}
	if threadItemID != "" {
		t.noteThreadGroupLocked(threadItemID)
	}
	return true
}

// noteThreadGroupLocked records the group on top of the undo stack — the one a
// tracked append just landed in — as the thread's latest. Callers MUST hold
// ycrdtMu.
func (t *OperationTracker) noteThreadGroupLocked(threadItemID string) {
	if t.undoManager == nil || len(t.undoManager.UndoStack) == 0 {
		return
	}
	if t.threadGroups == nil {
		t.threadGroups = make(map[string]*ycrdt.StackItem)
	}
	t.threadGroups[threadItemID] = t.undoManager.UndoStack[len(t.undoManager.UndoStack)-1]
}

// settleIntoThreadGroupLocked makes the tracked write in settle one undo step
// with the thread's latest appended message (the reply a settled run
// summarises), so peeling a finished thread takes the same number of undos
// whatever the clock did. Left to the capture window, the settle joined the
// reply only when it landed within captureTimeout of it, and the turn's
// bookkeeping in between (a transaction record written to disk, two batcher
// flushes) sometimes took longer.
//
// A group opened since by anything else — a viewer's edit, a sibling thread's
// reply — is not the run's: the capture window is closed first so the settle
// cannot extend it, and the settle then stays a step of its own. Callers MUST
// hold ycrdtMu.
func (t *OperationTracker) settleIntoThreadGroupLocked(threadItemID string, settle func()) {
	group := t.threadGroups[threadItemID]
	delete(t.threadGroups, threadItemID)
	if t.undoManager == nil || group == nil {
		settle()
		return
	}
	if stack := t.undoManager.UndoStack; len(stack) == 0 || stack[len(stack)-1] != group {
		t.stopCapturingLocked()
		group = nil
	}
	settle()
	if stack := t.undoManager.UndoStack; group != nil && len(stack) >= 2 && stack[len(stack)-2] == group {
		t.mergeFromIndexLocked(len(stack) - 2)
	}
}

// RemoveItemsByID deletes the items whose ids are in ids from the thread
// threadItemID, or from the root when threadItemID is "", and reports how many
// it removed. It is the undo-tracked counterpart of AppendMessage and
// AppendMessageToThread — same origin, and no new undo group, so removing what
// a turn appended stays part of that turn's group. A thread that has gone
// removes nothing.
func (t *OperationTracker) RemoveItemsByID(threadItemID string, ids []string) int {
	if len(ids) == 0 {
		return 0
	}
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	arr := t.doc.getItems()
	if threadItemID != "" {
		arr = findThreadItemsArray(arr, threadItemID)
	}
	if arr == nil {
		return 0
	}
	removing := make(map[string]bool, len(ids))
	for _, id := range ids {
		removing[id] = true
	}
	removed := 0
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		for i := int(arr.GetLength()) - 1; i >= 0; i-- {
			if m, ok := arr.Get(ycrdt.Number(i)).(*ycrdt.YMap); ok && removing[yMapString(m, keyItemID)] {
				arr.Delete(ycrdt.Number(i), 1)
				removed++
			}
		}
	}, t.doc.authorID, true)
	return removed
}

// AppendRunStarterToThread appends starter to the thread threadItemID unless a
// run is already open there, reporting whether it wrote. The thread is found,
// its trailing run read, and the starter appended in one hold: a send into the
// thread opens a run of its own, and one landing between a separate check and
// the append would leave two open records where the run has one.
func (t *OperationTracker) AppendRunStarterToThread(threadItemID string, starter ConversationItem) bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	arr := findThreadItemsArray(t.doc.getItems(), threadItemID)
	if arr == nil {
		return false
	}
	if s := runSettlementLocked(arr); s.hasRuns && !s.settled {
		return false
	}
	t.appendMessageIntoArrayLocked(arr, starter)
	return true
}

// appendMessageIntoArrayLocked adds messages to the end of a nested thread
// items Y.Array under the tracked (authorID) origin, so sub-thread turn content
// is captured by the UndoManager exactly like root content. Grouping mirrors
// AppendMessage: non-auxiliary types start a new undo group, auxiliary types
// (streaming tool/thinking content) merge with the current group. Thread items
// carrying nested Items go in via insertItemWithNested so their child array is
// populated in source order. The end position is read inside the same hold as
// the write, for the reason given on AppendMessage. Callers MUST hold ycrdtMu.
func (t *OperationTracker) appendMessageIntoArrayLocked(arr *ycrdt.YArray, messages ...ConversationItem) {
	um := t.ensureUndoManager()
	if !allAuxiliary(messages) {
		um.StopCapturing()
	}
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		index := int(arr.GetLength())
		for i, msg := range messages {
			insertItemWithNested(arr, index+i, msg)
		}
	}, t.doc.authorID, true)
}

// PromotePending moves the queued entries for the thread ("" => root) whose
// hold pc lifts to the end of its items array, in queue order, and removes them
// from the queue, returning what it moved. Held sends stay queued, in order
// (pending_hold.go). The promoted items are left unstamped (no transactionId),
// since they are the next turn's input, not part of the round-trip that was
// running when they queued, and lose their hold and send stamps, which belong to
// the queue.
//
// The whole move is one ycrdtMu hold. The thread's turn runs on a goroutine of
// its own, and the run loop's save sweeps assets and applies viewer syncs
// concurrently, so a move made in two holds would leave the messages in neither
// array for a moment: long enough for a sweep to reclaim a queued attachment,
// or for a deleted thread to take the messages with it. A thread with no items
// array to receive them keeps its queue.
//
// The append is tracked, so a promotion is undoable like a normal user send;
// taking entries off the queue is not, since queuing is not conversation
// content.
func (t *OperationTracker) PromotePending(threadItemID string, pc promoteCtx) []ConversationItem {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	queue := t.doc.getPendingArrayLocked(threadItemID)
	if queue == nil || queue.GetLength() == 0 {
		return nil
	}
	var target *ycrdt.YArray
	if threadItemID != "" {
		if target = findThreadItemsArray(t.doc.getItems(), threadItemID); target == nil {
			return nil
		}
	}
	indices := promotableIndicesLocked(queue, pc)
	if len(indices) == 0 {
		return nil
	}

	all := t.doc.getItemsFromArrayLocked(queue)
	pending := make([]ConversationItem, 0, len(indices))
	// What is written is the queued maps themselves, read before they leave
	// the queue — not pending, which went through ConversationItem and carries
	// only the fields it declares. A queued context item holds whatever the
	// browser or its plugin put there, and arrives with all of it.
	moved := make([]yNode, 0, len(indices))
	for _, i := range indices {
		item := all[i]
		item.TransactionID = ""
		pending = append(pending, item)
		n := snapshotYValue(queue.Get(ycrdt.Number(i)))
		if n.isMap {
			for _, k := range []string{keyTransactionID, keyNotBefore, keyHold, keySendID} {
				delete(n.entries, k)
			}
		}
		moved = append(moved, n)
	}
	t.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		// Last first, so each position still names the entry it was read as.
		for j := len(indices) - 1; j >= 0; j-- {
			queue.Delete(ycrdt.Number(indices[j]), 1)
		}
	}, t.doc.txOrigin())

	if target == nil {
		target = t.doc.ensureItems()
	}
	um := t.ensureUndoManager()
	if !allAuxiliary(pending) {
		um.StopCapturing()
	}
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		for _, n := range moved {
			appendYNode(target, n)
		}
	}, t.doc.authorID, true)
	return pending
}

// threadCreation is everything CreateThread writes for one new thread.
type threadCreation struct {
	// ParentThreadID names the thread the new one is created in; "" is the root.
	ParentThreadID string
	Goal           string
	// Stamp sets the new thread's own fields. It runs inside a tracked
	// transaction on the thread's Y.Map, and must only write to it.
	Stamp func(m *ycrdt.YMap)
	// Seed clones the parent's standing context (system prompt, agents files,
	// memory) into the head of the child, each with a fresh id.
	Seed bool
	// Invocation, when set, is appended to the child after the seeds, so the
	// starting context reads top-to-bottom ahead of the message that starts the
	// run.
	Invocation *ConversationItem
}

// CreateThread appends a thread to the end of its parent and writes all of it —
// the container, its stamped fields, the seeded context and the invocation
// message — as one undo group, returning the new thread's itemId. It fails, and
// writes nothing, when the parent is no longer in the document.
//
// The whole creation is one ycrdtMu hold. Threads are opened from a turn's own
// goroutine while the run loop applies viewer syncs, so a creation spread over
// several holds could aim its later writes at an array a viewer had deleted in
// between, or at whatever item had slid into the new thread's index.
//
// The undo boundaries are those of the separate calls this replaces: the
// insert starts a group, the seeds join it, and a merge from the undoMark taken
// first folds anything that started a group of its own back into the one
// creation — by mark, since on a full stack each of those groups prunes the
// oldest and shifts the creation's index.
func (t *OperationTracker) CreateThread(c threadCreation) (string, error) {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	parent := t.doc.getItems()
	if c.ParentThreadID != "" {
		parent = findThreadItemsArray(parent, c.ParentThreadID)
	}
	if parent == nil {
		return "", fmt.Errorf("thread item %q not found", c.ParentThreadID)
	}

	t.stopCapturingLocked()
	mergeFrom := t.markNextLocked()

	t.ensureUndoManager().StopCapturing()
	var threadYMap *ycrdt.YMap
	var nested *ycrdt.YArray
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		threadYMap, nested = t.doc.insertThreadCore(parent, int(parent.GetLength()), c.Goal)
	}, t.doc.authorID, true)
	threadItemID := yMapString(threadYMap, keyItemID)

	if c.Stamp != nil {
		t.doc.transactTracked(func(_ *ycrdt.Transaction) { c.Stamp(threadYMap) })
	}
	if c.Seed {
		ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
			t.doc.seedThreadFromParentInTx(parent, nested, threadYMap)
		}, t.doc.authorID, true)
	}
	if c.Invocation != nil {
		t.appendMessageIntoArrayLocked(nested, *c.Invocation)
	}

	t.mergeFromMarkLocked(mergeFrom)
	t.stopCapturingLocked()
	return threadItemID, nil
}

// threadResume is everything ResumeThread writes when a session is invoked
// again.
type threadResume struct {
	// ThreadID is the session's thread.
	ThreadID string
	// CallerThreadID names the thread making the call; "" is the root.
	CallerThreadID string
	// Goal and ResultSpec replace the thread's own when set and different.
	Goal       string
	ResultSpec string
	// Alias, when set, builds the caller's alias item from the session's goal
	// and handle as they stand after the update above.
	Alias func(goal, sessionName string) ConversationItem
	// Invocation is appended to the end of the session's transcript.
	Invocation ConversationItem
}

// ResumeThread writes a session's next invocation — the header update, the
// caller's alias item and the appended message — as one undo group. It fails,
// and writes nothing, when either the session or its caller is no longer in the
// document: an alias with no thread behind it, or a message starting a run no
// caller is waiting for, is a broken document.
//
// One ycrdtMu hold, for the reason CreateThread gives.
func (t *OperationTracker) ResumeThread(res threadResume) error {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	root := t.doc.getItems()
	threadYMap := findThreadYMap(root, res.ThreadID)
	var nested *ycrdt.YArray
	if threadYMap != nil {
		nested, _ = yMapArray(threadYMap, keyItems)
	}
	if nested == nil {
		return fmt.Errorf("session thread %s not found", res.ThreadID)
	}
	caller := root
	if res.CallerThreadID != "" {
		caller = findThreadItemsArray(root, res.CallerThreadID)
	}
	if caller == nil {
		return fmt.Errorf("calling thread %s not found", res.CallerThreadID)
	}

	t.stopCapturingLocked()
	mergeFrom := t.markNextLocked()

	goal := yMapString(threadYMap, keyGoal)
	resultSpec := yMapString(threadYMap, keyResultSpec)
	sessionName := yMapString(threadYMap, keySessionName)
	setGoal := res.Goal != "" && res.Goal != goal
	setResultSpec := res.ResultSpec != "" && res.ResultSpec != resultSpec
	if setGoal || setResultSpec {
		t.doc.transactTracked(func(_ *ycrdt.Transaction) {
			if setGoal {
				threadYMap.Set(keyGoal, res.Goal)
			}
			if setResultSpec {
				threadYMap.Set(keyResultSpec, res.ResultSpec)
			}
		})
		if setGoal {
			goal = res.Goal
		}
	}

	if res.Alias != nil {
		t.appendMessageIntoArrayLocked(caller, res.Alias(goal, sessionName))
	}
	t.appendMessageIntoArrayLocked(nested, res.Invocation)

	t.mergeFromMarkLocked(mergeFrom)
	t.stopCapturingLocked()
	return nil
}

// DeleteMessages deletes messages at the given indices (need not be sorted).
// Each call starts a new undo group so the deletion is independently undoable.
func (t *OperationTracker) DeleteMessages(indices []int) {
	if len(indices) == 0 {
		return
	}
	sorted := make([]int, len(indices))
	copy(sorted, indices)
	sort.Sort(sort.Reverse(sort.IntSlice(sorted)))

	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.ensureUndoManager().StopCapturing()
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		t.doc.deleteMessages(sorted)
	}, t.doc.authorID, true)
}

// ReplaceMessage replaces the message at index. Non-auxiliary types start a new
// undo group; auxiliary types (streaming tool content) merge with the current group.
func (t *OperationTracker) ReplaceMessage(index int, message ConversationItem) error {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	um := t.ensureUndoManager()
	if !auxiliaryTypes[message.Type] {
		um.StopCapturing()
	}
	var err error
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		err = t.doc.replaceMessage(index, message)
	}, t.doc.authorID, true)
	return err
}

// DeleteThreadItem deletes the item at index from a thread's nested items array.
// Uses authorID as the transaction origin so the deletion is tracked by the UndoManager,
// matching the browser's behaviour when a user deletes a subthread item.
// Starts a new undo group so the deletion is independently undoable/redoable.
func (t *OperationTracker) DeleteThreadItem(arr *ycrdt.YArray, index int) {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.ensureUndoManager().StopCapturing()
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		arr.Delete(ycrdt.Number(index), 1)
	}, t.doc.authorID, true)
}

// MoveMessage moves the message at fromIndex to toIndex.
func (t *OperationTracker) MoveMessage(fromIndex, toIndex int) error {
	if fromIndex == toIndex {
		return nil
	}
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.ensureUndoManager().StopCapturing()
	var err error
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		err = t.doc.moveMessage(fromIndex, toIndex)
	}, t.doc.authorID, true)
	return err
}

// ClearAll removes all items from the document.
func (t *OperationTracker) ClearAll() {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.ensureUndoManager().StopCapturing()
	ycrdt.Transact(t.doc.doc, func(_ *ycrdt.Transaction) {
		t.doc.clearAllMessages()
	}, t.doc.authorID, true)
}

// =============================================================================
// UNDO / REDO
// =============================================================================

// CanUndo reports whether there is an operation to undo.
func (t *OperationTracker) CanUndo() bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	if t.undoManager == nil {
		return false
	}
	return len(t.undoManager.UndoStack) > 0
}

// CanRedo reports whether there is an operation to redo.
func (t *OperationTracker) CanRedo() bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	if t.undoManager == nil {
		return false
	}
	return len(t.undoManager.RedoStack) > 0
}

// UndoSeq returns the sequence number of the most recent emitUndoState frame.
// Every writer of the undoState metadata map must carry this along: the map is
// replaced wholesale on each write, so a writer that omits seq erases the
// signal the footer's Undo offer (and any test waiting on a specific frame)
// keys on.
func (t *OperationTracker) UndoSeq() int {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	return t.undoSeq
}

// Undo reverses the last recorded operation group. Returns true if anything changed.
func (t *OperationTracker) Undo() bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	um := t.ensureUndoManager()
	result := um.Undo()
	// stack-item-added event (type="redo") fires inside Undo and calls emitUndoState.
	// Call it again in case Undo produced no change (empty stack).
	if result == nil {
		t.emitUndoState()
	}
	return result != nil
}

// Redo re-applies the last undone operation group. Returns true if anything changed.
func (t *OperationTracker) Redo() bool {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	um := t.ensureUndoManager()
	result := um.Redo()
	if result == nil {
		t.emitUndoState()
	}
	return result != nil
}

// StopCapturing ends the current capture window so the next mutation starts a new undo group.
// Use this to force separate undo groups between operations that would otherwise coalesce.
// No-op if the UndoManager has not been initialized yet (avoids creating a competing
// empty Y.Array before the first browser sync for new conversations).
func (t *OperationTracker) StopCapturing() {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.stopCapturingLocked()
}

// ApplyClientEdit applies a client's yjs-sync frame and groups it for undo by
// the client's clock rather than the worker's. sinceEditMs is the client's own
// measurement of how long after its previous local edit this one was made (nil
// when it has none to give, which leaves grouping to the worker's clock).
//
// It decides only against the group the client's previous edit landed in, and
// only while that group is still on top with the capture window open: an edit
// made within the window of it joins it however late it arrived, and one made
// after the window starts a group of its own however soon it arrived. Anything
// that has put a boundary there since — StopCapturing, another writer's group,
// an undo — leaves the decision to the UndoManager, as it does for every other
// writer. A frame the UndoManager does not track leaves its clock as it was.
func (t *OperationTracker) ApplyClientEdit(origin string, update []byte, sinceEditMs *int) {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	t.applyClientEditLocked(origin, update, sinceEditMs)
}

// ApplyEngineEdit applies a yjs-sync frame from the attached engine. What the
// engine writes — a tool's claim, its result — completes the worker's own tool
// calls, so while the worker's group is on top with the capture window open
// the edit joins it however late it lands, exactly as the worker's next write
// would (steerWorkerWriteLocked); the engine's clock, which measures from its
// own previous edit, says nothing about that. Otherwise it is any client's edit.
func (t *OperationTracker) ApplyEngineEdit(origin string, update []byte, sinceEditMs *int) {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	um := t.undoManager
	if um == nil || um.LastChange == 0 || len(um.UndoStack) == 0 || um.UndoStack[len(um.UndoStack)-1] != t.workerGroup {
		t.applyClientEditLocked(origin, update, sinceEditMs)
		return
	}
	lastChange, seq := um.LastChange, t.undoSeq
	um.LastChange = steeredLastChange
	t.doc.applySyncUpdateLocked(update, nil, origin)
	if t.undoSeq == seq && um.LastChange == steeredLastChange {
		um.LastChange = lastChange
	}
}

func (t *OperationTracker) applyClientEditLocked(origin string, update []byte, sinceEditMs *int) {
	um := t.undoManager
	ownGroupOnTop := um != nil && origin != "" && um.LastChange != 0 &&
		len(um.UndoStack) > 0 && um.UndoStack[len(um.UndoStack)-1] == t.clientGroups[origin]
	steered := ownGroupOnTop && sinceEditMs != nil
	lastChange := ycrdt.Number(0)
	if steered {
		lastChange = um.LastChange
		if *sinceEditMs < undoCaptureTimeoutMs {
			um.LastChange = ycrdt.Number(ycrdt.GetUnixTime())
		} else {
			um.StopCapturing()
		}
	}

	seq := t.undoSeq
	t.doc.applySyncUpdateLocked(update, nil, origin)
	// Every transaction the UndoManager tracks emits stack-item-added, whose
	// handler bumps undoSeq; nothing else under this hold does.
	tracked := um != nil && t.undoSeq != seq
	if !tracked {
		if steered {
			um.LastChange = lastChange
		}
		return
	}
	if origin == "" {
		return
	}
	if t.clientGroups == nil {
		t.clientGroups = make(map[string]*ycrdt.StackItem)
	}
	t.clientGroups[origin] = um.UndoStack[len(um.UndoStack)-1]
}

// stopCapturingLocked is StopCapturing for a caller already holding ycrdtMu, so
// a decision and the undo-group boundary that precedes its write can share one
// hold. The UndoManager's own StopCapturing only resets its capture clock.
func (t *OperationTracker) stopCapturingLocked() {
	if t.undoManager == nil {
		return
	}
	t.undoManager.StopCapturing()
}

// UndoStackLen returns the current number of undo groups.
func (t *OperationTracker) UndoStackLen() int {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	return t.undoStackLenLocked()
}

// undoStackLenLocked is UndoStackLen for a caller already holding ycrdtMu.
func (t *OperationTracker) undoStackLenLocked() int {
	if t.undoManager == nil {
		return 0
	}
	return len(t.undoManager.UndoStack)
}

// MarkUndoTop marks the group on top of the undo stack, so a merge from the
// mark starts at that group. On an empty stack it marks the first group
// pushed afterwards.
func (t *OperationTracker) MarkUndoTop() undoMark {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	return t.markTopLocked()
}

// MarkUndoNext marks the point above the top of the undo stack, so a merge
// from the mark starts at the first group pushed afterwards.
func (t *OperationTracker) MarkUndoNext() undoMark {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	return t.markNextLocked()
}

// markTopLocked is MarkUndoTop for a caller already holding ycrdtMu.
func (t *OperationTracker) markTopLocked() undoMark {
	m := t.markNextLocked()
	if m.anchor != nil {
		m.after = false
	}
	return m
}

// markNextLocked is MarkUndoNext for a caller already holding ycrdtMu.
func (t *OperationTracker) markNextLocked() undoMark {
	n := t.undoStackLenLocked()
	if n == 0 {
		return undoMark{seq: t.pruned - 1, after: true}
	}
	return undoMark{anchor: t.undoManager.UndoStack[n-1], seq: t.pruned + int64(n) - 1, after: true}
}

// markStartLocked resolves m to the index on the undo stack its span starts
// at now. An anchor that is still on the stack sits exactly pruned places
// below where it was marked, since nothing else moves an entry without taking
// it off the stack. Called under ycrdtMu with the UndoManager present.
func (t *OperationTracker) markStartLocked(m undoMark) (int, undoMergeOutcome) {
	if m.anchor != nil {
		stack := t.undoManager.UndoStack
		if i := m.seq - t.pruned; i >= 0 && i < int64(len(stack)) && stack[i] == m.anchor {
			if m.after {
				i++
			}
			return int(i), undoMergeOutcome{}
		}
		if m.seq >= t.pruned {
			return 0, undoMergeOutcome{gone: true}
		}
	}
	first := m.seq
	if m.after {
		first++
	}
	if first < t.pruned {
		return 0, undoMergeOutcome{lost: int(t.pruned - first)}
	}
	return int(first - t.pruned), undoMergeOutcome{}
}

// MergeFromMark collapses every undo group from m's span onward into one, so
// a multi-step operation — a compaction whose summarizer spans several writes,
// a browser-bracketed command — undoes in a single press. When the cap has
// pruned the span's oldest groups, what remains is merged; when the anchor
// left the stack another way, nothing is. The outcome says which, for the
// caller to log.
func (t *OperationTracker) MergeFromMark(m undoMark) undoMergeOutcome {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	return t.mergeFromMarkLocked(m)
}

// mergeFromMarkLocked is MergeFromMark for a caller already holding ycrdtMu.
func (t *OperationTracker) mergeFromMarkLocked(m undoMark) undoMergeOutcome {
	if t.undoManager == nil {
		return undoMergeOutcome{}
	}
	start, out := t.markStartLocked(m)
	if !out.gone {
		t.mergeFromIndexLocked(start)
	}
	return out
}

// noteFoldGroupLocked records the group on top of the undo stack as the one
// the unsummarized fold threadItemID landed in, for the pickup that runs its
// summarizer to merge from (CompactionMergeMark). Called under ycrdtMu.
func (t *OperationTracker) noteFoldGroupLocked(threadItemID string) {
	if t.undoStackLenLocked() == 0 {
		return
	}
	if t.foldGroups == nil {
		t.foldGroups = make(map[string]undoMark)
	}
	t.foldGroups[threadItemID] = t.markTopLocked()
}

// CompactionMergeMark returns where the undo merge for the compaction thread
// threadItemID's summarizer run starts: the fold's own group when that is
// still on the stack, so anything written between the fold and the pickup —
// the assumed-window notice beside it — undoes with it. A fold the tracker
// did not record, or whose group has left the stack (undone and redone), marks
// the top of the stack instead.
func (t *OperationTracker) CompactionMergeMark(threadItemID string) undoMark {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	m, ok := t.foldGroups[threadItemID]
	delete(t.foldGroups, threadItemID)
	if ok && t.undoManager != nil {
		if _, out := t.markStartLocked(m); !out.gone && out.lost == 0 {
			return m
		}
	}
	return t.markTopLocked()
}

// mergeFromIndexLocked collapses every UndoStack entry from startIdx onward
// into a single group living at startIdx, for a caller already holding
// ycrdtMu. An index is only good within the ycrdtMu hold that read it: a span
// that outlives the hold merges from an undoMark instead.
//
// The merge is structurally identical to the captureTimeout-driven merge
// inside the UndoManager — same MergeDeleteSets calls, just done after the
// fact across an arbitrary span instead of pairwise during capture.
//
// No-op if startIdx is out of range or there is nothing to merge.
func (t *OperationTracker) mergeFromIndexLocked(startIdx int) {
	if t.undoManager == nil {
		return
	}
	stack := t.undoManager.UndoStack
	if startIdx < 0 || startIdx >= len(stack)-1 {
		return
	}
	merged := stack[startIdx]
	for i := startIdx + 1; i < len(stack); i++ {
		merged.Deletions = ycrdt.MergeDeleteSets([]*ycrdt.DeleteSet{merged.Deletions, stack[i].Deletions})
		merged.Insertions = ycrdt.MergeDeleteSets([]*ycrdt.DeleteSet{merged.Insertions, stack[i].Insertions})
	}
	t.undoManager.UndoStack = stack[:startIdx+1]
	t.releaseDroppedLocked()
	t.emitUndoState()
}

// ClearHistory clears the undo/redo stacks without modifying document content.
func (t *OperationTracker) ClearHistory() {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()
	if t.undoManager == nil {
		return
	}
	t.pruned += int64(len(t.undoManager.UndoStack))
	// Nothing cleared can be restored again, so what its entries kept is
	// released and collected now rather than at the next reload.
	um := t.undoManager
	t.releaseStackItemsLocked(um, slices.Concat(um.UndoStack, um.RedoStack, t.popped), nil)
	um.Clear()
	t.foldGroups = nil
	t.threadGroups = nil
	t.clientGroups = nil
	t.stacked = nil
	t.popped = nil
	t.emitUndoState()
}

// releaseDroppedLocked releases what the StackItems that have left the undo
// and redo stacks since its last call kept from garbage collection.
//
// The UndoManager keeps every in-scope item a tracked transaction deletes, and
// each of its ancestors, so an undo can bring it back; y-crdt lets go only in
// Clear. An entry pruned past maxGroups, or dropped with the whole redo stack
// by a fresh tracked edit, can never be applied again, so nothing can restore
// what only it kept; left kept, that content stays in memory and in every save
// for the life of the worker.
//
// An entry popped by the undo or redo that applies it is not released: what it
// deleted is restored as copies whose Redone links run through the originals,
// and a later redo follows those links. It goes to popped, which ClearHistory
// releases.
// Called under ycrdtMu.
func (t *OperationTracker) releaseDroppedLocked() {
	um := t.undoManager
	if um == nil {
		return
	}
	popping := um.Undoing || um.Redoing
	current := make(map[*ycrdt.StackItem]bool, len(um.UndoStack)+len(um.RedoStack))
	remaining := make([]*ycrdt.StackItem, 0, len(um.UndoStack)+len(um.RedoStack))
	for _, stack := range [][]*ycrdt.StackItem{um.UndoStack, um.RedoStack} {
		for _, si := range stack {
			if !current[si] {
				current[si] = true
				remaining = append(remaining, si)
			}
		}
	}
	var dropped []*ycrdt.StackItem
	for si := range t.stacked {
		if !current[si] {
			dropped = append(dropped, si)
		}
	}
	t.stacked = current
	if popping {
		t.popped = append(t.popped, dropped...)
	} else if len(dropped) > 0 {
		t.releaseStackItemsLocked(um, dropped, remaining)
	}
}

// releaseStackItemsLocked un-keeps what um's dropped entries deleted, keeps
// again what its remaining entries deleted, and garbage-collects whatever of
// the dropped deletions is left unkept. Un-keeping an item un-keeps its
// ancestors too, so the remaining entries must be re-kept after, not merely
// skipped: one may hold a deletion beneath an item a dropped entry also
// deleted. Called under ycrdtMu.
func (t *OperationTracker) releaseStackItemsLocked(um *ycrdt.UndoManager, dropped, remaining []*ycrdt.StackItem) {
	if um == nil || len(dropped) == 0 {
		return
	}
	inScope := func(item *ycrdt.Item) bool {
		for _, scope := range um.Scopes {
			if ycrdt.IsParentOf(scope, item) {
				return true
			}
		}
		return false
	}
	doc := t.doc.doc
	sets := make([]*ycrdt.DeleteSet, 0, len(dropped))
	doc.Transact(func(trans *ycrdt.Transaction) {
		mark := func(stack []*ycrdt.StackItem, keep bool) {
			for _, si := range stack {
				ycrdt.IterateDeletedStructs(trans, si.Deletions, func(s ycrdt.IAbstractStruct) {
					if item, ok := s.(*ycrdt.Item); ok && inScope(item) {
						ycrdt.KeepItem(item, keep)
					}
				})
			}
		}
		mark(dropped, false)
		mark(remaining, true)
		for _, si := range dropped {
			sets = append(sets, si.Deletions)
		}
	}, docInternalOrigin)
	if doc.GC {
		ycrdt.TryGc(ycrdt.MergeDeleteSets(sets), doc.Store, doc.GCFilter)
	}
}

// =============================================================================
// INTERNAL
// =============================================================================

// emitUndoState writes canUndo/canRedo/seq to document metadata so the browser
// reads it reactively via Yjs sync. Called under ycrdtMu.
func (t *OperationTracker) emitUndoState() {
	var canUndo, canRedo bool
	if t.undoManager != nil {
		canUndo = len(t.undoManager.UndoStack) > 0
		canRedo = len(t.undoManager.RedoStack) > 0
	}
	t.undoSeq++
	t.doc.setMetadata(keyUndoState, map[string]any{
		keyCanUndo: canUndo,
		keyCanRedo: canRedo,
		keySeq:     t.undoSeq,
	})
}

// undoableTransactionIDs returns transaction IDs referenced by items that are
// restorable via the active undo/redo stacks. These blobs must not be GC'd.
//
// Walks each StackItem's Deletions (items deleted during a tracked transaction
// that can be restored by undo/redo). Live items are handled by collectRefs.
// This avoids false positives from items whose redo entry was cleared but whose
// Keep flag was never reset (y-crdt sets RedoStack=nil without calling KeepItem(false)).
func (t *OperationTracker) undoableTransactionIDs() []string {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()

	if t.undoManager == nil {
		return nil
	}

	allStacks := append(append([]*ycrdt.StackItem{}, t.undoManager.UndoStack...), t.undoManager.RedoStack...)
	if len(allStacks) == 0 {
		return nil
	}

	seen := map[string]bool{}
	var ids []string

	t.doc.doc.Transact(func(trans *ycrdt.Transaction) {
		for _, stackItem := range allStacks {
			ycrdt.IterateDeletedStructs(trans, stackItem.Deletions, func(s ycrdt.IAbstractStruct) {
				item, ok := s.(*ycrdt.Item)
				if !ok {
					return
				}
				ct, ok := item.Content.(*ycrdt.ContentType)
				if !ok {
					return
				}
				ymap, ok := ct.Type.(*ycrdt.YMap)
				if !ok {
					return
				}
				// Read the map entry directly: ymap.Get() returns nil for deleted fields,
				// but GetMap() exposes the raw item so we can read its content.
				mapItem, ok := ymap.GetMap()[keyTransactionID]
				if !ok {
					return
				}
				if content := mapItem.Content.GetContent(); len(content) > 0 {
					if txnID, _ := content[len(content)-1].(string); txnID != "" && !seen[txnID] {
						seen[txnID] = true
						ids = append(ids, txnID)
					}
				}
			})
		}
	}, docInternalOrigin)

	return ids
}

// undoableAssetIDs returns asset shas referenced by items that are restorable
// via the active undo/redo stacks. These blobs must not be GC'd.
//
// Mirrors undoableTransactionIDs, but the "attachments" field holds a JSON
// array of AssetRef rather than a scalar string, so each deleted item's
// attachments value is round-tripped through fromYcrdt → JSON → []AssetRef to
// recover the ids. Its displayData is read the same way for the diff sides an
// edit stores as assets.
func (t *OperationTracker) undoableAssetIDs() []string {
	t.doc.ycrdtMu.Lock()
	defer t.doc.ycrdtMu.Unlock()

	if t.undoManager == nil {
		return nil
	}

	allStacks := append(append([]*ycrdt.StackItem{}, t.undoManager.UndoStack...), t.undoManager.RedoStack...)
	if len(allStacks) == 0 {
		return nil
	}

	seen := map[string]bool{}
	var ids []string

	t.doc.doc.Transact(func(trans *ycrdt.Transaction) {
		for _, stackItem := range allStacks {
			ycrdt.IterateDeletedStructs(trans, stackItem.Deletions, func(s ycrdt.IAbstractStruct) {
				item, ok := s.(*ycrdt.Item)
				if !ok {
					return
				}
				ct, ok := item.Content.(*ycrdt.ContentType)
				if !ok {
					return
				}
				ymap, ok := ct.Type.(*ycrdt.YMap)
				if !ok {
					return
				}
				note := func(id string) {
					if id != "" && !seen[id] {
						seen[id] = true
						ids = append(ids, id)
					}
				}
				// The value a deleted item's field held, as JSON.
				fieldJSON := func(key string) []byte {
					mapItem, ok := ymap.GetMap()[key]
					if !ok {
						return nil
					}
					content := mapItem.Content.GetContent()
					if len(content) == 0 {
						return nil
					}
					raw, err := json.Marshal(retainedValue(content[len(content)-1]))
					if err != nil {
						return nil
					}
					return raw
				}
				if raw := fieldJSON(keyAttachments); raw != nil {
					var atts []AssetRef
					if json.Unmarshal(raw, &atts) == nil {
						for _, att := range atts {
							note(att.ID)
						}
					}
				}
				// An edit's diff names the two sides it stores as assets.
				if raw := fieldJSON(keyDisplayData); raw != nil {
					for _, id := range diffSnapshotAssetIDs(raw) {
						note(id)
					}
				}
			})
		}
	}, docInternalOrigin)

	return ids
}

// retainedValue converts a value a deleted item still holds to standard Go
// types, as fromYcrdt does, reading nested Y types from the content they retain
// rather than through Get, which hides deleted entries. A client writes an
// item's nested objects as Y types (displayData a Y.Map, attachments a Y.Array
// of Y.Maps), and a Y type is no value json.Marshal can take: its exported
// fields lead into the whole document's store. An array keeps its deleted
// elements, so the walk errs towards reading more, never less. Caller holds
// ycrdtMu.
func retainedValue(value any) any {
	switch v := value.(type) {
	case *ycrdt.YMap:
		m := make(map[string]any, len(v.GetMap()))
		for key, item := range v.GetMap() {
			if content := item.Content.GetContent(); len(content) > 0 {
				m[key] = retainedValue(content[len(content)-1])
			}
		}
		return m
	case *ycrdt.YArray:
		arr := []any{}
		for item := v.StartItem(); item != nil; item = item.Right {
			for _, c := range item.Content.GetContent() {
				arr = append(arr, retainedValue(c))
			}
		}
		return arr
	case ycrdt.IAbstractType:
		return nil // text and XML types hold no ids
	default:
		return fromYcrdt(v)
	}
}

// allAuxiliary returns true if every message in the slice is an auxiliary type.
// An empty slice is NOT considered all-auxiliary (returns false).
func allAuxiliary(messages []ConversationItem) bool {
	if len(messages) == 0 {
		return false
	}
	for _, m := range messages {
		if !auxiliaryTypes[m.Type] {
			return false
		}
	}
	return true
}
