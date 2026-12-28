//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"sort"

	ycrdt "github.com/skyterra/y-crdt"

	"juggler/internal/jlog"
)

// SyncThrottleMs is the minimum interval between Yjs sync broadcasts.
// During streaming, many small updates are batched into fewer broadcasts.
//
// Why 10ms: matches one 100Hz frame, the rate at which Y.Doc emits delta
// events during fast streaming. Lower would saturate the WS with sub-frame
// updates the UI can't observe anyway; higher would visibly chunk tokens
// in the rendered text.
const SyncThrottleMs = 10

// docInternalOrigin is used as the transaction origin for document mutations that
// should NOT be tracked by UndoManager. Only OperationTracker methods wrap their
// calls with the authorID origin to make them undoable.
const docInternalOrigin = "doc-internal"

// withYDoc runs fn holding cd.ycrdtMu, and releases the lock however fn ends —
// by returning, or by panicking. A hold a panic leaves behind freezes the
// conversation, which is why no hold in this package releases the lock by hand
// (TestEveryYcrdtHoldDefersItsRelease): it takes the lock and defers the
// release on the next line, or it comes through here. fn must not take the
// lock again; it is not reentrant.
func (cd *ConversationDocument) withYDoc(fn func()) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	fn()
}

// ConversationDocument wraps a Yjs document for conversation state management.
// Thread-safe: ycrdtMu serialises all y-crdt access to it, so test goroutines
// can call methods concurrently with the worker's run() goroutine.
//
// Unified storage architecture:
// - items: Y.Array of all conversation items (ordered conversation flow)
// - metadata: Y.Map for model config, strategy, etc.
// - Context items are stored in the items array with their actual type and inline data
type ConversationDocument struct {
	conversationID string
	authorID       string

	// ycrdtMu serialises every y-crdt call on this document, and every read and
	// write of the fields below it marks as guarded. A y-crdt Doc is not safe
	// for concurrent use; separate Docs share nothing unsynchronised (y-crdt's
	// search-marker clock is atomic), so each document has
	// its own lock and a long hold — a fold copying a long history — stalls only
	// its own conversation.
	//
	// Never take one document's lock while holding another's. Nothing orders
	// them, so two paths that did it in opposite orders would deadlock both
	// conversations; work that spans documents passes encoded state from one
	// hold to the next (snapshotParked, WithoutHeldSends).
	//
	// All ConversationDocument methods take it internally. Callers in this
	// package that touch y-crdt outside one (OperationTracker, the worker) take
	// the document's lock directly.
	//
	// It is a watchedMutex rather than a bare sync.Mutex so a hold that never
	// ends is reported with a goroutine dump instead of silently freezing the
	// conversation — see ycrdt_watchdog.go.
	ycrdtMu watchedMutex

	doc      *ycrdt.Doc
	root     *ycrdt.YMap
	items    *ycrdt.YArray // cached ref to root.Get(keyItems)
	metadata *ycrdt.YMap
	authors  *ycrdt.YMap

	// Sync callbacks. onSyncBroadcast sends one run to the clients it is for.
	onSyncBroadcast   func(run syncRun)
	onSyncHeld        func()
	onUndoStateChange func(canUndo, canRedo bool)

	// Item change observer (called after any items mutation)
	onItemsChange func()

	// Outbound Yjs updates. The doc "update" observer appends each delta to
	// pendingUpdates and coalesces a wake-up on updateSignal; the worker run
	// loop (and streaming wait loops) drain via DrainUpdates. A slice, not a
	// fixed-capacity channel, so a delta is never dropped — a lost delta would
	// diverge every peer permanently. pendingUpdates is guarded by ycrdtMu: the
	// observer already holds it (it fires inside Transact), and DrainUpdates
	// takes it to swap. Blocking the observer on a channel instead is not an
	// option — it runs under ycrdtMu, so waiting on a consumer that also needs
	// ycrdtMu would deadlock.
	pendingUpdates []pendingUpdate
	updateSignal   chan struct{}

	// applyingFrom names the client whose yjs-sync is being applied, for the
	// length of that apply, and is "" otherwise. The update observer reads it to
	// tag the delta that apply produces with its writer. Guarded by ycrdtMu.
	applyingFrom string

	// loadingSaved is true for the length of LoadSavedState's apply, so the update
	// observer leaves that update out of the outbound stream. Guarded by ycrdtMu.
	loadingSaved bool

	// revision counts the transactions that changed the document, local and
	// applied alike, so two reads at the same revision read the same document.
	// A state vector cannot say that: a deletion does not advance it. Guarded
	// by ycrdtMu, which every transaction runs under.
	revision uint64
}

// pendingUpdate is one outbound Yjs delta and the client it must not be sent
// to: the client whose own yjs-sync produced it, which already holds every op
// in it. except is "" for a delta the worker wrote, which every client needs.
// liveOutput marks one that is nothing but a running command's output
// (live_output.go).
type pendingUpdate struct {
	bytes      []byte
	except     string
	liveOutput bool
}

// syncRun is one outbound broadcast: consecutive pending deltas with the same
// audience, merged into a single update: every client but except ("" =
// everyone). liveOutput is set when every one of them is live output.
type syncRun struct {
	update     []byte
	except     string
	liveOutput bool
}

// txOrigin returns the transaction origin to use for document mutations.
// Returns docInternalOrigin so that direct doc.* calls are not tracked by
// UndoManager. OperationTracker wraps its calls in an outer authorID transaction;
// nested Transact calls inherit the outer origin via doc.Trans.
func (cd *ConversationDocument) txOrigin() interface{} {
	return docInternalOrigin
}

// transactTracked runs fn as one transaction attributed to the local author, so
// the UndoManager captures it and the edit can be undone. It is the one name
// for "an undoable document write", and the counterpart to txOrigin(): queue
// plumbing and derived display state must NOT come through here, or undo starts
// peeling off bookkeeping instead of the user's last edit.
//
// Equivalent to ycrdt.Transact(cd.doc, fn, cd.authorID, true) — the method form
// is that call with local=true — so the two spellings in this package differ
// only in whether the tracker layer wanted the free function.
//
// Does NOT take ycrdtMu: callers already hold it, since resolving the target
// and writing it must happen under one hold.
func (cd *ConversationDocument) transactTracked(fn func(*ycrdt.Transaction)) {
	cd.doc.Transact(fn, cd.authorID)
}

// transactInternal runs fn as one transaction attributed to the document rather
// than the local author, so the UndoManager does not capture it. It is the
// counterpart to transactTracked for derived state — a run's outcome, display
// bookkeeping — which syncs to the viewer like any other field but must never
// be the thing an undo peels off instead of the user's last real edit.
//
// Does NOT take ycrdtMu, for the same reason transactTracked doesn't: callers
// already hold it across resolving the target and writing it.
func (cd *ConversationDocument) transactInternal(fn func(*ycrdt.Transaction)) {
	cd.doc.Transact(fn, cd.txOrigin())
}

// NewConversationDocument creates a new conversation document.
func NewConversationDocument(conversationID, authorID string) *ConversationDocument {
	doc := ycrdt.NewDoc("", true, ycrdt.DefaultGCFilter, nil, false)

	root := doc.GetMap("root").(*ycrdt.YMap)

	cd := &ConversationDocument{
		conversationID: conversationID,
		authorID:       authorID,
		doc:            doc,
		root:           root,
		metadata:       doc.GetMap("metadata").(*ycrdt.YMap),
		authors:        doc.GetMap("authors").(*ycrdt.YMap),
		updateSignal:   make(chan struct{}, 1), // coalesced wake-up; updates buffer in pendingUpdates
	}
	// beforeObserverCalls, not update or afterTransaction: it fires whether or
	// not anything listens for updates, encodes nothing, and comes once the
	// transaction's changes are final but before any observer runs, so an
	// observer that panics cannot leave a change uncounted.
	doc.On("beforeObserverCalls", &ycrdt.ObserverHandler{
		Callback: func(v ...any) {
			if len(v) > 0 {
				trans, ok := v[0].(*ycrdt.Transaction)
				if ok && (len(trans.Changed) > 0 || (trans.DeleteSet != nil && len(trans.DeleteSet.Clients) > 0)) {
					cd.revision++
				}
			}
		},
	})

	return cd
}

