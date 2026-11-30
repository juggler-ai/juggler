//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"slices"
	"testing"
)

// A cancel ends the commands of the calls it cancels on the server, through
// stopToolCommand, with no engine attached to hear its cancel-tool: an engine
// starved by the command it runs, or gone, must not leave that command running
// under a call that reads cancelled. Each call is named by the thread holding
// it, as the engine named it when it started the command — "" for the root,
// the sub-thread's item id inside one — and only executing calls are named.
func TestCancelStopsToolCommandsWithoutEngine(t *testing.T) {
	const convID = "conv-cancel-stop"
	w := NewConversationWorker(convID, "user:test")
	t.Cleanup(func() { w.doc.Destroy() })

	// Called on the cancelling goroutine, before the cancel returns.
	var stopped []string
	w.SetStopToolCommand(func(conv, thread, toolUseID string) {
		stopped = append(stopped, conv+"|"+thread+"|"+toolUseID)
	})

	nested, err := json.Marshal([]ConversationItem{{
		Type: ItemTypeToolAction, ItemID: "ta-sub", ToolUseID: "call_1",
		ToolName: "bash", State: StateRunning,
	}})
	if err != nil {
		t.Fatal(err)
	}
	w.doc.InsertMessage(0, ConversationItem{Type: ItemTypeThread, ItemID: "t-sub", Items: nested})
	w.doc.InsertMessage(0, ConversationItem{
		Type: ItemTypeToolAction, ItemID: "ta-root", ToolUseID: "call_1",
		ToolName: "bash", State: StateRunning,
	})
	w.doc.InsertMessage(0, ConversationItem{
		Type: ItemTypeToolAction, ItemID: "ta-done", ToolUseID: "call_0",
		ToolName: "bash", State: StateCompleted,
	})

	w.CancelAllToolActions("")

	got := slices.Clone(stopped)
	slices.Sort(got)
	want := []string{convID + "||call_1", convID + "|t-sub|call_1"}
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("stopped commands = %q, want %q", got, want)
	}
}

// The tool-execution-report finalize cancels a running call the engine is no
// longer executing; its command is ended too, named by its thread.
func TestFinalizeStuckToolStopsItsCommand(t *testing.T) {
	const convID = "conv-finalize-stop"
	w := NewConversationWorker(convID, "user:test")
	t.Cleanup(func() { w.doc.Destroy() })

	var stopped []string
	w.SetStopToolCommand(func(conv, thread, toolUseID string) {
		stopped = append(stopped, conv+"|"+thread+"|"+toolUseID)
	})

	nested, err := json.Marshal([]ConversationItem{{
		Type: ItemTypeToolAction, ItemID: "ta-sub", ToolUseID: "tu-stuck",
		ToolName: "bash", State: StateRunning,
	}})
	if err != nil {
		t.Fatal(err)
	}
	w.doc.InsertMessage(0, ConversationItem{Type: ItemTypeThread, ItemID: "t-sub", Items: nested})
	w.doc.UpdateToolActionFieldsRecursive("tu-stuck", map[string]any{keyRunningEpoch: 4})

	if !w.finalizeStuckRunningToolOnField("tu-stuck", keyRunningEpoch, 4, "test") {
		t.Fatal("finalize did not cancel the stuck tool")
	}
	if want := []string{convID + "|t-sub|tu-stuck"}; !slices.Equal(stopped, want) {
		t.Fatalf("stopped commands = %q, want %q", stopped, want)
	}
}
