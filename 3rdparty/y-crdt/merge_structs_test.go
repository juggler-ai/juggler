package y_crdt

import (
	"fmt"
	"reflect"
	"testing"
)

// deletedRunsDoc is a Doc kept without garbage collection, so its encoding
// holds every deleted item with its content. It holds n Y.Maps of a dozen
// entries each, in an array, nine of every ten of them then deleted, and a map
// key and a text edited n times. Applied to a Doc that collects garbage, each
// deleted Y.Map's entries are collected and merged with their neighbours,
// which is the bulk of the work of loading a long-edited document.
func deletedRunsDoc(n int) *Doc {
	doc := NewDoc("", false, DefaultGCFilter, nil, false)
	arr := doc.GetArray("arr")
	m := doc.GetMap("map").(*YMap)
	text := doc.GetText("text")
	for i := range n {
		doc.Transact(func(_ *Transaction) {
			entry := NewYMap(map[string]interface{}{"id": i})
			arr.Insert(arr.GetLength(), ArrayAny{entry})
			for k := range 12 {
				entry.Set(fmt.Sprint("field", k), fmt.Sprint("v", i))
			}
			m.Set("key", i)
			text.Insert(text.GetLength(), "ab", nil)
			text.Delete(0, 1)
		}, nil)
	}
	doc.Transact(func(_ *Transaction) {
		for i := arr.GetLength() - 1; i >= 0; i-- {
			if i%10 != 0 {
				arr.Delete(i, 1)
			}
		}
	}, nil)
	return doc
}

func docContent(doc *Doc) []any {
	return []any{doc.GetArray("arr").ToJson(), doc.GetMap("map").(*YMap).ToJson(), doc.GetText("text").ToString()}
}

func structCount(doc *Doc) int {
	n := 0
	for _, structs := range doc.Store.Clients {
		n += len(*structs)
	}
	return n
}

// assertFullyMerged fails if merging the structs one pair at a time, from
// right to left over every client, would merge any two of them.
func assertFullyMerged(t *testing.T, doc *Doc) {
	t.Helper()
	for client, structs := range doc.Store.Clients {
		n := len(*structs)
		for i := n - 1; i >= 1; i-- {
			TryToMergeWithLeft(structs, i)
		}
		if len(*structs) != n {
			t.Fatalf("client %d: %d of its %d structs could still be merged", client, n-len(*structs), n)
		}
	}
}

// Loading a document full of deleted runs merges them in one pass per client
// rather than one splice per merge. It must merge exactly as far as merging
// pair by pair would, and leave the content as it was, both on the load and on
// later deletes that make more runs to merge.
func TestMergingDeletedRunsLeavesNothingToMerge(t *testing.T) {
	src := deletedRunsDoc(500)
	doc := NewDoc("", true, DefaultGCFilter, nil, false)
	ApplyUpdate(doc, EncodeStateAsUpdate(src, nil), nil)
	if got, want := docContent(doc), docContent(src); !reflect.DeepEqual(got, want) {
		t.Fatalf("loaded content = %v, want %v", got, want)
	}
	if loaded, written := structCount(doc), structCount(src); loaded > written/2 {
		t.Fatalf("the load left %d of %d structs, so it merged too little for the test to show anything", loaded, written)
	}
	assertFullyMerged(t, doc)

	for _, d := range []*Doc{src, doc} {
		arr := d.GetArray("arr")
		d.Transact(func(_ *Transaction) {
			for i := arr.GetLength() - 2; i > 0; i -= 7 {
				arr.Delete(i, 2)
			}
		}, nil)
	}
	if got, want := docContent(doc), docContent(src); !reflect.DeepEqual(got, want) {
		t.Fatalf("content after deleting = %v, want %v", got, want)
	}
	assertFullyMerged(t, doc)
}

// Loading should take time in proportion to the document. Merging one struct
// at a time made it grow with the square of the number of deleted runs.
func BenchmarkApplyUpdateWithDeletedRuns(b *testing.B) {
	for _, n := range []int{2000, 4000, 8000, 16000} {
		update := EncodeStateAsUpdate(deletedRunsDoc(n), nil)
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			for range b.N {
				ApplyUpdate(NewDoc("", true, DefaultGCFilter, nil, false), update, nil)
			}
		})
	}
}
