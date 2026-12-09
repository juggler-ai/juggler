//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"fmt"
	"testing"

	ycrdt "github.com/skyterra/y-crdt"
)

// arrayLookups is how many array positions f looked up, by the clock y-crdt
// advances on each: a measure of the walking f did that no machine load moves.
func arrayLookups(f func()) int {
	read := func() int { return int(ycrdt.GlobalSearchMarkerTimestamp.Load()) }
	before := read()
	f()
	return read() - before
}

// TestPerEventScansWalkTheDocumentOnce pins the cost of the scans that run on
// every document update: a fixed number of walks, however many threads the
// conversation holds. They hold the conversation's ycrdtMu, so a walk per
// thread stalls its turn and every request behind it.
func TestPerEventScansWalkTheDocumentOnce(t *testing.T) {
	w := NewConversationWorker("conv-walk-cost", "user:test")
	t.Cleanup(func() { w.doc.Destroy() })
	initPayload, _ := json.Marshal(InitMessage{
		Type:         "init",
		Conversation: SerializedConversation{ID: "conv-walk-cost"},
		Config:       WorkerConfig{ProjectPath: t.TempDir()},
	})
	w.currentRun().handleInit(initPayload)

	const threads = 60
	for i := range threads {
		nested, err := json.Marshal([]ConversationItem{
			{Type: ItemTypeUser, ItemID: fmt.Sprintf("u-%d", i), Content: "go"},
			{Type: ItemTypeAssistant, ItemID: fmt.Sprintf("a-%d", i), Content: "done"},
		})
		if err != nil {
			t.Fatal(err)
		}
		w.doc.AppendMessage(ConversationItem{Type: ItemTypeThread, ItemID: fmt.Sprintf("t-%d", i), Items: nested})
	}

	walk := arrayLookups(func() {
		w.doc.withYDoc(func() {
			walkThreads(w.doc.getItems(), func(*ycrdt.YMap, *ycrdt.YArray, string) bool { return false })
		})
	})
	if walk < threads {
		t.Fatalf("one walk counted %d lookups over %d threads: the measure no longer sees the walk", walk, threads)
	}

	for name, scan := range map[string]func(){
		"pending requests": func() { w.snapshotPendingEntries() },
		"strategy switch":  func() { w.reevaluatePendingToolsOnStrategyChangeExcept(nil) },
	} {
		if got := arrayLookups(scan); got > 4*walk {
			t.Errorf("%s scan made %d lookups, %d times one walk of the document (%d)", name, got, got/walk, walk)
		}
	}
}
