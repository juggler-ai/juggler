//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"fmt"
	"os"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/internal/atomicio"
	"juggler/internal/logpaths"
)

// loadStateFromDisk loads the Yjs state from the per-conversation folder.
// When mustExist is true (loading an existing conversation), a missing file
// is an error; when false (new conversation) it's expected.
func (w *ConversationWorker) loadStateFromDisk(mustExist bool) error {
	if w.projectPath == "" {
		return nil // New conversation, no state to load
	}

	statePath, err := w.docPathFor(w.conversationID)
	if err != nil {
		if mustExist {
			return err
		}
		return nil // unknown conv = brand-new
	}

	// Robust: on Windows a cold start finds the file briefly held by an
	// antivirus scan or the indexer, and a plain read reports that as a failed
	// load the user then has to retry by hand.
	data, err := atomicio.RobustReadFile(statePath)
	if err != nil {
		if os.IsNotExist(err) {
			if mustExist {
				return fmt.Errorf("conversation state file not found: %s", statePath)
			}
			return nil
		}
		return fmt.Errorf("failed to read state file: %w", err)
	}

	if len(data) > 0 {
		if err := w.doc.LoadSavedState(data); err != nil {
			return fmt.Errorf("failed to apply state: %w", err)
		}
	}
	return nil
}

// docPathFor resolves a conversation id to its <dir>/doc.yjs path. Returns
// an error if no path provider is set or the conversation is unknown.
func (w *ConversationWorker) docPathFor(convID string) (string, error) {
	resolve := w.deps().pathProvider
	if resolve == nil {
		return "", fmt.Errorf("no path provider set")
	}
	dir, ok := resolve(convID)
	if !ok {
		return "", fmt.Errorf("conversation folder not found: %s", convID)
	}
	return core.ConvDocPath(dir), nil
}

// repairDuplicateItemIds scans items for duplicate itemIds and assigns new unique IDs.
// Returns the number of duplicates repaired. This handles corruption from undo/redo bugs.
func (w *ConversationWorker) repairDuplicateItemIds() int {
	items := w.doc.GetItems()
	seen := make(map[string]int) // itemId -> first index
	var toRepair []int

	// Find duplicates (keeping first occurrence)
	for i, item := range items {
		if item.ItemID == "" {
			continue
		}
		if _, exists := seen[item.ItemID]; exists {
			toRepair = append(toRepair, i)
		} else {
			seen[item.ItemID] = i
		}
	}

	if len(toRepair) == 0 {
		return 0
	}

	// Log details for debugging
	w.log.Info("REPAIR: Found %d duplicate itemIds, repairing...", len(toRepair))
	for _, idx := range toRepair {
		oldID := items[idx].ItemID
		w.log.Info("REPAIR: Item[%d] has duplicate itemId: %s", idx, oldID)
	}

	// Repair duplicates with new unique IDs
	for _, idx := range toRepair {
		newID := generateItemID()
		if err := w.doc.UpdateItemID(idx, newID); err != nil {
			w.log.Error("REPAIR: Failed to update itemId at index %d: %v", idx, err)
		} else {
			w.log.Info("REPAIR: Assigned new itemId %s to item[%d]", newID, idx)
		}
	}

	return len(toRepair)
}

// A save has four steps. The run loop does those that read the document; the
// background does those that touch the disk, so nothing in the conversation
// waits on it:
//
//  1. startSave, on the loop, encodes the document.
//  2. The background writes it, then lists the files the stores hold.
//  3. sweepAfterSave, on the loop, collects what the document refers to.
//  4. The background deletes the listed files nothing refers to.
//
// The listing comes before the references, so a file made and referred to after
// the references were collected is not in it, and is never swept.

// requestSave saves the document and tells done (which may be nil) how it went,
// once everything the save does is finished. A request made while a save is
// under way gets one of its own, after it. Run goroutine only.
func (r *run) requestSave(done func(error)) {
	if r.saver.begin(done) {
		r.startSave()
	}
}

// saveStateToDisk is requestSave for a caller that cannot go on until the save
// is finished. It holds up the run loop for as long as the disk takes.
func (r *run) saveStateToDisk() (err error) {
	r.requestSave(func(e error) { err = e })
	r.finishSaves()
	return err
}

