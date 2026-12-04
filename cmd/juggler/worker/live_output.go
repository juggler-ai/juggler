//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"juggler/cmd/juggler/ops"

	ycrdt "github.com/skyterra/y-crdt"
)

// What a running command prints reaches the document as it arrives, several
// times a second for a chatty one, and a save rewrites the whole conversation.
// So a change that is nothing but live output leaves the document unsaved
// without asking for a save: the next real change saves it, and so does
// shutdown. A crash while the command runs can lose the latest of it.
//
// Live output comes from two writers. A foreground command's is the engine's,
// recognised by what its transaction changed (isLiveOutput). A background
// task's is the worker's own, written under liveOutputOrigin.

// liveOutputOrigin is the transaction origin of a write that only brings a
// running background task's record up to date. Like docInternalOrigin, the
// UndoManager does not track it.
const liveOutputOrigin = "live-output"

// isLiveOutput reports whether an "update" event's transaction changed nothing
// but live output. Anything it does not recognise is a change worth saving.
// Called from the observer, under ycrdtMu.
func isLiveOutput(event []any) bool {
	if len(event) < 4 {
		return false
	}
	trans, ok := event[3].(*ycrdt.Transaction)
	if !ok {
		return false
	}
	if trans.Origin == liveOutputOrigin {
		return true
	}
	for changed, keys := range trans.Changed {
		item, ok := changed.(*ycrdt.YMap)
		if !ok || len(keys) != 1 || !keys.Has(keyDisplayData) ||
			yMapString(item, keyType) != ItemTypeToolAction ||
			yMapString(item, keyState) != StateRunning ||
			!isOutputPreview(item.Get(keyDisplayData)) {
			return false
		}
	}
	return len(trans.Changed) > 0
}

// isOutputPreview reports whether a displayData value holds an output preview
// and nothing else. A program's journal of calls is displayData too, and is
// state.
func isOutputPreview(displayData any) bool {
	switch dd := displayData.(type) {
	case *ycrdt.YMap:
		return dd != nil && dd.GetSize() == 1 && dd.Has(keyOutput)
	case ycrdt.Object:
		_, ok := dd[keyOutput]
		return ok && len(dd) == 1
	}
	return false
}

// taskStillRunning reports whether next records the task prev does, running in
// both: what differs is then its live output. Callers MUST hold ycrdtMu.
func taskStillRunning(prev, next any) bool {
	id := refString(refField(next, keyTaskID))
	return id != "" && id == refString(refField(prev, keyTaskID)) &&
		refString(refField(prev, keyStatus)) == string(ops.TaskRunning) &&
		refString(refField(next, keyStatus)) == string(ops.TaskRunning)
}
