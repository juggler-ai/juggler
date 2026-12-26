package y_crdt

import (
	"sort"
)

/*
 * A transaction is created for every change on the Yjs model. It is possible
 * to bundle changes on the Yjs model in a single transaction to
 * minimize the number on messages sent and the number of observer calls.
 * If possible the user of this library should bundle as many changes as
 * possible. Here is an example to illustrate the advantages of bundling:
 *
 * @example
 * ----------------------------------------------------------------------------
 *	 const map = y.define('map', YMap)
 *	 // Log content when change is triggered
 *	 map.observe(() => {
 *	   console.Log('change triggered')
 *	 })
 *	 // Each change on the map type triggers a Log message:
 * 	 map.set('a', 0) // => "change triggered"
 *	 map.set('b', 0) // => "change triggered"
 *	 // When put in a transaction, it will trigger the Log after the transaction:
 *	 y.transact(() => {
 *	   map.set('a', 1)
 *	   map.set('b', 1)
 *	 }) // => "change triggered"
 * ----------------------------------------------------------------------------
 */

type Transaction struct {
	// The yjs instance
	Doc *Doc

	// Describes the set of deleted items by ids
	DeleteSet *DeleteSet

	// Holds the state before the transaction started
	BeforeState map[Number]Number

	// Holds the state after the transaction
	AfterState map[Number]Number

	// All types that were directly modified (property added or child inserted/deleted).
	// New types are not included in this Set. Maps from type to parentSubs
	// (`item.parentSub = null` for YArray).
	Changed map[interface{}]Set

	// Stores the events for the types that observe also child elements.
	// It is mainly used by `observeDeep`.
	ChangedParentTypes map[interface{}][]IEventType

	// Stores the events for the types that observe also child elements.
	// It is mainly used by `observeDeep`.
	MergeStructs []IAbstractStruct

	Origin interface{}

	// Stores meta information on the transaction
	Meta map[interface{}]Set

	// Whether this change originates from this doc.
	Local bool

	SubdocsAdded   Set
	SubdocsRemoved Set
	SubdocsLoaded  Set
}

func NewTransaction(doc *Doc, origin interface{}, local bool) *Transaction {
	return &Transaction{
		Doc:                doc,
		Origin:             origin,
		Local:              local,
		BeforeState:        GetStateVector(doc.Store),
		AfterState:         make(map[Number]Number),
		Changed:            make(map[interface{}]Set),
		DeleteSet:          NewDeleteSet(),
		ChangedParentTypes: make(map[interface{}][]IEventType),
		Meta:               make(map[interface{}]Set),
		SubdocsAdded:       NewSet(),
		SubdocsRemoved:     NewSet(),
		SubdocsLoaded:      NewSet(),
	}
}

func WriteUpdateMessageFromTransaction(encoder *UpdateEncoderV1, trans *Transaction) bool {
	if len(trans.DeleteSet.Clients) == 0 && !MapAny(trans.AfterState, func(client, clock Number) bool {
		return trans.BeforeState[client] != clock
	}) {
		return false
	}

	SortAndMergeDeleteSet(trans.DeleteSet)
	WriteStructsFromTransaction(encoder, trans)
	WriteDeleteSet(encoder, trans.DeleteSet)
	return true
}

func NextID(trans *Transaction) ID {
	y := trans.Doc
	return GenID(y.ClientID, GetState(y.Store, y.ClientID))
}

// If `type.parent` was added in current transaction, `type` technically
// did not change, it was just added and we should not fire events for `type`.
func AddChangedTypeToTransaction(trans *Transaction, t IAbstractType, parentSub string) {
	item := t.GetItem()
	if item == nil || (item.ID.Clock < trans.BeforeState[item.ID.Client] && !item.Deleted()) {
		_, exist := trans.Changed[t]
		if !exist {
			trans.Changed[t] = NewSet()
		}

		trans.Changed[t].Add(parentSub)
	}
}

func TryToMergeWithLeft(structs *[]IAbstractStruct, pos Number) {
	if mergeWithLeft((*structs)[pos-1], (*structs)[pos]) {
		SpliceStruct(structs, pos, 1, nil)
	}
}

// mergeWithLeft merges right into left, its left neighbour in a client's
// structs, if the two can be merged, and reports whether they were. The caller
// removes right from the structs.
func mergeWithLeft(left, right IAbstractStruct) bool {
	if left.Deleted() != right.Deleted() || !IsSameType(left, right) || !left.MergeWith(right) {
		return false
	}
	if IsItemPtr(right) {
		r := right.(*Item)
		if r.ParentSub != "" && r.Parent.(IAbstractType).GetMap()[r.ParentSub] == right {
			r.Parent.(IAbstractType).GetMap()[r.ParentSub] = left.(*Item)
		}
	}
	return true
}

// indexRange is an inclusive range of indices into one client's structs.
type indexRange struct {
	from, to Number
}

