//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"reflect"
	"testing"

	"juggler/cmd/juggler/ops"
)

// TestBackgroundTaskSnapshotIsOpsType asserts type IDENTITY rather than field
// equality. A snapshot that crosses from the shell registry to a tool action is
// one shape, and the failure mode worth catching is someone re-declaring that
// shape here — which a field-by-field comparison would wave through.
func TestBackgroundTaskSnapshotIsOpsType(t *testing.T) {
	got := reflect.TypeOf(BackgroundTaskSnapshot{})
	want := reflect.TypeOf(ops.BackgroundTaskSnapshot{})
	if got != want {
		t.Fatalf("worker.BackgroundTaskSnapshot must be the ops type, got %s want %s", got, want)
	}
}

// TestBackgroundTaskSnapshotFindsItsThread pins where a task's record lands
// when its tool-use id recurs: providers number calls per conversation, so the
// root and a sub-thread can each hold a `call_1`. The record goes on the call in
// the thread that started the task, whichever comes first in the document.
func TestBackgroundTaskSnapshotFindsItsThread(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()

	call := func(id string) ConversationItem {
		result, _ := json.Marshal(map[string]any{"content": "started"})
		return ConversationItem{Type: ItemTypeToolAction, ItemID: "ta-" + id, ToolUseID: "call_1", ToolName: "bash", State: StateCompleted, Result: result}
	}
	nested, err := json.Marshal([]ConversationItem{call("sub")})
	if err != nil {
		t.Fatalf("marshal thread items: %v", err)
	}
	// The sub-thread comes first, so a document-order search finds its call_1.
	w.doc.InsertMessage(0, ConversationItem{Type: ItemTypeThread, ItemID: "t-1", Items: nested})
	w.doc.InsertMessage(1, call("root"))

	send := func(threadID, taskID string) {
		payload, err := json.Marshal(BackgroundTaskSnapshot{TaskID: taskID, ThreadID: threadID, ToolUseID: "call_1",
			TaskOutputState: ops.TaskOutputState{Status: ops.TaskRunning}})
		if err != nil {
			t.Fatalf("marshal snapshot: %v", err)
		}
		w.handleBackgroundTaskSnapshot(payload)
	}
	taskOn := func(item ConversationItem) string {
		var dd struct {
			BackgroundTask struct {
				TaskID string `json:"taskId"`
			} `json:"backgroundTask"`
		}
		_ = json.Unmarshal(item.DisplayData, &dd)
		return dd.BackgroundTask.TaskID
	}
	sub := func() ConversationItem { return w.doc.GetItemsFromArray(w.doc.GetThreadItemsArray("t-1"))[0] }
	root := func() ConversationItem { return w.doc.GetItems()[1] }

	send("", "bg-root")
	if got := taskOn(root()); got != "bg-root" {
		t.Errorf("the root's task must land on the root's call_1; it holds %q", got)
	}
	if got := taskOn(sub()); got != "" {
		t.Errorf("the root's task landed on the sub-thread's call_1 (%q)", got)
	}
	send("t-1", "bg-sub")
	if got := taskOn(sub()); got != "bg-sub" {
		t.Errorf("the sub-thread's task must land on its own call_1; it holds %q", got)
	}
	if got := taskOn(root()); got != "bg-root" {
		t.Errorf("the sub-thread's task overwrote the root's record (%q)", got)
	}
}

// TestSettleOrphanedBackgroundTasks pins what a loaded conversation does with a
// background-task record still reading running: a task the registry no longer
// knows (it died with the server) is settled as stopped, keeping its output; one
// the registry holds as ended gets that real outcome; one still running, and a
// record that has already settled, are left alone. A record left reading running
// pulses its row's badge forever, and nothing else ever corrects it.
func TestSettleOrphanedBackgroundTasks(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()

	launched := func(id string, record map[string]any) ConversationItem {
		dd, err := json.Marshal(map[string]any{"backgroundTask": record, "command": "npm run dev"})
		if err != nil {
			t.Fatalf("marshal displayData: %v", err)
		}
		result, _ := json.Marshal(map[string]any{"content": "started"})
		return ConversationItem{
			Type: ItemTypeToolAction, ItemID: "ta-" + id, ToolUseID: "tu-" + id, ToolName: "bash",
			State: StateCompleted, Result: result, DisplayData: dd,
		}
	}
	running := func(taskID string) map[string]any {
		return map[string]any{"taskId": taskID, "toolUseId": "tu", "status": "running", "output": "listening", "startedAt": 1000}
	}
	nested, err := json.Marshal([]ConversationItem{launched("sub", running("bg-sub-gone"))})
	if err != nil {
		t.Fatalf("marshal thread items: %v", err)
	}
	w.doc.InsertMessage(0, launched("gone", running("bg-gone")))
	w.doc.InsertMessage(1, launched("ended", running("bg-ended")))
	w.doc.InsertMessage(2, launched("live", running("bg-live")))
	w.doc.InsertMessage(3, launched("done", map[string]any{"taskId": "bg-done", "status": "completed", "exitCode": 0}))
	w.doc.InsertMessage(4, ConversationItem{Type: ItemTypeThread, ItemID: "t-1", Items: nested})

	asked := map[string]bool{}
	n := w.settleOrphanedBackgroundTasks(func(taskID string) ops.TaskSnapshot {
		asked[taskID] = true
		switch taskID {
		case "bg-live":
			return ops.TaskSnapshot{Found: true, TaskOutputState: ops.TaskOutputState{Status: ops.TaskRunning}}
		case "bg-ended":
			return ops.TaskSnapshot{Found: true, TaskOutputState: ops.TaskOutputState{
				Status: ops.TaskCompleted, Output: "all done", ExitCode: 0, StartedAt: 1000, EndedAt: 4000}}
		}
		return ops.TaskSnapshot{}
	})
	if n != 3 {
		t.Errorf("settled %d records, want 3 (gone, ended, the sub-thread's)", n)
	}
	if asked["bg-done"] {
		t.Error("a settled record must not be looked up")
	}

	record := func(items []ConversationItem, i int) map[string]any {
		var dd map[string]any
		if err := json.Unmarshal(items[i].DisplayData, &dd); err != nil {
			t.Fatalf("item %d displayData: %v (%s)", i, err, items[i].DisplayData)
		}
		if dd["command"] != "npm run dev" {
			t.Errorf("item %d lost the rest of its displayData: %v", i, dd)
		}
		r, _ := dd["backgroundTask"].(map[string]any)
		return r
	}
	root := w.doc.GetItems()
	sub := w.doc.GetItemsFromArray(w.doc.GetThreadItemsArray("t-1"))

	for where, r := range map[string]map[string]any{"root": record(root, 0), "sub-thread": record(sub, 0)} {
		if r["status"] != "failed" || r["stopped"] != true || r["output"] != "listening" {
			t.Errorf("%s: a task gone with the server must read stopped, keeping its output; got %v", where, r)
		}
	}
	if r := record(root, 1); r["status"] != "completed" || r["output"] != "all done" || r["endedAt"] != float64(4000) || r["taskId"] != "bg-ended" {
		t.Errorf("a task the registry holds as ended must take that outcome; got %v", r)
	}
	if r := record(root, 2); r["status"] != "running" || r["output"] != "listening" {
		t.Errorf("a task still running must be left alone; got %v", r)
	}
	if r := record(root, 3); r["status"] != "completed" {
		t.Errorf("a settled record must be left alone; got %v", r)
	}
}