// finishSaves waits for the save under way, and any asked for since, to finish.
// Run goroutine only.
func (r *run) finishSaves() {
	for r.saver.isSaving() {
		(<-r.saver.steps())()
	}
}

// startSave encodes the document and hands it to the saveBinary callback, which
// handles the atomic write inside the session store.
//
// The write is the whole of what persistence owes the user. Everything else a
// save does is housekeeping, which a stopping worker skips.
func (r *run) startSave() {
	save := r.deps().saveBinary
	// Nothing to save to without store wiring. A conversation marked for
	// deletion is not saved: its folder is about to be moved or removed.
	if r.projectPath == "" || save == nil || r.deleting.Load() {
		r.endSave(nil)
		return
	}

	// The single point where the document becomes the file on disk, so the
	// single place persistence has to care about the streaming write throttle:
	// content it is still holding back would be missing from the saved state.
	// It flushes the streaming state of the run it is called on, which for the
	// run loop's own ambient turn holds nothing: a live turn streams on a
	// goroutine of its own and flushes its own state as its waits end. That is
	// why the shutdown save waits the turns out first (onShutdown).
	r.flushPendingStreamWrites()

	r.saver.markTaken()
	state := r.doc.ToState()
	if len(state) == 0 {
		r.endSave(nil)
		return
	}
	r.recordDocSize(len(state))

	r.saver.inBackground(func() func() {
		started := time.Now()
		err := save(r.conversationID, state)
		if took := time.Since(started); took >= slowLoopIteration {
			r.log.Info("[save] writing %d bytes took %dms", len(state), took.Milliseconds())
		}
		if err != nil {
			return func() {
				r.saver.noteUnsaved()
				r.endSave(fmt.Errorf("save conversation binary: %w", err))
			}
		}
		if r.skipsHousekeeping() {
			return func() { r.endSave(nil) }
		}
		stored := r.listStored()
		return func() { r.sweepAfterSave(stored) }
	})
}

// docSizeFloorMB is the size below which a conversation gets no docSizeMB
// record, so the many small ones never carry it.
const docSizeFloorMB = 5

// recordDocSize writes the encoded document's size, in whole megabytes, to the
// docSizeMB metadata the viewer's large-conversation nudge reads. The write is
// itself a change, broadcast to every client and asking for another save, so it
// is coarse and made only when the figure moves: the save it asks for encodes a
// document a few bytes larger, sees the same figure, and writes nothing. Once a
// conversation has a record it is kept current below the floor too, so one that
// shrinks never reports its old size. Run goroutine only.
func (r *run) recordDocSize(bytes int) {
	mb := bytes >> 20
	if mb < docSizeFloorMB && r.doc.GetMetadata(keyDocSizeMB) == nil {
		return
	}
	r.doc.SetMetadataIfChanged(keyDocSizeMB, mb)
}

// sweepAfterSave deletes the stored files that neither the document nor its
// undo history refers to (sweepStored), and strips the input of every
// transaction record old enough (requestTxnTrim). Following the save ensures it
// runs whenever the doc actually changes.
func (r *run) sweepAfterSave(stored storedFiles) {
	if r.skipsHousekeeping() {
		r.endSave(nil)
		return
	}
	refs := r.liveRefs()
	r.saver.inBackground(func() func() {
		if err := r.sweepStored(stored, refs); err != nil {
			r.log.Error("Failed to sweep stored files: %v", err)
		}
		r.requestTxnTrim(refs)
		return func() { r.endSave(nil) }
	})
}

// skipsHousekeeping reports whether a save is to do no more than write. Every
// worker's shutdown save runs inside one bounded teardown window, where a walk
// of the conversation's folders is pure latency; the sweeps resume on the first
// save after the next launch. A conversation being removed needs none.
func (r *run) skipsHousekeeping() bool { return r.stopping() || r.deleting.Load() }

// endSave finishes the save under way and starts the one waiting behind it.
func (r *run) endSave(err error) {
	if r.saver.end(err) {
		r.startSave()
	}
}

