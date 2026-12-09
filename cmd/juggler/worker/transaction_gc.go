//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"bytes"
	"encoding/json"
	"errors"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// docRefs is everything the document refers to outside itself — transaction
// records, assets, program snapshots — the live sets the sweeps keep. Built by
// collectRefs in one read of the document, so the sweeps after a save cost one
// walk between them, and liveRefs adds what the undo stacks can restore.
type docRefs struct {
	// txns is every transactionId an item names.
	txns map[string]bool
	// latestTxns is the transactionId of each thread's newest round-trip — at
	// the root and in every nested thread — read off the last item a round-trip
	// produced, as the viewer's findLastRoundTripTxnId
	// (web/js/utils/transaction-anchor.js) does: the records the trim keeps
	// whole. The user message that opened a round-trip carries its id too but
	// sits on the input side, and is skipped.
	latestTxns map[string]bool
	// firstTxns is the transactionId of each thread's first round-trip, read
	// the same way: the trim keeps these whole too. Only a first round-trip,
	// with no conversation yet in its input, measures what a provider adds of
	// its own (the footer's "Added by Claude Code",
	// web/js/services/context-breakdown.js), and its input is small for the
	// same reason.
	firstTxns map[string]bool
	// assets is every asset id an item, a draft or a queued message names.
	assets map[string]bool
	// unsettled is the tool-use id of every tool-action not yet settled.
	unsettled map[string]bool
	// unreadable reports a thread whose items could not be read: the sets are
	// then incomplete, and nothing may be swept against them.
	unreadable bool
}

// collectRefs reads the document's references in one hold. A turn promotes a
// queued message from pendingItems to items on its own goroutine while the
// sweeps run on the run loop, so reads in separate holds could each land on the
// wrong side of the move and miss its attachments.
//
// It reads each field it needs straight off the CRDT, and never converts an
// item or serializes a thread's transcript: a conversation compacted many times
// nests its history one thread deeper per fold, and a walk that re-parsed each
// level's transcript would cost the depth times the size, under the lock the
// conversation's turns and requests wait on.
func (cd *ConversationDocument) collectRefs() docRefs {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	refs := docRefs{txns: map[string]bool{}, latestTxns: map[string]bool{}, firstTxns: map[string]bool{},
		assets: map[string]bool{}, unsettled: map[string]bool{}}
	refs.addDraft(refField(cd.metadata, keyDraft))
	refs.addQueue(refField(cd.root, keyPendingItems))
	if arr := cd.getItems(); arr != nil {
		refs.addItems(arr.ToArray())
	}
	return refs
}

// addItems adds the references of one items array, and of every array nested
// in it. Newest first, so the first round-trip output met is the array's
// latest, and the last met its first. An item is a Y.Map, or a plain object where a client wrote one.
//
// It descends into any item's nested items, not only a thread's: a set that
// keeps more than it must costs a few files, one that misses an entry deletes
// one. Caller holds ycrdtMu.
func (refs *docRefs) addItems(items []any) {
	foundLatest := false
	first := ""
	defer func() {
		if first != "" {
			refs.firstTxns[first] = true
		}
	}()
	for i := len(items) - 1; i >= 0; i-- {
		it := items[i]
		itemType := refString(refField(it, keyType))
		if txn := refString(refField(it, keyTransactionID)); txn != "" {
			refs.txns[txn] = true
			if isRoundTripOutput(itemType) {
				if !foundLatest {
					refs.latestTxns[txn] = true
					foundLatest = true
				}
				first = txn
			}
		}
		settled := isTerminalToolState(refString(refField(it, keyState)))
		if id := refString(refField(it, keyToolUseID)); id != "" && itemType == ItemTypeToolAction && !settled {
			refs.unsettled[id] = true
		}
		refs.addAttachments(refField(it, keyAttachments))
		// A hold lasts only while the item is at work. One that settled without
		// running again to let go (a denial cancels it from outside the tool)
		// holds nothing, and what a finished item shows is in its attachments,
		// written in the same transaction as its state.
		if !settled {
			held, _ := refElems(refField(it, keyHeldAssets))
			for _, id := range held {
				refs.addAsset(refString(id))
			}
		}
		// An edit's diff names the two sides it stores as assets.
		diff := refField(refField(it, keyDisplayData), keyDiffData)
		refs.addAsset(refString(refField(diff, keyOldRef)))
		refs.addAsset(refString(refField(diff, keyNewRef)))
		// A draft and a queued message live on their thread, not in its items.
		refs.addDraft(refField(it, keyDraft))
		refs.addQueue(refField(it, keyPendingItems))

		nested := refField(it, keyItems)
		if nested == nil {
			continue
		}
		children, ok := refElems(nested)
		if !ok {
			if itemType == ItemTypeThread {
				refs.unreadable = true
			}
			continue
		}
		refs.addItems(children)
	}
}

