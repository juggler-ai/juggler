# The y-crdt fork

Juggler's Go worker keeps each conversation in a Yjs document through
[y-crdt](https://github.com/skyterra/y-crdt), a Go port of Yjs. It builds
against `3rdparty/y-crdt`, a copy of
`v0.0.0-20260605035931-e8e6d95bd5ff` with one fix, wired in by a `replace` in
`go.mod`. The copy is plain files, not a submodule: the module's non-test Go
source, its `LICENSE` (MIT), and its `go.mod`/`go.sum`, tidied to what that
source needs. Its own tests are not copied; `content_type_test.go` is added
here.

## The fix

**Deleting a Y.Map or Y.Array left what it held in the document.** Upstream
leaves `ContentType.Delete` and `ContentType.GC` as `// TODO` stubs. In Yjs,
deleting a shared type deletes every element of its list and the current value
of every key of its map, and collecting it collects them. In y-crdt only the
type itself was marked deleted. Its values stayed live under it, out of reach,
so garbage collection never saw them, and every encoded state carried them for
good: through saves, reloads and syncs.

Every conversation item is a Y.Map, so every deleted message kept its full
text. A compaction moves the history it folds into its thread as copies and
deletes the originals, so each compaction left one more full copy of the
folded history in the document, permanently. A conversation compacted daily
for a few weeks reached hundreds of megabytes, which no longer loaded in the
time the process-wide y-crdt lock allows.

The fix ports Yjs's `ContentType.delete` and `ContentType.gc`
(`content_type.go`). Because a delete set is applied through `Item.Delete`, a
state saved before the fix heals on its first load: deleting each parent there
deletes the values it orphaned, and the next save no longer holds them.

`content_type_test.go` checks that a deleted map's values are collected, that
loading a state shaped like one saved before the fix drops them, and that peers
still agree on what was deleted. The `TestCompactedDocumentReloadsAtTheSizeOfItsHistory`
worker test checks the same through a compaction. `make test-wails-patches`
runs the fork's tests.

## Undo

y-crdt's `ContentType.Copy` diverges from Yjs's. Yjs copies a type empty and
redoes each of its deleted children separately, from the delete set. y-crdt
clones a Y.Map with its values, tombstoned ones included, because without the
fix those values were never in a delete set to be redone. With the fix they
are in it, so undoing a map's deletion can write a key twice: once from the
clone, and once when that key's own deletion is redone. The later write wins
and holds the same value, so the result reads the same. Juggler's undo tests
pass against it. Making `Copy` return an empty type, as Yjs does, would remove
the double write. It is left alone because the clone is what upstream's undo
tests were written against.

## Upstream

The stubs are unchanged on upstream's latest commit, which is the version
copied here. As of 2026-12-09 the patch is offered upstream as
[PR #17](https://github.com/skyterra/y-crdt/pull/17), with the same tests. Drop the
fork once upstream implements `ContentType.Delete` and `ContentType.GC`: point
`go.mod` back at upstream, delete `3rdparty/y-crdt`, and remove the `replace`
from both `go.mod` files and the fork's step in `test-wails-patches`.