// tryToMergeRangesWithLeft tries to merge the struct at every index in ranges
// with its left neighbour, as calling TryToMergeWithLeft at each of them would,
// but removes the merged structs from the slice in one pass. TryToMergeWithLeft
// removes each with a splice that shifts every struct after it, so merging m of
// n structs one at a time costs O(m*n): minutes for a document loaded with
// hundreds of thousands of deleted runs to merge. This costs the indices
// visited and, once anything merges, one shift of the structs after the first
// merge.
//
// Merging is order-independent: a run of mergeable structs ends up as one struct
// whichever pair is merged first, so going left to right gives the result
// going right to left does.
func tryToMergeRangesWithLeft(structs *[]IAbstractStruct, ranges []indexRange) {
	sort.Slice(ranges, func(i, j int) bool { return ranges[i].from < ranges[j].from })
	ss := *structs
	kept := -1 // once a merge has begun compacting ss, the index of the last struct kept
	next := 0  // once compacting, the first index not yet moved into place
	for ri := 0; ri < len(ranges); ri++ {
		from, to := Max(ranges[ri].from, 1), Min(ranges[ri].to, len(ss)-1)
		for ri+1 < len(ranges) && ranges[ri+1].from <= to+1 {
			ri++
			to = Max(to, Min(ranges[ri].to, len(ss)-1))
		}
		if from > to {
			continue
		}
		if kept >= 0 {
			kept += copy(ss[kept+1:], ss[next:from])
			next = from
		}
		for i := from; i <= to; i++ {
			left, right := ss[i-1], ss[i]
			if kept >= 0 {
				left = ss[kept]
			}
			if mergeWithLeft(left, right) {
				if kept < 0 {
					kept = i - 1
				}
				next = i + 1
				continue
			}
			if kept >= 0 {
				kept++
				ss[kept] = right
				next = i + 1
			}
		}
	}
	if kept < 0 {
		return
	}
	kept += copy(ss[kept+1:], ss[next:])
	clear(ss[kept+1:])
	*structs = ss[:kept+1]
}

func TryGcDeleteSet(ds *DeleteSet, store *StructStore, gcFilter func(item *Item) bool) {
	for client, deleteItems := range ds.Clients {
		structs := store.Clients[client]

		for di := len(deleteItems) - 1; di >= 0; di-- {
			deleteItem := deleteItems[di]
			endDeleteItemClock := deleteItem.Clock + deleteItem.Length

			si, _ := FindIndexSS(*structs, deleteItem.Clock)
			s := (*structs)[si]

			for si < len(*structs) && s.GetID().Clock < endDeleteItemClock {
				s = (*structs)[si]
				if deleteItem.Clock+deleteItem.Length <= s.GetID().Clock {
					break
				}

				if IsItemPtr(s) && s.Deleted() && !s.(*Item).Keep() && gcFilter(s.(*Item)) {
					s.(*Item).GC(store, false)
				}

				si++
				// s = (*structs)[si]
			}
		}
	}
}

func TryMergeDeleteSet(ds *DeleteSet, store *StructStore) {
	// try to merge deleted / gc'd items: every struct that starts in a deleted
	// range, and the one right after the range
	for client, deleteItems := range ds.Clients {
		structs := store.Clients[client]
		ranges := make([]indexRange, 0, len(deleteItems))
		for _, deleteItem := range deleteItems {
			first, _ := FindIndexSS(*structs, deleteItem.Clock)
			if (*structs)[first].GetID().Clock < deleteItem.Clock {
				first++
			}
			last, _ := FindIndexSS(*structs, deleteItem.Clock+deleteItem.Length-1)
			ranges = append(ranges, indexRange{from: first, to: last + 1})
		}
		tryToMergeRangesWithLeft(structs, ranges)
	}
}

func TryGc(ds *DeleteSet, store *StructStore, gcFilter func(item *Item) bool) {
	TryGcDeleteSet(ds, store, gcFilter)
	TryMergeDeleteSet(ds, store)
}

