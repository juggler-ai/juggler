# The y-crdt fork

Juggler's Go worker keeps each conversation in a Yjs document through
[y-crdt](https://github.com/skyterra/y-crdt), a Go port of Yjs. It builds
against `3rdparty/y-crdt`, a copy of `v0.0.0-20261210120336-c35eae8ebc5e` with
one fix, wired in by a `replace` in `go.mod`. The copy is plain files, not a
submodule: the module's non-test Go source, its `LICENSE` (MIT), and its
`go.mod`/`go.sum`, tidied to what that source needs. Its own tests are not
copied (they need a monkey-patching library that does not build on current
Go); `merge_structs_test.go` is the fix's test.

## Linear struct merging

**Loading a large conversation took minutes.** After a transaction, y-crdt
merges adjacent structs that can be merged: the deleted runs garbage
collection leaves, and the entries of deleted shared types, which it turns
into GC structs that always merge. `TryMergeDeleteSet` and the after-state
pass of `CleanupTransactions` removed each merged struct with `SpliceStruct`,
which shifts every struct after it, element by element, so merging m of n
structs cost O(m·n). Loading a document is one transaction over all of it,
and a document saved while its undo history kept a lot of deleted content —
the history a compaction folded, kept so the fold can be undone — holds
hundreds of thousands of such runs. A 224 MB document of that shape took
2 m 49 s to load on an M-series Mac, and a 327 MB one 6 minutes; on an older
machine, over ten.

The fix (`transaction.go`) visits the same indices, merges with the same
`MergeWith`, and removes the merged structs in one sweep that compacts the
slice as it goes: the indices visited, plus one shift of the structs after the
first merge. The two documents above load in 1.6 s and 2.3 s, and the result
is the same document with the same structs. `SpliceStruct` also moves the
tail with `copy` (`utils.go`).

`TestMergingDeletedRunsLeavesNothingToMerge` loads a document full of deleted
runs, and deletes more from it, checking the content against the source and
that merging pair by pair would find nothing left to merge.
`BenchmarkApplyUpdateWithDeletedRuns` shows the curve:
`make test-wails-patches` runs the test, not the benchmark.

## Upstream

The fix is offered upstream as
[PR #19](https://github.com/skyterra/y-crdt/pull/19), with the same test.
Drop the fork once upstream merges it: point `go.mod` at that upstream
version, delete `3rdparty/y-crdt`, and remove the `replace` and the fork's
step in `test-wails-patches`.
