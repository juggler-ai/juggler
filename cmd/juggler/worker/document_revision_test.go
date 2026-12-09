//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"testing"

	ycrdt "github.com/skyterra/y-crdt"
)

// A /compact fold trusts an unchanged revision to mean an unchanged document
// and splices without reading it again (foldFingerprintUnchangedLocked). A
// transaction whose changes have landed must move it even when an observer
// panics on the way out: y-crdt calls a type's observers, and the document's
// afterTransaction handlers in map order, before anything after them runs, and
// a recovered panic leaves the changes in place.
func TestARevisionMovesWhenAnObserverPanics(t *testing.T) {
	cd := NewConversationDocument("conv-revision", "user:test")
	defer cd.Destroy()
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()

	arr := cd.doc.GetArray("probe")
	arr.Observe(func(any, any) { panic("observer") })
	before := cd.revision
	func() {
		defer func() { _ = recover() }()
		cd.doc.Transact(func(*ycrdt.Transaction) {
			arr.Insert(0, ycrdt.ArrayAny{"landed"})
		}, nil)
	}()
	if arr.GetLength() != 1 {
		t.Fatalf("the probe holds %d values, want the one the transaction inserted", arr.GetLength())
	}
	if cd.revision == before {
		t.Fatal("the document changed but its revision did not move, so a fold would splice against what it read before")
	}
}