// addAttachments adds the id of each attachment in an attachments value.
func (refs *docRefs) addAttachments(v any) {
	atts, _ := refElems(v)
	for _, att := range atts {
		refs.addAsset(refString(refField(att, keyID)))
	}
}

// addDraft adds the attachments of an unsent draft ({text, attachments}).
func (refs *docRefs) addDraft(v any) {
	refs.addAttachments(refField(v, keyAttachments))
}

// addQueue adds the attachments of each queued message in a pendingItems value.
func (refs *docRefs) addQueue(v any) {
	queued, _ := refElems(v)
	for _, q := range queued {
		refs.addAttachments(refField(q, keyAttachments))
	}
}

func (refs *docRefs) addAsset(id string) {
	if id != "" {
		refs.assets[id] = true
	}
}

// refField reads key off a Y.Map or a plain object, or nil from anything else.
func refField(v any, key string) any {
	switch t := v.(type) {
	case *ycrdt.YMap:
		if t == nil {
			return nil
		}
		return t.Get(key)
	case map[string]any:
		return t[key]
	}
	return nil
}

// refElems returns the elements of a Y.Array or a plain array, and false for
// anything else.
func refElems(v any) ([]any, bool) {
	switch t := v.(type) {
	case *ycrdt.YArray:
		if t == nil {
			return nil, false
		}
		return t.ToArray(), true
	case []any:
		return t, true
	}
	return nil, false
}

// refString is v when it is a string, else "".
func refString(v any) string {
	s, _ := v.(string)
	return s
}

// liveRefs is collectRefs plus what the undo/redo stacks can restore: a record
// or an asset a just-deleted item named must outlive it while undo can bring
// the item back. The undo stacks are read after the document: an item a turn
// deletes moves from the one to the other, so reading them in that order sees
// it in at least one.
func (w *ConversationWorker) liveRefs() docRefs {
	refs := w.doc.collectRefs()
	for _, id := range w.tracker.undoableTransactionIDs() {
		if id != "" {
			refs.txns[id] = true
		}
	}
	for _, id := range w.tracker.undoableAssetIDs() {
		if id != "" {
			refs.assets[id] = true
		}
	}
	return refs
}

// storedFiles is what the conversation's stores held when they were listed, by
// id: the only files a sweep may delete (sweepStored).
type storedFiles struct {
	txns, assets, programs []string
	// err is what could not be listed. Nothing in it is swept.
	err error
}

// listStored lists the conversation's stores. Callable off the run loop.
func (w *ConversationWorker) listStored() storedFiles {
	var stored storedFiles
	var errs [3]error
	if w.txnStore != nil {
		stored.txns, errs[0] = w.txnStore.List(w.conversationID)
	}
	if w.assetStore != nil {
		stored.assets, errs[1] = w.assetStore.List(w.conversationID)
	}
	if w.programStore != nil {
		stored.programs, errs[2] = w.programStore.List(w.conversationID)
	}
	stored.err = errors.Join(errs[:]...)
	return stored
}

