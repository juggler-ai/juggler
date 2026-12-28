//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"strings"
	"testing"
)

// savedSizeMB is the document's docSizeMB metadata, or -1 when it has none.
func savedSizeMB(w *ConversationWorker) int64 {
	n, ok := yNumberInt64(w.doc.GetMetadata(keyDocSizeMB))
	if !ok {
		return -1
	}
	return n
}

// appendBulk appends a user message of mb megabytes to w's document.
func appendBulk(w *ConversationWorker, id string, mb int) {
	w.doc.AppendMessage(ConversationItem{
		Type: ItemTypeUser, ItemID: id, Content: strings.Repeat("x", mb<<20),
	})
}

// A save records the document's size in whole megabytes, for the viewer's
// large-conversation nudge. The record is itself a change that asks for a save,
// so it is written only when the whole-megabyte figure moves: the save it asks
// for sees the same figure and writes nothing, and the two never feed each
// other. A small conversation gets no record at all.
func TestSaveRecordsCoarseDocSize(t *testing.T) {
	saves := newHeldSaves()
	w, _ := startCommandWorker(t, saves)

	if got := savedSizeMB(w); got != -1 {
		t.Fatalf("a small conversation was given docSizeMB %d", got)
	}

	appendBulk(w, "bulk-1", 6)
	if err := w.FlushPersistence(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := savedSizeMB(w); got != 6 {
		t.Fatalf("docSizeMB after a 6 MB save = %d, want 6", got)
	}
	if !saveAsked(t, w) {
		t.Fatal("writing docSizeMB asked for no save, so the saved file would lack it")
	}

	// The save the record asked for sees the same figure and writes nothing.
	if err := w.FlushPersistence(context.Background()); err != nil {
		t.Fatal(err)
	}
	if saveAsked(t, w) {
		t.Fatal("a save at an unchanged size wrote docSizeMB again: saves would feed each other")
	}
	if !saves.savedText(keyDocSizeMB) {
		t.Fatal("the saved document lacks docSizeMB")
	}

	appendBulk(w, "bulk-2", 2)
	if err := w.FlushPersistence(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := savedSizeMB(w); got != 8 {
		t.Fatalf("docSizeMB after growing to 8 MB = %d, want 8", got)
	}
}