func (r *run) onShutdown() {
	defer r.callbacks.stop()
	// Retires the batcher goroutine, flushing once more on the way out. Ordered
	// after the callbacks defer so it runs BEFORE it (defers unwind LIFO): the
	// final flush broadcasts, and a stopped callback registry would drop it.
	defer r.batcher.stop()
	// Deferred LIFO: r.log.Close() (registered last) runs first to release the
	// file, THEN maybePurgeLogs() removes it — an open file can't be deleted on
	// Windows, so the ordering matters.
	defer r.maybePurgeLogs()
	// Close this conversation's per-conversation log sink (nil-safe).
	defer r.log.Close()

	// The turns first. A turn streaming when the stop came holds text the write
	// throttle has not yet put in the document, and puts it there as its wait
	// ends; the save below is the last a mid-turn conversation gets, so it waits
	// for them. The log stays open until they are done (the deferred Close runs
	// after this body), since they log as they unwind.
	r.beginStop()
	r.awaitTurns(shutdownTurnGrace)

	// Stop every task-output delivery pump and kill its background task so a
	// delivering command doesn't outlive the conversation worker.
	r.pumps.stopAll()

	// Stop the background strip of old transaction inputs before anything can
	// move or remove the conversation's folder; it returns after the one blob
	// it is on.
	r.txnStore.StopTrim()

	// Flush any pending Yjs sync updates
	r.batcher.Flush()

	// Cancel any pending save, including a firing already posted.
	r.saver.cancel()
	// Forced saves the loop had not reached are still owed an answer.
	for queued := true; queued; {
		select {
		case ack := <-r.saver.flushRequests():
			r.flush(func(err error) { ack <- err })
		default:
			queued = false
		}
	}
	// The save under way first, whatever happens next: nothing of this worker's
	// may touch the conversation's folder once it has stopped.
	r.finishSaves()
	// Skip the final save when the conversation is being removed, or when there
	// are no changes since the last one.
	if r.deleting.Load() || !r.saver.isUnsaved() {
		return
	}
	r.log.Info("💾 Saving conversation %s...", r.conversationID)
	if err := r.saveStateToDisk(); err != nil {
		r.log.Error("Failed to save state on shutdown: %v", err)
	}
}

// shutdownTurnGrace bounds how long a stopping worker waits for its turns before
// saving without them. A stopped turn unwinds in microseconds — every wait it can
// be parked in selects on done — so this is a backstop for a turn wedged
// somewhere that does not, and it sits well inside the server's teardown window,
// since a save that never happens loses more than one that misses a tail.
const shutdownTurnGrace = 5 * time.Second

// awaitTurns waits up to grace for every live turn to return, dropping each from
// the registry as it does. A dispatch the loop posted but never started has no
// goroutine to wait for, so it is dropped unwaited. Run goroutine only, after
// beginStop.
func (r *run) awaitTurns(grace time.Duration) {
	for drained := false; !drained; {
		select {
		case t := <-r.sched.dispatches():
			r.sched.unregister(t)
		default:
			drained = true
		}
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	for _, e := range r.sched.runs() {
		select {
		case <-e.t.finished:
			r.sched.unregister(e.t)
		case <-timer.C:
			r.log.Error("⏳ %d turn(s) still running %v into the stop of conv=%s; saving without them",
				len(r.sched.runs()), grace, r.conversationID)
			return
		}
	}
	r.sched.releaseActivity()
}

// maybePurgeLogs removes this conversation's per-conversation log file(s) when
// the worker is shutting down for a PERMANENT deletion (set via the Manager's
// RemoveAndPurgeLogs). Runs after w.log.Close() so the file is no longer open.
// No-op for a reversible bin or a plain eviction; those logs age out via the
// retention sweep instead.
func (w *ConversationWorker) maybePurgeLogs() {
	if !w.purgeLogs.Load() {
		return
	}
	logpaths.RemoveConversationLogs(w.projectPath, w.conversationID)
}

// broadcastFullState sends the full Yjs document state to the frontend.
func (w *ConversationWorker) broadcastFullState() {
	state := w.doc.ToState()
	if len(state) > 0 {
		w.sendYjsSync(state)
	}
}