// sweepStored deletes the stored files refs does not name: transaction records,
// assets past their staging grace, and the snapshot of every program that can no
// longer resume from it, its tool-action having settled (completed, or cancelled
// — a denial) or gone from the document. One still unsettled — pending on the
// user, or running — keeps its snapshot, at root or in any thread.
//
// refs must have been collected after stored was listed. Collected first, they
// would miss a reference written in between, and the file it names would go.
//
// Run after every persisted save. Callable off the run loop.
func (w *ConversationWorker) sweepStored(stored storedFiles, refs docRefs) error {
	if refs.unreadable {
		return stored.err
	}
	errs := []error{stored.err}
	if w.programStore != nil {
		errs = append(errs, w.programStore.Sweep(w.conversationID, stored.programs, refs.unsettled))
	}
	if w.assetStore != nil {
		errs = append(errs, w.assetStore.Sweep(w.conversationID, stored.assets, refs.assets, AssetStagingGrace))
	}
	if w.txnStore != nil {
		errs = append(errs, w.txnStore.Sweep(w.conversationID, stored.txns, refs.txns))
	}
	return errors.Join(errs...)
}

// TxnMaxAgeFunc reports the user's transaction records setting: the age, in
// days, past which a conversation's records are deleted, or 0 to keep them.
// Nil ⇒ 0.
type TxnMaxAgeFunc func() int

// requestTxnTrim asks the transaction store to tidy this conversation's
// records (TransactionStore.RequestTrim): delete those older than the
// transaction records setting allows, and strip the input of every other one
// old enough to have lost it. Each thread's newest round-trip is kept whole
// however old: the footer meter reads its token counts, and the tool-drift
// check the tools it was offered from its input. So is each thread's first,
// whose input is what measures a provider's own context (docRefs.firstTxns).
//
// Run once a first load has finished, and after every persisted save alongside
// sweepStored. The tidying runs in the background; this only reads the
// setting. A thread whose items could not be read may hold a round-trip the keep
// set misses, so then nothing is tidied.
func (w *ConversationWorker) requestTxnTrim(refs docRefs) {
	if w.txnStore == nil || refs.unreadable {
		return
	}
	var maxAge time.Duration
	if fn := w.deps().txnMaxAge; fn != nil {
		if days := fn(); days > 0 {
			maxAge = time.Duration(days) * 24 * time.Hour
		}
	}
	keep := make(map[string]bool, len(refs.latestTxns)+len(refs.firstTxns))
	for id := range refs.latestTxns {
		keep[id] = true
	}
	for id := range refs.firstTxns {
		keep[id] = true
	}
	w.txnStore.RequestTrim(w.conversationID, keep, maxAge)
}

// isRoundTripOutput reports whether an item of this type is something a
// round-trip produced, and so names that round-trip: the anchors the footer's
// pill (transaction-anchor.js, ROUND_TRIP_OUTPUT_TYPES) and the meter
// (meterContext) read. A round-trip whose only call was a meta tool leaves
// nothing but its meta-tool result.
func isRoundTripOutput(itemType string) bool {
	switch itemType {
	case ItemTypeAssistant, ItemTypeThinking, ItemTypeToolAction, ItemTypeMetaToolResult:
		return true
	}
	return false
}

// diffSnapshotAssetIDs returns the asset ids a tool-action's displayData names
// for the two sides of an edit's diff (diffData.oldRef / diffData.newRef). The
// files themselves are stored as text assets, out of the document. Display data
// that names neither costs a byte scan, not a parse.
func diffSnapshotAssetIDs(displayData []byte) []string {
	if !bytes.Contains(displayData, []byte(`"oldRef"`)) && !bytes.Contains(displayData, []byte(`"newRef"`)) {
		return nil
	}
	var parsed struct {
		DiffData struct {
			OldRef string `json:"oldRef"`
			NewRef string `json:"newRef"`
		} `json:"diffData"`
	}
	if json.Unmarshal(displayData, &parsed) != nil {
		return nil
	}
	var ids []string
	for _, id := range []string{parsed.DiffData.OldRef, parsed.DiffData.NewRef} {
		if id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}