// =============================================================================
// SYNC
// =============================================================================

// RegisterSyncCallbacks registers callbacks for sync and undo state changes.
// onSyncHeld is told of ops the document has been sent but cannot integrate yet
// (applySyncUpdateLocked). It runs under ycrdtMu, so it must not block or touch
// the document.
// Updates are batched by the worker goroutine — no separate batching goroutine needed.
func (cd *ConversationDocument) RegisterSyncCallbacks(
	onSyncBroadcast func(run syncRun),
	onSyncHeld func(),
	onUndoStateChange func(canUndo, canRedo bool),
) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.onSyncBroadcast = onSyncBroadcast
	cd.onSyncHeld = onSyncHeld
	cd.onUndoStateChange = onUndoStateChange

	cd.doc.On("update", &ycrdt.ObserverHandler{
		Callback: func(v ...any) {
			if len(v) > 0 {
				if update, ok := v[0].([]byte); ok && !cd.loadingSaved {
					// Fires inside Transact, so ycrdtMu is already held —
					// append directly (unbounded, never dropped) and nudge the
					// coalesced wake-up.
					cd.pendingUpdates = append(cd.pendingUpdates, pendingUpdate{
						bytes: update, except: cd.updateWriter(v), liveOutput: isLiveOutput(v),
					})
					select {
					case cd.updateSignal <- struct{}{}:
					default:
					}
				}
			}
		},
	})
}

// updateWriter names the client an "update" event's delta must not be sent
// back to, or "" when every client needs it. Only the transaction that applies
// a client's yjs-sync is that client's: y-crdt runs an applied update as a
// non-local transaction, and anything the worker writes in reaction — an
// UndoManager handler moving undoState — runs as a local transaction of its own
// with its own event, so it stays the worker's and reaches the writer too.
// Called from the observer, under ycrdtMu.
func (cd *ConversationDocument) updateWriter(event []any) string {
	if cd.applyingFrom == "" || len(event) < 4 {
		return ""
	}
	if trans, ok := event[3].(*ycrdt.Transaction); ok && !trans.Local {
		return cd.applyingFrom
	}
	return ""
}

// UpdateSignal returns the coalesced wake-up channel. The doc "update" observer
// nudges it whenever new deltas are pending; the worker run loop selects on it
// and then calls DrainUpdates. Selecting on a stale signal is harmless —
// DrainUpdates simply returns nil.
func (cd *ConversationDocument) UpdateSignal() <-chan struct{} {
	return cd.updateSignal
}

// DrainUpdates returns and clears every Yjs delta accumulated since the last
// drain, in order. Holds ycrdtMu — the same lock the observer holds when it
// appends — so producer and consumer never race and no delta is lost.
func (cd *ConversationDocument) DrainUpdates() [][]byte {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	if len(cd.pendingUpdates) == 0 {
		return nil
	}
	out := make([][]byte, len(cd.pendingUpdates))
	for i, p := range cd.pendingUpdates {
		out[i] = p.bytes
	}
	cd.pendingUpdates = nil
	return out
}

// takeBatchForBroadcast folds any updates the document has buffered into batch,
// then merges them and resolves the sync sink under ONE ycrdtMu hold. Both
// halves need that hold: MergeUpdates is a y-crdt call, and reading
// onSyncBroadcast separately lets a concurrent Destroy clear it mid-flush — a
// real race once the batcher drains on its own goroutine rather than the
// worker's.
//
// The batch is merged run by run: each maximal stretch of consecutive deltas
// with the same audience becomes one update, and the runs come back in the
// order their deltas were written. So every client receives what it lacks in
// the order it happened — a run withheld from a client is one made only of its
// own ops, which it already holds — and no client is ever handed an op before
// one it depends on. Merging every delta into one update instead would leave
// nothing to withhold from a writer without also withholding the worker's own
// writes interleaved with it.
//
// Returns (remaining, runs, sink). The sink is returned rather than invoked so
// the caller runs it outside the lock: it broadcasts to clients and must never
// execute under the document's y-crdt lock. A nil sink means there is nobody
// to broadcast to — no callback registered yet, or the document is destroyed —
// and the batch comes back untouched for a later flush.
func (cd *ConversationDocument) takeBatchForBroadcast(batch []pendingUpdate) (remaining []pendingUpdate, runs []syncRun, sink func(syncRun)) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()

	batch = append(batch, cd.pendingUpdates...)
	cd.pendingUpdates = nil
	if len(batch) == 0 || cd.onSyncBroadcast == nil {
		return batch, nil, nil
	}
	for start := 0; start < len(batch); {
		end := start + 1
		for end < len(batch) && batch[end].except == batch[start].except {
			end++
		}
		updates := make([][]byte, 0, end-start)
		liveOutput := true
		for _, p := range batch[start:end] {
			updates = append(updates, p.bytes)
			liveOutput = liveOutput && p.liveOutput
		}
		runs = append(runs, syncRun{
			update:     ycrdt.MergeUpdates(updates, ycrdt.NewUpdateDecoderV1, ycrdt.NewUpdateEncoderV1, false),
			except:     batch[start].except,
			liveOutput: liveOutput,
		})
		start = end
	}
	return nil, runs, cd.onSyncBroadcast
}

// RegisterItemsObserver registers an observer for items changes.
// Uses a doc-level "update" observer so it survives items pointer changes
// (e.g., when state is loaded and root.items is replaced by the loaded Y.Array).
func (cd *ConversationDocument) RegisterItemsObserver(observer func()) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.onItemsChange = observer

	cd.doc.On("update", &ycrdt.ObserverHandler{
		Callback: func(v ...any) {
			if cd.onItemsChange != nil {
				cd.onItemsChange()
			}
		},
	})
}

// getItems returns the items Y.Array from root (cached).
// Returns nil if items don't exist yet (before sync from client).
func (cd *ConversationDocument) getItems() *ycrdt.YArray {
	if cd.items != nil {
		return cd.items
	}
	if arr, ok := yMapArray(cd.root, keyItems); ok {
		cd.items = arr
		return arr
	}
	return nil
}

// ensureItems returns the items Y.Array, creating it on root if absent.
func (cd *ConversationDocument) ensureItems() *ycrdt.YArray {
	if items := cd.getItems(); items != nil {
		return items
	}
	items := ycrdt.NewYArray()
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		cd.root.Set(keyItems, items)
	}, cd.txOrigin())
	cd.items = items
	return items
}

// refreshItemsCache invalidates the cached items pointer so next access re-reads from root.
func (cd *ConversationDocument) refreshItemsCache() {
	cd.items = nil
}

// ApplySyncUpdate applies a sync update from remote.
// The ycrdt observer registered in RegisterItemsObserver will fire automatically
// if items changed, so we don't need to manually trigger it here.
func (cd *ConversationDocument) ApplySyncUpdate(update []byte) error {
	return cd.applySyncUpdateWithOrigin(update, nil, "")
}

