package y_crdt

// Added in Juggler's fork (docs/y-crdt-fork.md): separate Docs used from
// separate goroutines share nothing unsynchronised.

import (
	"sync"
	"testing"
)

// Array lookups by index stamp search markers from a counter every Doc in the
// process shares. Two Docs, each used by its own goroutine, must be able to do
// that at once; run under -race, an unsynchronised counter fails here.
func TestSeparateDocsCanBeUsedConcurrently(t *testing.T) {
	const items = 200
	before := GlobalSearchMarkerTimestamp.Load()
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			doc := NewDoc("", true, DefaultGCFilter, nil, false)
			arr := doc.GetArray("items")
			doc.Transact(func(_ *Transaction) {
				for i := range items {
					arr.Insert(arr.GetLength(), ArrayAny{i})
				}
			}, nil)
			for i := range items {
				if got := arr.Get(Number(i)); got != i {
					t.Errorf("items[%d] = %v, want %d", i, got, i)
					return
				}
			}
		}()
	}
	wg.Wait()
	if GlobalSearchMarkerTimestamp.Load() == before {
		t.Fatal("no lookup stamped a search marker, so the Docs shared nothing and the test showed nothing")
	}
}