func CleanupTransactions(transactionCleanups []*Transaction, i Number) {
	if i < len(transactionCleanups) {
		trans := transactionCleanups[i]
		doc := trans.Doc
		store := doc.Store
		ds := trans.DeleteSet
		mergeStructs := trans.MergeStructs

		SortAndMergeDeleteSet(ds)
		trans.AfterState = GetStateVector(trans.Doc.Store)
		doc.Trans = nil
		doc.Emit("beforeObserverCalls", trans, doc)

		// An array of event callbacks.
		var fs []func(...interface{})
		for itemType, subs := range trans.Changed {
			fs = append(fs, func(...interface{}) {
				if itemType.(IAbstractType).GetItem() == nil || !itemType.(IAbstractType).GetItem().Deleted() {
					itemType.(IAbstractType).CallObserver(trans, subs)
				}
			})
		}

		fs = append(fs, func(...interface{}) {
			// deep observe events
			for t, events := range trans.ChangedParentTypes {
				fs = append(fs, func(i ...interface{}) {
					// We need to think about the possibility that the user transforms the
					// Y.Doc in the event.
					if t.(IAbstractType).GetItem() == nil || !t.(IAbstractType).GetItem().Deleted() {
						events = ArrayFilter(events, func(e IEventType) bool {
							return e.GetTarget().GetItem() == nil || !e.GetTarget().GetItem().Deleted()
						})

						for _, e := range events {
							e.SetCurrentTarget(t.(IAbstractType))
						}

						// sort events by path length so that top-level events are fired first.
						sort.Slice(events, func(i, j int) bool {
							return len(events[i].Path()) < len(events[j].Path())
						})

						// We don't need to check for events.length
						// because we know it has at least one element
						CallEventHandlerListeners(t.(IAbstractType).GetDEH(), events, trans)
					}
				})
			}

			fs = append(fs, func(...interface{}) {
				doc.Emit("afterTransaction", trans, doc)
			})
		})

		CallAll(&fs, nil, 0)

		// Replace deleted items with ItemDeleted / GC.
		// This is where content is actually remove from the Yjs Doc.
		if doc.GC {
			TryGcDeleteSet(ds, store, doc.GCFilter)
		}
		TryMergeDeleteSet(ds, store)

		// on all affected store.clients props, try to merge
		for client, clock := range trans.AfterState {
			beforeClock := trans.BeforeState[client]
			if beforeClock != clock {
				structs := store.Clients[client]

				index, _ := FindIndexSS(*structs, beforeClock)
				tryToMergeRangesWithLeft(structs, []indexRange{{from: index, to: len(*structs) - 1}})
			}
		}

		// try to merge mergeStructs
		// @todo: it makes more sense to transform mergeStructs to a DS, sort it, and merge from right to left
		//        but at the moment DS does not handle duplicates
		for i := 0; i < len(mergeStructs); i++ {
			id := mergeStructs[i].GetID()
			structs := store.Clients[id.Client]
			replacedStructPos, _ := FindIndexSS(*structs, id.Clock)
			if replacedStructPos+1 < len(*structs) {
				TryToMergeWithLeft(structs, replacedStructPos+1)
			}

			if replacedStructPos > 0 {
				TryToMergeWithLeft(structs, replacedStructPos)
			}
		}

		if !trans.Local && trans.AfterState[doc.ClientID] != trans.BeforeState[doc.ClientID] {
			doc.ClientID = GenerateNewClientID()
			Logf("[crdt] Changed the client-id because another client seems to be using it.")
		}

		// @todo Merge all the transactions into one and provide send the data as a single update message
		doc.Emit("afterTransactionCleanup", trans, doc)
		if _, exist := doc.Observers["update"]; exist {
			encoder := NewUpdateEncoderV1()
			hasContent := WriteUpdateMessageFromTransaction(encoder, trans)
			if hasContent {
				doc.Emit("update", encoder.ToUint8Array(), trans.Origin, doc, trans)
			}
		}

		if _, exist := doc.Observers["updateV2"]; exist {
			encoderV1 := NewUpdateEncoderV1()

			hasContent := WriteUpdateMessageFromTransaction(encoderV1, trans)
			if hasContent {
				encoderV2 := NewUpdateEncoderV2()
				encoderV2.RestEncoder = encoderV1.RestEncoder

				doc.Emit("updateV2", encoderV2.ToUint8Array(), trans.Origin, doc, trans)
			}
		}

		for subdoc := range trans.SubdocsAdded {
			doc.SubDocs.Add(subdoc)
		}

		for subdoc := range trans.SubdocsRemoved {
			doc.SubDocs.Delete(subdoc)
		}

		doc.Emit("subdocs", Object{
			"loaded":  trans.SubdocsLoaded,
			"added":   trans.SubdocsAdded,
			"removed": trans.SubdocsRemoved})

		for subdoc := range trans.SubdocsRemoved {
			subdoc.(*Doc).Destroy()
		}

		if len(transactionCleanups) <= i+1 {
			doc.TransCleanup = nil
			doc.Emit("afterAllTransactions", doc, transactionCleanups)
		} else {
			CleanupTransactions(transactionCleanups, i+1)
		}
	}
}

// Implements the functionality of `y.transact(()=>{..})`
//
// default parameters: origin = nil, local = true
func Transact(doc *Doc, f func(trans *Transaction), origin interface{}, local bool) {
	transactionCleanups := doc.TransCleanup
	initialCall := false

	if doc.Trans == nil {
		initialCall = true
		doc.Trans = NewTransaction(doc, origin, local)
		transactionCleanups = append(transactionCleanups, doc.Trans)
		if len(transactionCleanups) == 1 {
			doc.Emit("beforeAllTransactions", doc)
		}

		doc.Emit("beforeTransaction", doc.Trans, doc)
	}

	f(doc.Trans)

	if initialCall && transactionCleanups[0] == doc.Trans {
		// The first transaction ended, now process observer calls.
		// Observer call may create new transactions for which we need to call the observers and do cleanup.
		// We don't want to nest these calls, so we execute these calls one after
		// another.
		// Also we need to ensure that all cleanups are called, even if the
		// observes throw errors.
		// This file is full of hacky try {} finally {} blocks to ensure that an
		// event can throw errors and also that the cleanup is called.
		CleanupTransactions(transactionCleanups, 0)
	}
}