// LoadSavedState is ApplySyncUpdate for the document's own saved state, read
// from disk as its worker starts. Its update is not queued for broadcast: it is
// the whole document, and who needs it — the client whose init loaded it, the
// engine — is sent it by the init itself, as full state or as the difference
// from what that client says it holds (handleInit). Queued, it would go to
// every client the worker knows, whatever each already holds.
func (cd *ConversationDocument) LoadSavedState(state []byte) error {
	if len(state) == 0 {
		return nil
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.loadingSaved = true
	defer func() { cd.loadingSaved = false }()
	cd.applySyncUpdateLocked(state, nil, "")
	return nil
}

// EngineDerivedOrigin is the transaction origin used when applying sync
// updates that the browser engine flagged as engine-derived (see
// YjsSyncMessage.EngineDerived). The string is non-nil and not in the
// UndoManager's trackedOrigins set, so y-crdt's UndoManager skips those
// transactions (per its `Origin == nil` special-case in undo_manager.go).
const EngineDerivedOrigin = "engine-derived"

// ApplyEngineDerivedSyncUpdate applies a sync update that the browser
// engine identified as a pure derivation of already-undoable state. The
// update is tagged with EngineDerivedOrigin so the UndoManager does not
// record it. from is the client that sent it (see applySyncUpdateLocked).
func (cd *ConversationDocument) ApplyEngineDerivedSyncUpdate(update []byte, from string) error {
	return cd.applySyncUpdateWithOrigin(update, EngineDerivedOrigin, from)
}

func (cd *ConversationDocument) applySyncUpdateWithOrigin(update []byte, origin any, from string) error {
	if len(update) == 0 {
		return nil
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.applySyncUpdateLocked(update, origin, from)
	return nil
}

// applySyncUpdateLocked is the apply for a caller already holding ycrdtMu.
// origin is the y-crdt transaction origin, which the UndoManager reads. from is
// the client whose yjs-sync this is, so the delta it produces is not echoed to
// it ("" for state the worker itself loaded, which goes to everyone).
//
// The sender is named only when the store holds no pending structs or
// deletes. Those are ops some earlier update could not integrate yet, and this
// apply may be the one that completes them: the delta it produces then carries
// another writer's ops too, which this sender does not hold. Such a delta goes
// to everyone; for the sender it is an echo of its own part and nothing worse.
//
// Ops this update leaves pending are in the document's saved state but make no
// "update" event, so onSyncHeld reports them.
func (cd *ConversationDocument) applySyncUpdateLocked(update []byte, origin any, from string) {
	if len(update) == 0 {
		return
	}
	structs, deletes := cd.heldOpsLocked()
	writer := ""
	if len(structs) == 0 && len(deletes) == 0 {
		writer = from
	}
	cd.applyingFrom = writer
	defer func() { cd.applyingFrom = "" }()
	ycrdt.ApplyUpdate(cd.doc, update, origin)
	cd.refreshItemsCache()
	if cd.onSyncHeld == nil {
		return
	}
	if s, d := cd.heldOpsLocked(); !bytes.Equal(s, structs) || !bytes.Equal(d, deletes) {
		cd.onSyncHeld()
	}
}

// heldOpsLocked returns the structs and the deletes the document holds until an
// update they depend on arrives, each encoded. Callers MUST hold ycrdtMu.
func (cd *ConversationDocument) heldOpsLocked() (structs, deletes []byte) {
	store := cd.doc.Store
	if store.PendingStructs != nil {
		structs = store.PendingStructs.Update
	}
	return structs, store.PendingDs
}

// =============================================================================
// MUTATIONS - Items
// =============================================================================

// InsertMessage inserts message(s) at a specific index as Y.Map items.
func (cd *ConversationDocument) InsertMessage(index int, messages ...ConversationItem) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.insertMessage(index, messages...)
}

func (cd *ConversationDocument) insertMessage(index int, messages ...ConversationItem) {
	origin := cd.txOrigin()
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		type pendingNested struct {
			yarr  *ycrdt.YArray
			items json.RawMessage
		}
		var pending []pendingNested

		ymaps := make(ycrdt.ArrayAny, len(messages))
		for i, msg := range messages {
			if msg.Type == ItemTypeThread && msg.Items != nil {
				stripped := msg
				stripped.Items = nil
				ymap := conversationItemToYMap(stripped)
				yarr := ycrdt.NewYArray()
				ymap.Set(keyItems, yarr)
				ymaps[i] = ymap
				pending = append(pending, pendingNested{yarr, msg.Items})
			} else {
				ymaps[i] = conversationItemToYMap(msg)
			}
		}
		cd.ensureItems().Insert(ycrdt.Number(index), ymaps)

		// yarr is now live after insertion, so nested items go in at explicit
		// indices; a Push before integration inserts at 0 (see
		// conversationItemToYMap).
		for _, p := range pending {
			insertNestedItems(p.yarr, p.items)
		}
	}, origin)
}

// insertNestedItems fills a thread's LIVE nested array from its items JSON, one
// item at a time at explicit indices. Each item goes through nestedItemYMap, so
// one that does not fit ConversationItem is kept as written instead of costing
// the thread its whole transcript. Callers must be inside an active Transact
// and hold ycrdtMu.
func insertNestedItems(yarr *ycrdt.YArray, items json.RawMessage) {
	var raws []json.RawMessage
	if err := json.Unmarshal(items, &raws); err != nil {
		jlog.Error("[doc] a thread's items are not a JSON array (%v); inserted none", err)
		return
	}
	j := 0
	for _, raw := range raws {
		if m, ok := nestedItemYMap(raw); ok {
			yarr.Insert(ycrdt.Number(j), ycrdt.ArrayAny{m})
			j++
		}
	}
}

// insertItemWithNested inserts a single message into the LIVE Y.Array arr at
// index within the current transaction. For a thread carrying nested Items the
// parent map is inserted first with an EMPTY (now-live) items array, then each
// nested item is appended into that live array one-by-one. Populating the nested
// array only after it is live avoids the PrelimContent reversal
// YArray.Integrate applies to a batch-populated prelim array — the same reversal
// insertMessage sidesteps for its own nested items. Callers must be inside an
// active Transact and hold ycrdtMu.
func insertItemWithNested(arr *ycrdt.YArray, index int, msg ConversationItem) {
	if msg.Type != ItemTypeThread || msg.Items == nil {
		arr.Insert(ycrdt.Number(index), ycrdt.ArrayAny{conversationItemToYMap(msg)})
		return
	}
	stripped := msg
	stripped.Items = nil
	ymap := conversationItemToYMap(stripped)
	yarr := ycrdt.NewYArray()
	ymap.Set(keyItems, yarr)
	arr.Insert(ycrdt.Number(index), ycrdt.ArrayAny{ymap})
	insertNestedItems(yarr, msg.Items)
}

// DeleteMessages deletes messages at specific indices.
func (cd *ConversationDocument) DeleteMessages(indices []int) {
	if len(indices) == 0 {
		return
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.deleteMessages(indices)
}

// FoldPrefixIntoSummaryIfUnchanged atomically replaces count items starting at
// index start with one summary item, in a single Yjs transaction, so observers
// never see a half-folded array. Used by context-window recovery on the
// worker's target array (root or a sub-thread's nested array). It deliberately
// bypasses the OperationTracker: it splices under the internal (untracked)
// origin. The worker's recovery path folds through foldPrefixIntoSummaryTracked
// instead, which reuses the same recheck-and-splice helpers under the author
// origin so the fold is a single undoable group.
//
// The fold commits only if the array's canonical fingerprint still equals
// expectedFingerprint. Crucially, that recheck and the fold happen under a
// single ycrdtMu hold, so a concurrent doc mutation (a browser edit via
// ApplySyncUpdate, a queued-message promotion) cannot slip between the check
// and the write and leave start/count pointing at stale positions — the same
// resolve-and-write-under-one-lock discipline SetThreadField uses. Returns true
// only when the fold committed.
func (cd *ConversationDocument) FoldPrefixIntoSummaryIfUnchanged(arr *ycrdt.YArray, start, count int, summary ConversationItem, promptID, expectedFingerprint string) bool {
	if arr == nil || count <= 0 {
		return false
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	if _, ok := cd.foldFingerprintUnchangedLocked(arr, start, count, promptID, expectedFingerprint, nil); !ok {
		return false
	}
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		spliceSummaryIntoPrefix(arr, start, count, nil, summary, false)
	}, cd.txOrigin())
	return true
}

