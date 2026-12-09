# The y-crdt fork

Juggler's Go worker keeps each conversation in a Yjs document through
[y-crdt](https://github.com/skyterra/y-crdt), a Go port of Yjs. It builds
against `3rdparty/y-crdt`, a copy of
`v0.0.0-20261210064057-67ba1e554250` with one fix, wired in by a `replace`
in `go.mod`. The copy is plain files, not a submodule: the module's non-test Go
source, its `LICENSE` (MIT), and its `go.mod`/`go.sum`, tidied to what that
source needs. Its own tests are not copied; `concurrent_docs_test.go` is added
here.

## The search-marker clock

**Two Docs could not be used at once.** Array lookups by index stamp the
search markers they leave behind from `GlobalSearchMarkerTimestamp`, a
package-level counter that every Doc in the process shares, read and
incremented without synchronisation. Using two Docs from two goroutines was a
data race, so Juggler serialised every y-crdt call in the process under one
lock, and one conversation's long operation — a compaction copying a long
history — stalled every other conversation for as long as it ran.

The fix makes the counter atomic (`abstract_type.go`). Its values only order
one array's markers, to pick the oldest to reuse, so a counter that other
Docs also advance orders them just as well. With nothing else shared between
Docs, Juggler gives each conversation's document its own lock.

`concurrent_docs_test.go` uses two Docs from two goroutines; under `-race`,
which `make test-wails-patches` passes, an unsynchronised counter fails it.

## Deleted types

Deleting a Y.Map or Y.Array once left what it held in the document, because
`ContentType.Delete` and `ContentType.GC` were `// TODO` stubs; every
compaction then left a full copy of the folded history in the document for
good. Upstream ports Yjs's `ContentType.delete` and `gc` from `67ba1e5`
([PR #17](https://github.com/skyterra/y-crdt/pull/17)) on, the version copied
here. A state saved without them heals on its first load: applying its delete
set deletes each parent's orphaned values, and the next save no longer holds
them. The `TestCompactedDocumentReloadsAtTheSizeOfItsHistory` worker test
checks this through a compaction.

y-crdt's `ContentType.Copy` diverges from Yjs's. Yjs copies a type empty and
redoes each of its deleted children separately, from the delete set. y-crdt
clones a Y.Map with its values, tombstoned ones included, so undoing a map's
deletion can write a key twice: once from the clone, and once when that key's
own deletion is redone. The later write wins and holds the same value, so the
result reads the same, and Juggler's undo tests pass against it.

## Upstream

The search-marker clock fix is offered upstream as
[PR #18](https://github.com/skyterra/y-crdt/pull/18), with the same test. Drop
the fork once upstream makes the counter safe to share: point both `go.mod`
files at that upstream version, delete `3rdparty/y-crdt`, and remove the
`replace` from both `go.mod` files and the fork's step in
`test-wails-patches`. Until then, a Juggler build against upstream would race
across conversations' documents.
