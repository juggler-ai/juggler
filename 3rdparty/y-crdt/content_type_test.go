package y_crdt

// Added in Juggler's fork (docs/y-crdt-fork.md): ContentType.Delete and GC,
// which upstream leaves as TODO stubs.

import (
	"strings"
	"testing"
)

const bigValue = 100_000

// docWithMessages is a doc whose "items" array holds n Y.Maps, each holding a
// bigValue-byte string, the shape of a conversation's messages.
func docWithMessages(n int) *Doc {
	doc := NewDoc("", true, DefaultGCFilter, nil, false)
	doc.Transact(func(_ *Transaction) {
		arr := doc.GetArray("items")
		for i := range n {
			m := NewYMap(nil)
			arr.Push(ArrayAny{m})
			m.Set("content", strings.Repeat(string(rune('a'+i)), bigValue))
		}
	}, nil)
	return doc
}

func encodedSize(doc *Doc) int { return len(EncodeStateAsUpdate(doc, nil)) }

// Deleting a Y.Map deletes what it holds, so garbage collection can drop it.
// Upstream marks only the map deleted: its values stay live under it, out of
// reach, and are written into every encoded state for good.
func TestDeletingAMapDeletesWhatItHolds(t *testing.T) {
	doc := docWithMessages(10)
	doc.Transact(func(_ *Transaction) {
		doc.GetArray("items").Delete(0, 10)
	}, nil)
	if size := encodedSize(doc); size > bigValue/10 {
		t.Errorf("a doc whose 10 maps of %d bytes were all deleted encodes to %d bytes", bigValue, size)
	}
}

// A state encoded before the fix holds deleted maps whose values were never
// deleted. Loading it applies its delete set through Item.Delete, which now
// takes the values too, so the first load sheds them.
//
// The maps are kept from collection, as an UndoManager keeps what it may
// restore, so the state carries them as maps. A map collected before encoding
// is written as deleted content, and its values are dropped on load either way.
func TestLoadingAStateWithOrphanedValuesDropsThem(t *testing.T) {
	doc := docWithMessages(10)
	// Delete the maps the way upstream did: the maps alone.
	doc.Transact(func(trans *Transaction) {
		for item := doc.GetArray("items").StartItem(); item != nil; item = item.Right {
			if !item.Deleted() {
				item.Parent.(IAbstractType).UpdateLength(-item.Length)
				item.MarkDeleted()
				AddToDeleteSet(trans.DeleteSet, item.ID.Client, item.ID.Clock, item.Length)
				KeepItem(item, true)
			}
		}
	}, nil)
	legacy := EncodeStateAsUpdate(doc, nil)
	if len(legacy) < 10*bigValue {
		t.Fatalf("the legacy fixture encodes to %d bytes; its orphaned values are missing", len(legacy))
	}

	loaded := NewDoc("", true, DefaultGCFilter, nil, false)
	ApplyUpdate(loaded, legacy, nil)
	if size := encodedSize(loaded); size > bigValue/10 {
		t.Errorf("a %d-byte state of deleted maps re-encodes to %d bytes after loading", len(legacy), size)
	}
}

// Deleting a map still deletes it, not just its values: the doc reads empty and
// a peer applying the update sees the same.
func TestDeletedMapsStayDeletedAcrossPeers(t *testing.T) {
	doc := docWithMessages(3)
	peer := NewDoc("", true, DefaultGCFilter, nil, false)
	ApplyUpdate(peer, EncodeStateAsUpdate(doc, nil), nil)
	before := EncodeStateVector(peer, nil, NewUpdateEncoderV1())
	doc.Transact(func(_ *Transaction) {
		doc.GetArray("items").Delete(1, 1)
	}, nil)
	ApplyUpdate(peer, EncodeStateAsUpdate(doc, before), nil)
	for _, d := range []*Doc{doc, peer} {
		arr := d.GetArray("items")
		if n := arr.GetLength(); n != 2 {
			t.Fatalf("items holds %d maps after deleting one of 3, want 2", n)
		}
		for i := range 2 {
			m, ok := arr.Get(Number(i)).(*YMap)
			if !ok {
				t.Fatalf("items[%d] is %T, want a map", i, arr.Get(Number(i)))
			}
			want := string(rune([]int{'a', 'c'}[i]))
			if got, _ := m.Get("content").(string); !strings.HasPrefix(got, want) {
				t.Errorf("items[%d] reads %.4q, want the value starting %q", i, got, want)
			}
		}
	}
}