// foldFingerprintUnchangedLocked reports whether arr still matches
// expectedFingerprint (the canonical source the reducer consumed) and start/count
// still address a valid prefix, and returns arr's items as read for the check.
// Callers MUST hold ycrdtMu, so the recheck and the subsequent splice form one
// atomic critical section. Shared by the untracked
// (FoldPrefixIntoSummaryIfUnchanged) and tracked (foldPrefixIntoSummaryTracked)
// fold paths.
//
// read, when given, is arr's items as the caller read them and fingerprinted
// into expectedFingerprint. If the document has not changed since, they are
// what arr holds now, and are returned without reading and fingerprinting the
// whole array a second time.
func (cd *ConversationDocument) foldFingerprintUnchangedLocked(arr *ycrdt.YArray, start, count int, promptID, expectedFingerprint string, read *itemsRead) ([]ConversationItem, bool) {
	if read != nil && read.revision == cd.revision {
		return read.items, start >= 0 && start+count <= len(read.items)
	}
	current := cd.getItemsFromArrayLocked(arr)
	records, err := canonicalCompactionRecords(current, promptID)
	if err != nil || compactionSourceFingerprint(records) != expectedFingerprint {
		return nil, false
	}
	return current, start >= 0 && start+count <= len(current)
}

// refoldFromLive refreshes summary's FoldedRuns from current, the array as read
// in the hold that splices it, and checks that its nested items end in its
// prompt item.
//
// The fingerprint only holds the range's wire form steady, and a thread's wire
// form is its call and result, never its transcript. So a message sent into an
// idle sub-thread inside the range while the reducer ran leaves the fingerprint
// unmoved. The summary still stands — it was made from exactly the wire form
// that is there now — so the fold commits, carrying the live items: the nested
// copy is taken from the live maps by spliceSummaryIntoPrefix, and only the run
// pairing is recomputed here. keep is spliceSummaryIntoPrefix's: indices left
// in the array, not folded. Reports false when summary's nested items do not
// end in its prompt item.
func refoldFromLive(summary ConversationItem, current []ConversationItem, start, count int, keep []int) (ConversationItem, bool) {
	var built []ConversationItem
	if err := json.Unmarshal(summary.Items, &built); err != nil || len(built) == 0 {
		return summary, false
	}
	prompt := built[len(built)-1]
	if prompt.ItemID != summary.CompactionPromptItemID {
		return summary, false
	}
	kept := make(map[int]bool, len(keep))
	for _, i := range keep {
		kept[i] = true
	}
	folded := make([]ConversationItem, 0, count)
	for i := start; i < start+count; i++ {
		if !kept[i] {
			folded = append(folded, current[i])
		}
	}
	summary.FoldedRuns = foldedRunsIn(folded)
	return summary, true
}

// spliceSummaryIntoPrefix replaces count items at start with the single summary
// item. keep lists ascending array indices inside the range that stay in the
// array untouched (standing context items a recovery fold steps around); they
// close up, in order, at start, and the summary follows them — or, with
// summaryFirst, precedes them, so that kept messages read after the history the
// summary holds (a handoff's run starter, whose calls the fold must not appear
// to follow). Callers must be inside an active Transact and hold ycrdtMu.
//
// The summary's nested copy of the folded items is taken from the live maps
// being folded, read before they are deleted (snapshotYValue) — not from
// summary.Items, which went through ConversationItem and so holds only the
// fields it declares. A fold moves history and must not edit it: a key a
// plugin or the browser wrote, or a draft held as a Y.Map, nests as it stood.
// Of summary.Items only the trailing prompt item is used; a summary carrying
// no nested items gets none.
//
// The summary is stamped with the round-trips whose output the fold leaves
// standing (TailTxnIDs), read in this same hold, so a turn that landed after
// the caller planned the fold is counted too.
//
// A summarized fold in the range is never moved: it stays where it stands, as
// a kept index does, and the summary supersedes it (see "A later fold whose
// range covers a summarized fold" in compaction.go). One still live is marked
// superseded with the summary's id and stands in the nested copy as its stub;
// one already superseded is left untouched, its stub being in the fold that
// superseded it. The folds left standing close up ahead of the summary even
// with summaryFirst, so the summary stands after every fold it supersedes.
func spliceSummaryIntoPrefix(arr *ycrdt.YArray, start, count int, keep []int, summary ConversationItem, summaryFirst bool) {
	kept := make(map[int]bool, len(keep))
	for _, i := range keep {
		kept[i] = true
	}
	var superseding []*ycrdt.YMap
	var folded []yNode
	priorFolds, priorFoldsFirst := 0, 0
	for i := start; i < start+count; i++ {
		if kept[i] {
			continue
		}
		v := arr.Get(ycrdt.Number(i))
		if m, ok := v.(*ycrdt.YMap); ok && summarizedFoldLocked(m) {
			kept[i] = true
			priorFolds++
			if len(keep) == 0 || i < keep[0] {
				priorFoldsFirst++
			}
			if yMapString(m, keySuperseded) == "" {
				superseding = append(superseding, m)
				if summary.Items != nil {
					folded = append(folded, itemYNode(foldStubLocked(m)))
				}
			}
			continue
		}
		if summary.Items != nil {
			folded = append(folded, snapshotYValue(v))
		}
	}
	summary.TailTxnIDs = roundTripsLeftStanding(arr, start, count, kept)
	for _, m := range superseding {
		m.Set(keySuperseded, summary.ItemID)
	}
	// Delete each run of folded items with one call, from the end so the
	// indices before it stand.
	for end := start + count; end > start; {
		if kept[end-1] {
			end--
			continue
		}
		from := end - 1
		for from > start && !kept[from-1] {
			from--
		}
		arr.Delete(ycrdt.Number(from), ycrdt.Number(end-from))
		end = from
	}
	at := start + len(keep) + priorFolds
	if summaryFirst {
		at = start + priorFoldsFirst
	}
	insertFoldSummary(arr, at, summary, folded)
}

// roundTripsLeftStanding returns the distinct transactionIds of the round-trip
// output (isRoundTripOutput) a fold of count items at start leaves in arr: the
// items after the range, and those inside it that kept marks. nil when there
// are none. Callers must hold ycrdtMu.
func roundTripsLeftStanding(arr *ycrdt.YArray, start, count int, kept map[int]bool) []string {
	var ids []string
	for i, n := start, int(arr.GetLength()); i < n; i++ {
		if i < start+count && !kept[i] {
			continue
		}
		m, ok := arr.Get(ycrdt.Number(i)).(*ycrdt.YMap)
		if !ok || !isRoundTripOutput(yMapString(m, keyType)) {
			continue
		}
		if id := yMapString(m, keyTransactionID); id != "" && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids
}

// insertFoldSummary inserts summary into arr at index with folded as its nested
// items, followed by summary's prompt item (the last of summary.Items, when it
// is the one CompactionPromptItemID names). A summary with no nested items goes
// in as it is. Callers must be inside an active Transact and hold ycrdtMu.
func insertFoldSummary(arr *ycrdt.YArray, index int, summary ConversationItem, folded []yNode) {
	if summary.Items == nil {
		insertItemWithNested(arr, index, summary)
		return
	}
	var prompt *ConversationItem
	var built []ConversationItem
	if json.Unmarshal(summary.Items, &built) == nil && len(built) > 0 {
		if last := built[len(built)-1]; summary.CompactionPromptItemID != "" && last.ItemID == summary.CompactionPromptItemID {
			prompt = &last
		}
	}
	stripped := summary
	stripped.Items = nil
	ymap := conversationItemToYMap(stripped)
	arr.Insert(ycrdt.Number(index), ycrdt.ArrayAny{ymap})
	nested := ycrdt.NewYArray()
	ymap.Set(keyItems, nested)
	for _, n := range folded {
		appendYNode(nested, n)
	}
	if prompt != nil {
		nested.Insert(nested.GetLength(), ycrdt.ArrayAny{conversationItemToYMap(*prompt)})
	}
}

func (cd *ConversationDocument) deleteMessages(indices []int) {
	sortedIndices := make([]int, len(indices))
	copy(sortedIndices, indices)
	sort.Sort(sort.Reverse(sort.IntSlice(sortedIndices)))

	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		for _, index := range sortedIndices {
			if index >= 0 && index < int(cd.ensureItems().GetLength()) {
				cd.ensureItems().Delete(ycrdt.Number(index), 1)
			}
		}
	}, cd.txOrigin())
}

// UpdateMessage updates a message field at a specific index via direct Y.Map .Set().
func (cd *ConversationDocument) UpdateMessage(index int, field string, value any) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.updateMessage(index, field, value)
}

func (cd *ConversationDocument) updateMessage(index int, field string, value any) error {
	length := int(cd.ensureItems().GetLength())
	if index < 0 || index >= length {
		return fmt.Errorf("index %d out of bounds (length: %d)", index, length)
	}

	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		raw := cd.ensureItems().Get(ycrdt.Number(index))
		if m, ok := raw.(*ycrdt.YMap); ok {
			m.Set(field, convertToYcrdt(value))
		}
	}, cd.txOrigin())

	return nil
}

// UpdateMessageFields updates multiple fields on a message in a single transaction.
// This ensures the observer sees all changes atomically — no intermediate states.
func (cd *ConversationDocument) UpdateMessageFields(index int, fields map[string]any) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	length := int(cd.ensureItems().GetLength())
	if index < 0 || index >= length {
		return fmt.Errorf("index %d out of bounds (length: %d)", index, length)
	}

	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		raw := cd.ensureItems().Get(ycrdt.Number(index))
		if m, ok := raw.(*ycrdt.YMap); ok {
			for field, value := range fields {
				m.Set(field, convertToYcrdt(value))
			}
		}
	}, cd.txOrigin())

	return nil
}

// MoveMessage moves a message from one index to another.
func (cd *ConversationDocument) MoveMessage(fromIndex, toIndex int) error {
	if fromIndex == toIndex {
		return nil
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.moveMessage(fromIndex, toIndex)
}

func (cd *ConversationDocument) moveMessage(fromIndex, toIndex int) error {
	length := int(cd.ensureItems().GetLength())
	if fromIndex < 0 || fromIndex >= length {
		return fmt.Errorf("from index %d out of bounds", fromIndex)
	}
	if toIndex < 0 || toIndex >= length {
		return fmt.Errorf("to index %d out of bounds", toIndex)
	}

	// A Y.Map cannot be put back once deleted: deleting it deletes everything
	// it holds. The message moves as a copy, written whole at its new place.
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		msg := snapshotYValue(cd.ensureItems().Get(ycrdt.Number(fromIndex)))
		cd.ensureItems().Delete(ycrdt.Number(fromIndex), 1)
		insertYNode(cd.ensureItems(), ycrdt.Number(toIndex), msg)
	}, cd.txOrigin())

	return nil
}

// ReplaceMessage replaces an entire message at an index with a new Y.Map.
func (cd *ConversationDocument) ReplaceMessage(index int, message ConversationItem) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.replaceMessage(index, message)
}

func (cd *ConversationDocument) replaceMessage(index int, message ConversationItem) error {
	length := int(cd.ensureItems().GetLength())
	if index < 0 || index >= length {
		return fmt.Errorf("index %d out of bounds (length: %d)", index, length)
	}

	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		cd.ensureItems().Delete(ycrdt.Number(index), 1)
		cd.ensureItems().Insert(ycrdt.Number(index), ycrdt.ArrayAny{conversationItemToYMap(message)})
	}, cd.txOrigin())

	return nil
}

// UpdateItemID updates the itemId field of an item at the given index.
// Used for repairing duplicate itemIds on load.
func (cd *ConversationDocument) UpdateItemID(index int, newID string) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.updateMessage(index, keyItemID, newID)
}

// UpdateItemByID finds an item by itemId and updates a field via direct Y.Map .Set().
// Used for streaming updates where we need to update content frequently.
func (cd *ConversationDocument) UpdateItemByID(itemID, field string, value any) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	arr := cd.getItems()
	if arr == nil {
		return fmt.Errorf("item with id %s not found", itemID)
	}
	return cd.updateItemByIDInArray(arr, itemID, field, value)
}

// FindIndexByItemID finds an item by itemId and returns its current index.
// Returns -1 if not found. Searches backward since recent items are typically at the end.
func (cd *ConversationDocument) FindIndexByItemID(itemID string) int {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.findIndexByItemID(itemID)
}

func (cd *ConversationDocument) findIndexByItemID(itemID string) int {
	arr := cd.getItems()
	if arr == nil {
		return -1
	}
	length := int(arr.GetLength())

	for i := length - 1; i >= 0; i-- {
		raw := arr.Get(ycrdt.Number(i))
		if m, ok := raw.(*ycrdt.YMap); ok {
			if id := yMapString(m, keyItemID); id == itemID {
				return i
			}
		}
	}

	return -1
}

// ClearAllMessages removes all messages (unified storage includes context items).
func (cd *ConversationDocument) ClearAllMessages() {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.clearAllMessages()
}

func (cd *ConversationDocument) clearAllMessages() {
	arr := cd.getItems()
	if arr == nil {
		return
	}
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		arr.Delete(0, arr.GetLength())
	}, cd.txOrigin())
}

// InsertThread inserts a thread item with a nested items Y.Array at a specific index.
// Returns the nested *ycrdt.YArray for the thread's child conversation.
func (cd *ConversationDocument) InsertThread(index int, goal string) *ycrdt.YArray {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	var nestedItems *ycrdt.YArray
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		_, nestedItems = cd.insertThreadCore(cd.ensureItems(), index, goal)
	}, cd.txOrigin())
	return nestedItems
}

// insertThreadCore inserts a thread Y.Map with a nested items Y.Array into arr at index.
// Must be called within an active Yjs transaction. Returns the thread's Y.Map
// and its nested Y.Array, so a caller stamping the thread holds the map it
// inserted rather than finding it again by index.
func (cd *ConversationDocument) insertThreadCore(arr *ycrdt.YArray, index int, goal string) (*ycrdt.YMap, *ycrdt.YArray) {
	item := ConversationItem{
		Type:   ItemTypeThread,
		ItemID: generateItemID(),
		Goal:   goal,
	}
	ymap := conversationItemToYMap(item)
	yarr := ycrdt.NewYArray()
	ymap.Set(keyItems, yarr)
	arr.Insert(ycrdt.Number(index), ycrdt.ArrayAny{ymap})
	return ymap, yarr
}

// InsertThreadIntoArray inserts a thread item with a nested items Y.Array into a given Y.Array.
// Returns the nested *ycrdt.YArray for the thread's child conversation.
func (cd *ConversationDocument) InsertThreadIntoArray(arr *ycrdt.YArray, index int, goal string) *ycrdt.YArray {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	var nestedItems *ycrdt.YArray
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		_, nestedItems = cd.insertThreadCore(arr, index, goal)
	}, cd.txOrigin())
	return nestedItems
}

// GetItemsFromArray returns all items from a given Y.Array as a slice.
func (cd *ConversationDocument) GetItemsFromArray(arr *ycrdt.YArray) []ConversationItem {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.getItemsFromArrayLocked(arr)
}

// getItemsFromArrayLocked is GetItemsFromArray without the lock; callers MUST
// already hold ycrdtMu. Used by multi-step routines that need a stable view of
// a YArray across resolve→read→write.
func (cd *ConversationDocument) getItemsFromArrayLocked(arr *ycrdt.YArray) []ConversationItem {
	rawItems := arr.ToArray()
	items := make([]ConversationItem, len(rawItems))
	for i, raw := range rawItems {
		if m, ok := raw.(*ycrdt.YMap); ok {
			items[i] = yMapToConversationItem(m)
		} else {
			converted := fromYcrdt(raw)
			data, err := json.Marshal(converted)
			if err != nil {
				continue
			}
			var item ConversationItem
			if err := json.Unmarshal(data, &item); err == nil {
				items[i] = item
			}
		}
	}
	return items
}

// GetItemsLengthFromArray returns the number of items in a given Y.Array.
func (cd *ConversationDocument) GetItemsLengthFromArray(arr *ycrdt.YArray) int {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return int(arr.GetLength())
}

// InsertMessageIntoArray inserts message(s) at a specific index in a given Y.Array.
func (cd *ConversationDocument) InsertMessageIntoArray(arr *ycrdt.YArray, index int, messages ...ConversationItem) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		items := make(ycrdt.ArrayAny, len(messages))
		for i, msg := range messages {
			items[i] = conversationItemToYMap(msg)
		}
		arr.Insert(ycrdt.Number(index), items)
	}, cd.txOrigin())
}

// DeleteMessageFromArray deletes one item at index from a given Y.Array.
func (cd *ConversationDocument) DeleteMessageFromArray(arr *ycrdt.YArray, index int) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		arr.Delete(ycrdt.Number(index), 1)
	}, cd.txOrigin())
}

// UpdateItemByIDInArray finds an item by itemId in a given Y.Array and updates a field.
func (cd *ConversationDocument) UpdateItemByIDInArray(arr *ycrdt.YArray, itemID, field string, value any) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.updateItemByIDInArray(arr, itemID, field, value)
}

func (cd *ConversationDocument) updateItemByIDInArray(arr *ycrdt.YArray, itemID, field string, value any) error {
	length := int(arr.GetLength())
	for i := length - 1; i >= 0; i-- {
		raw := arr.Get(ycrdt.Number(i))
		if m, ok := raw.(*ycrdt.YMap); ok {
			if id := yMapString(m, keyItemID); id == itemID {
				cd.doc.Transact(func(_ *ycrdt.Transaction) {
					m.Set(field, convertToYcrdt(value))
				}, cd.txOrigin())
				return nil
			}
		}
	}
	return fmt.Errorf("item with id %s not found in array", itemID)
}

// UpdateItemByToolUseIDInArray finds an item by toolUseId in a Y.Array and updates a field.
func (cd *ConversationDocument) UpdateItemByToolUseIDInArray(arr *ycrdt.YArray, toolUseID, field string, value any) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.updateItemByToolUseIDInArray(arr, toolUseID, field, value)
}

func (cd *ConversationDocument) updateItemByToolUseIDInArray(arr *ycrdt.YArray, toolUseID, field string, value any) error {
	length := int(arr.GetLength())
	for i := length - 1; i >= 0; i-- {
		raw := arr.Get(ycrdt.Number(i))
		if m, ok := raw.(*ycrdt.YMap); ok {
			if id := yMapString(m, keyToolUseID); id == toolUseID {
				cd.doc.Transact(func(_ *ycrdt.Transaction) {
					m.Set(field, convertToYcrdt(value))
				}, cd.txOrigin())
				return nil
			}
		}
	}
	return fmt.Errorf("item with toolUseId %s not found in array", toolUseID)
}

// UpdateItemByToolUseID finds an item by toolUseId in root items and updates a field.
func (cd *ConversationDocument) UpdateItemByToolUseID(toolUseID, field string, value any) error {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	arr := cd.getItems()
	if arr == nil {
		return fmt.Errorf("item with toolUseId %s not found", toolUseID)
	}
	return cd.updateItemByToolUseIDInArray(arr, toolUseID, field, value)
}

// AppendMessage appends message(s) to the end of the items array as Y.Map items.
func (cd *ConversationDocument) AppendMessage(messages ...ConversationItem) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.appendMessage(messages...)
}

func (cd *ConversationDocument) appendMessage(messages ...ConversationItem) {
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		items := make(ycrdt.ArrayAny, len(messages))
		for i, msg := range messages {
			items[i] = conversationItemToYMap(msg)
		}
		cd.ensureItems().Push(items)
	}, cd.txOrigin())
}

// GetItems returns all items as a slice, reading from Y.Map items.
func (cd *ConversationDocument) GetItems() []ConversationItem {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.getConversationItems()
}

func (cd *ConversationDocument) getConversationItems() []ConversationItem {
	arr := cd.getItems()
	if arr == nil {
		return nil
	}
	return cd.getItemsFromArrayLocked(arr)
}

// GetContextItemIDsForThread returns the itemIds whose context must be rendered
// for a turn running in the given thread. Reads directly from Y.Maps without
// converting to structs, avoiding the expensive ToJson+JSON round-trip.
//
// Every thread — root or sub-thread — renders exactly its OWN items. Root owns
// its whole conversation; a sub-thread owns its cloned starting context (system
// prompt, agents files, memory — seeded at creation by SeedThreadFromParent,
// see collectSeedItemMaps) plus whatever context tools produced inside it. It
// does NOT inherit the rest of the parent/root conversation (files the parent
// read, plans, tool outputs) — that isolation is what keeps a sub-thread from
// redoing its parent's work.
//
// This function no longer merges any leading run from root: starting context is
// now materialised into each sub-thread's own items (SeedThreadFromParent at
// creation; SeedThreadIfUnseeded lazily on first turn for client-created and
// legacy threads). So "render my own items" is correct for both cases.
func (cd *ConversationDocument) GetContextItemIDsForThread(threadItemID string) []string {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	root := cd.getItems()
	if root == nil {
		return nil
	}
	seen := make(map[string]bool)
	var ids []string
	collectAll := func(arr *ycrdt.YArray) {
		if arr == nil {
			return
		}
		for _, raw := range arr.ToArray() {
			if m, ok := raw.(*ycrdt.YMap); ok {
				id := yMapString(m, keyItemID)
				if id != "" && !seen[id] {
					seen[id] = true
					ids = append(ids, id)
				}
			}
		}
	}

	if threadItemID == "" {
		collectAll(root)
	} else {
		collectAll(findThreadItemsArray(root, threadItemID))
	}
	return ids
}

// collectSeedItemMaps returns the Y.Maps in arr that constitute a thread's
// "starting context": every preventUserDeletion item (position-independent, the
// system prompt), plus the leading run of standing context items — not
// conversation history (isConversationalItemType) and not tool-minted (no
// toolUseId) — from the top of arr up to the first conversational item. That
// run is exactly what a fresh conversation is auto-seeded with (system prompt,
// agents files, memory). Order is preserved as encountered. Callers MUST hold
// ycrdtMu.
//
// This is the predicate a sub-thread's seeding clones from its parent; it is
// the extraction of the leading-run logic GetContextItemIDsForThread once
// inlined for the inheritance path.
func collectSeedItemMaps(arr *ycrdt.YArray) []*ycrdt.YMap {
	if arr == nil {
		return nil
	}
	var maps []*ycrdt.YMap
	inLeadingRun := true
	for _, raw := range arr.ToArray() {
		m, ok := raw.(*ycrdt.YMap)
		if !ok {
			continue
		}
		if prevent := yMapBool(m, keyPreventUserDeletion); prevent {
			// System prompt (and any other sticky item) — position-independent.
			maps = append(maps, m)
			continue
		}
		itemType := yMapString(m, keyType)
		if isConversationalItemType(itemType) {
			// First conversational item ends the starting-context run.
			inLeadingRun = false
			continue
		}
		if inLeadingRun && m.Get(keyToolUseID) == nil {
			maps = append(maps, m)
		}
	}
	return maps
}

// markThreadSeededInTx stamps keyContextSeeded on a thread container: the mark
// of a thread whose starting context has been cloned from its parent. It is the
// idempotency key for seeding, and it is a field on the thread rather than a
// property of its items because the seed set is only ever as complete as the
// parent: a conversation whose root owns no system-prompt item seeds its
// children without one, so item-shape evidence answers "has this thread been
// seeded" with a permanent no, and the lazy backstop re-clones the whole
// starting context on every turn.
//
// A nil container is tolerated so callers that seed a bare array (tests,
// callers with no handle on the thread Y.Map) need no special case. Callers
// MUST hold ycrdtMu and be inside a Transact, so the mark commits with the
// clone it describes — a seed that is undone takes its mark with it.
func markThreadSeededInTx(threadYMap *ycrdt.YMap) {
	if threadYMap != nil {
		threadYMap.Set(keyContextSeeded, true)
	}
}

// threadArrayHasSystemPromptItem reports whether arr already contains a
// system-prompt-typed context item. This is the evidence of seeding for threads
// written before the keyContextSeeded mark existed: they carry a cloned system
// prompt but no mark, so SeedThreadIfUnseeded stamps them instead of re-seeding.
// Callers MUST hold ycrdtMu.
func threadArrayHasSystemPromptItem(arr *ycrdt.YArray) bool {
	if arr == nil {
		return false
	}
	for _, raw := range arr.ToArray() {
		if m, ok := raw.(*ycrdt.YMap); ok {
			if t := yMapString(m, keyType); t == ItemTypeSystemPrompt {
				return true
			}
		}
	}
	return false
}

// threadArrayHasRunTurns reports whether arr holds the output of a turn that has
// already run: an assistant message, a tool call, a nested thread, or a fold. A
// thread showing any of those is mid-conversation, and its starting context —
// whatever it began with — is settled; seeding it now would splice standing
// context into the middle of it. A thread that has yet to run holds at most the
// message it was opened with, which is why the seeding backstop keys on this
// rather than on emptiness. Callers MUST hold ycrdtMu.
func threadArrayHasRunTurns(arr *ycrdt.YArray) bool {
	if arr == nil {
		return false
	}
	for _, raw := range arr.ToArray() {
		m, ok := raw.(*ycrdt.YMap)
		if !ok {
			continue
		}
		switch t := yMapString(m, keyType); t {
		case ItemTypeAssistant, ItemTypeThinking, ItemTypeProviderState, ItemTypeToolAction,
			ItemTypeMetaToolResult, ItemTypeThread, ItemTypeCompactionSummary:
			return true
		}
	}
	return false
}

// seedThreadFromParentLocked clones parentArr's starting-context items
// (collectSeedItemMaps) into the head (index 0..) of childArr, each with a fresh
// itemId, preserving order, and marks threadYMap seeded. No-op when the parent
// has no seed items — nothing was cloned, so there is nothing to mark and a
// later turn may still seed the thread once the parent has standing context.
// Callers MUST hold ycrdtMu.
func (cd *ConversationDocument) seedThreadFromParentLocked(parentArr, childArr *ycrdt.YArray, threadYMap *ycrdt.YMap) {
	if parentArr == nil || childArr == nil || len(collectSeedItemMaps(parentArr)) == 0 {
		return
	}
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		cd.seedThreadFromParentInTx(parentArr, childArr, threadYMap)
	}, cd.txOrigin())
}

// seedThreadFromParentInTx performs the seed-clone inserts within the caller's
// active transaction, taking the origin the caller established (untracked for
// seedThreadFromParentLocked, authorID for the tracked create-thread path). Each
// clone gets a fresh itemId; order is preserved. threadYMap is the container
// being seeded (nil when the caller holds only the array) and is marked seeded
// in the same transaction as the clone it describes, so the mark can never
// outlive or precede the items. Callers MUST hold ycrdtMu and be inside a
// Transact.
func (cd *ConversationDocument) seedThreadFromParentInTx(parentArr, childArr *ycrdt.YArray, threadYMap *ycrdt.YMap) {
	if parentArr == nil || childArr == nil {
		return
	}
	seeds := collectSeedItemMaps(parentArr)
	if len(seeds) == 0 {
		return
	}
	for i, src := range seeds {
		clone := cloneContextItemYMap(src, generateItemID())
		childArr.Insert(ycrdt.Number(i), ycrdt.ArrayAny{clone})
	}
	markThreadSeededInTx(threadYMap)
}

// SeedThreadFromParent clones parentArr's starting-context items into the head
// of childArr, each with a fresh itemId, and marks threadYMap seeded (see
// seedThreadFromParentLocked). Called at thread creation (threads.go) so a new
// sub-thread visibly owns the system prompt, agents files, and memory its parent
// had. No-op when there are no seed items. Callers must NOT hold ycrdtMu.
func (cd *ConversationDocument) SeedThreadFromParent(parentArr, childArr *ycrdt.YArray, threadYMap *ycrdt.YMap) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.seedThreadFromParentLocked(parentArr, childArr, threadYMap)
}

// SeedThreadIfUnseeded lazily seeds threadItemID from its parent when it has
// not been seeded yet — the backstop for sub-threads that never passed through
// insertThread's eager seeding: client-created ones (createSubThread — the
// /thread command, plugin API) and legacy docs from before seeds were copied at
// creation. Runs on every turn (llm_request.go), so its idempotency is what
// stands between a sub-thread and a fresh copy of its starting context per turn:
// it is keyed on keyContextSeeded, with a cloned system prompt accepted
// as the legacy evidence of seeding and stamped so the mark answers thereafter.
// No-op at root, or when the thread/parent array is missing. Callers must NOT
// hold ycrdtMu.
func (cd *ConversationDocument) SeedThreadIfUnseeded(threadItemID string) {
	if threadItemID == "" {
		return
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	root := cd.getItems()
	if root == nil {
		return
	}
	threadYMap := findThreadYMap(root, threadItemID)
	if threadYMap == nil {
		return
	}
	if yMapBool(threadYMap, keyContextSeeded) {
		return
	}
	// Threads populated by RELOCATING a parent's existing items into them opt
	// out of seeding via noContextSeed. Such a thread already owns a complete,
	// curated item set that deliberately decided what standing context to keep
	// and what to move down (the compaction fold leaves the leading run — system
	// prompt, agents files, memory — at the parent). Seeding would
	// re-inject exactly that context, duplicating it. This is the general
	// fold/move-into-thread invariant, not a compaction special case: /compact
	// and /handoff are today's callers, but any future op that moves items into a
	// sub-thread sets the same flag. Freshly-delegated sub-threads (LLM
	// create_thread, /thread, plugins) do NOT set it and are seeded normally.
	if noSeed := yMapBool(threadYMap, keyNoContextSeed); noSeed {
		return
	}
	childArr, _ := yMapArray(threadYMap, keyItems)
	if childArr == nil {
		return
	}
	if threadArrayHasSystemPromptItem(childArr) || threadArrayHasRunTurns(childArr) {
		// Seeded before the mark existed, or already running: either way the
		// thread's starting context is settled, and cloning it in now would
		// duplicate it or splice it into the middle of a live conversation.
		cd.doc.Transact(func(_ *ycrdt.Transaction) {
			markThreadSeededInTx(threadYMap)
		}, cd.txOrigin())
		return
	}
	parentArr := root
	if parentID := cd.findParentThreadID(threadItemID); parentID != "" {
		parentArr = findThreadItemsArray(root, parentID)
	}
	cd.seedThreadFromParentLocked(parentArr, childArr, threadYMap)
}

// GetItemsLength returns the number of items.
func (cd *ConversationDocument) GetItemsLength() int {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.getItemsLength()
}

func (cd *ConversationDocument) getItemsLength() int {
	items := cd.getItems()
	if items == nil {
		return 0
	}
	return int(items.GetLength())
}

// =============================================================================
// MUTATIONS - Metadata
// =============================================================================

// SetMetadata sets a metadata field.
func (cd *ConversationDocument) SetMetadata(key string, value any) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.setMetadata(key, value)
}

func (cd *ConversationDocument) setMetadata(key string, value any) {
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		cd.metadata.Set(key, toYcrdt(value))
	}, cd.txOrigin())
}

// SetMetadataIfChanged is SetMetadata for a value that is rewritten far more
// often than it changes. y-crdt integrates a fresh item on every Set, equal
// value or not, and every item is a Yjs update broadcast to each client — so
// an unchanged value is left alone and no transaction is opened.
func (cd *ConversationDocument) SetMetadataIfChanged(key string, value any) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	next := toYcrdt(value)
	if reflect.DeepEqual(cd.metadata.Get(key), next) {
		return
	}
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		cd.metadata.Set(key, next)
	}, cd.txOrigin())
}

// SetThreadField sets a key on a single thread's own Y.Map — thread-scoped
// state such as the per-thread <plan> next-steps, living alongside goal/result/
// resultSpec. Resolve and write happen under one ycrdtMu critical section so a
// concurrent ApplySyncUpdate can't tombstone the resolved YMap between resolve
// and write. No-op if the thread isn't found. Uses txOrigin (untracked): this
// is transient display state, not an undoable edit.
func (cd *ConversationDocument) SetThreadField(threadItemID, key string, value any) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	m := findThreadYMap(cd.getItems(), threadItemID)
	if m == nil {
		return
	}
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		m.Set(key, toYcrdt(value))
	}, cd.txOrigin())
}

// SetThreadFieldIfChanged is SetThreadField that opens no transaction when the
// thread's Y.Map already holds the value (see SetMetadataIfChanged).
func (cd *ConversationDocument) SetThreadFieldIfChanged(threadItemID, key string, value any) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	m := findThreadYMap(cd.getItems(), threadItemID)
	if m == nil {
		return
	}
	next := toYcrdt(value)
	if reflect.DeepEqual(m.Get(key), next) {
		return
	}
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		m.Set(key, next)
	}, cd.txOrigin())
}

// setThreadFlag sets (on) or deletes (off) a boolean key on one thread's own
// Y.Map. Like SetThreadField it resolves and writes under one ycrdtMu hold: a
// pointer resolved under an earlier hold can be tombstoned by an ApplySyncUpdate
// applied before the write lands, and the write then disappears into a detached
// map. No-op when the thread is missing or the flag already reads as wanted, so
// repeated calls don't churn undo history.
//
// transact is cd.transactTracked for a flag that is an edit (undoable) or
// cd.transactInternal for derived state an undo must not peel off.
func (cd *ConversationDocument) setThreadFlag(threadItemID, key string, on bool, transact func(func(*ycrdt.Transaction))) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	m := findThreadYMap(cd.getItems(), threadItemID)
	if m == nil {
		return
	}
	if current, _ := m.Get(key).(bool); current == on {
		return
	}
	transact(func(_ *ycrdt.Transaction) {
		if on {
			m.Set(key, true)
		} else {
			m.Delete(key)
		}
	})
}

// setFlagOnUnfinishedFold sets key on a thread only while it is a fold still
// owed its summary (boundedCompaction set, no result), and reports whether it
// was. The decision and the write share one ycrdtMu hold: decided in an earlier
// one, a viewer's refold or a committed summary landing in between leaves the
// flag on a thread the decision was never about. Like setThreadFlag, a flag that
// already reads true is not rewritten.
func (cd *ConversationDocument) setFlagOnUnfinishedFold(threadItemID, key string, transact func(func(*ycrdt.Transaction))) bool {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	m := findThreadYMap(cd.getItems(), threadItemID)
	if m == nil {
		return false
	}
	if fold := yMapBool(m, keyBoundedCompaction); !fold {
		return false
	}
	if result := yMapString(m, keyResult); result != "" {
		return false
	}
	if current, _ := m.Get(key).(bool); !current {
		transact(func(_ *ycrdt.Transaction) {
			m.Set(key, true)
		})
	}
	return true
}

// GetMetadata returns a metadata value.
func (cd *ConversationDocument) GetMetadata(key string) any {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return cd.getMetadataValue(key)
}

func (cd *ConversationDocument) getMetadataValue(key string) any {
	raw := cd.metadata.Get(key)
	if raw == nil {
		return nil
	}
	return fromYcrdt(raw)
}

// RegisterAuthor registers an author.
func (cd *ConversationDocument) RegisterAuthor(author Author) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.doc.Transact(func(_ *ycrdt.Transaction) {
		cd.authors.Set(author.ID, toYcrdt(author))
	}, cd.txOrigin())
}

// =============================================================================
// STATE & SERIALIZATION (binary)
// =============================================================================

// GetStateVector returns the state vector for syncing.
func (cd *ConversationDocument) GetStateVector() []byte {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	encoder := ycrdt.NewUpdateEncoderV1()
	return ycrdt.EncodeStateVector(cd.doc, nil, encoder)
}

// GetStateUpdate returns the state update since the given vector.
func (cd *ConversationDocument) GetStateUpdate(sinceVector []byte) []byte {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return ycrdt.EncodeStateAsUpdate(cd.doc, sinceVector)
}

// ApplyUpdate applies a binary update to the document.
func (cd *ConversationDocument) ApplyUpdate(update []byte) error {
	if len(update) == 0 {
		return nil
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	ycrdt.ApplyUpdate(cd.doc, update, nil)
	cd.refreshItemsCache()
	return nil
}

// LoadFromState loads document state from binary.
// After applying, refreshes the cached items pointer from root.
//
// y-crdt's ApplyUpdate reports nothing: a state it cannot decode is logged to
// stdout and dropped, leaving the document as it was. So the state's structs
// are decoded first, on their own, and a failure there is this error.
func (cd *ConversationDocument) LoadFromState(state []byte) error {
	if len(state) == 0 {
		return nil
	}
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	if _, err := ycrdt.ReadClientsStructRefs(ycrdt.NewUpdateDecoderV1(state), cd.doc); err != nil {
		return fmt.Errorf("not a document state: %w", err)
	}
	ycrdt.ApplyUpdate(cd.doc, state, nil)
	cd.refreshItemsCache()
	return nil
}

// ToState returns the full document state as binary.
func (cd *ConversationDocument) ToState() []byte {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	return ycrdt.EncodeStateAsUpdate(cd.doc, nil)
}

// =============================================================================
// CLEANUP
// =============================================================================

// Destroy cleans up resources.
func (cd *ConversationDocument) Destroy() {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.onSyncBroadcast = nil
	cd.onSyncHeld = nil
	cd.onUndoStateChange = nil
	cd.doc.Destroy()
}

// ConversationID returns the conversation ID.
func (cd *ConversationDocument) ConversationID() string {
	return cd.conversationID
}

// AuthorID returns the author ID.
func (cd *ConversationDocument) AuthorID() string {
	return cd.authorID
}

// =============================================================================
// Author
// =============================================================================

// Author represents a conversation author.
type Author struct {
	ID          string `json:"id"`          // e.g., "user:jules", "llm:txn_abc123"
	Type        string `json:"type"`        // "user", "llm", "system"
	DisplayName string `json:"displayName"` // Display name for UI
	Color       string `json:"color,omitempty"`
}
