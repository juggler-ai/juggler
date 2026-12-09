//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"maps"

	"juggler/cmd/juggler/ops"

	ycrdt "github.com/skyterra/y-crdt"
)

// A background task's record on its tool action (displayData.backgroundTask)
// is written by the task's publisher, and the last write — the task ending —
// reaches the document only while the conversation's worker is loaded. One that
// ends after its worker has gone (the server quitting stops the workers before
// the tasks, a crash stops nothing, a binned conversation has no worker) leaves
// the record reading "running" for good, and the row's badge pulsing with it.
// So a loaded conversation settles every record whose task the registry no
// longer runs: with the task's real outcome when the registry still holds it,
// and as stopped when it does not, since nothing that outlived it was recorded.

// backgroundTaskRecord is the background-task record a tool action carries, as
// plain values, or nil when it carries none. Only the record is converted, never
// the rest of displayData: an edit's holds whole files.
func backgroundTaskRecord(m *ycrdt.YMap) map[string]any {
	var v any
	switch dd := m.Get(keyDisplayData).(type) {
	case *ycrdt.YMap:
		v = dd.Get(keyBackgroundTask)
	case ycrdt.Object:
		v = dd[keyBackgroundTask]
	default:
		return nil
	}
	if ym, ok := v.(*ycrdt.YMap); ok {
		v = ym.ToJson()
	}
	record, _ := fromYcrdt(v).(map[string]any)
	return record
}

// runningBackgroundTasks lists the record of every tool action in the document,
// in any thread, whose background task last read running.
func (cd *ConversationDocument) runningBackgroundTasks() []map[string]any {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	var running []map[string]any
	walkAllItems(cd.getItems(), "", func(m *ycrdt.YMap, _ string) bool {
		if yMapString(m, keyType) != ItemTypeToolAction {
			return false
		}
		if record := backgroundTaskRecord(m); record != nil && record[keyStatus] == string(ops.TaskRunning) {
			if id, _ := record[keyTaskID].(string); id != "" {
				running = append(running, record)
			}
		}
		return false
	})
	return running
}

// settleBackgroundTaskRecord replaces the record of taskID with record on every
// tool action whose record of it still reads running, leaving the rest of its
// displayData alone. Reports whether it replaced any.
func (cd *ConversationDocument) settleBackgroundTaskRecord(taskID string, record map[string]any) bool {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	settled := false
	walkAllItems(cd.getItems(), "", func(m *ycrdt.YMap, _ string) bool {
		if yMapString(m, keyType) != ItemTypeToolAction {
			return false
		}
		current := backgroundTaskRecord(m)
		if current == nil || current[keyTaskID] != taskID || current[keyStatus] != string(ops.TaskRunning) {
			return false
		}
		cd.doc.Transact(func(_ *ycrdt.Transaction) {
			switch dd := m.Get(keyDisplayData).(type) {
			case *ycrdt.YMap:
				dd.Set(keyBackgroundTask, convertToYcrdt(record))
			case ycrdt.Object:
				next := maps.Clone(dd)
				next[keyBackgroundTask] = convertToYcrdt(record)
				m.Set(keyDisplayData, next)
			}
		}, docInternalOrigin)
		settled = true
		return false
	})
	return settled
}

// settleOrphanedBackgroundTasks settles every background-task record in the
// document that reads running while its task does not, asking lookup for each
// task's state (ops.TaskState in production). Returns how many it settled. The
// registry is asked outside the document lock, and a record is replaced only if
// it still reads running when the answer arrives, so a final snapshot that lands
// in between wins.
func (w *ConversationWorker) settleOrphanedBackgroundTasks(lookup func(taskID string) ops.TaskSnapshot) int {
	count := 0
	for _, record := range w.doc.runningBackgroundTasks() {
		taskID, _ := record[keyTaskID].(string)
		snap := lookup(taskID)
		if snap.Found && snap.Status == ops.TaskRunning {
			continue
		}
		settled := maps.Clone(record)
		if snap.Found {
			// The registry still holds how it ended: record that, the same shape
			// the task's publisher writes.
			toolUseID, _ := record[keyToolUseID].(string)
			data, err := json.Marshal(BackgroundTaskSnapshot{TaskID: taskID, ToolUseID: toolUseID, TaskOutputState: snap.TaskOutputState})
			if err != nil || json.Unmarshal(data, &settled) != nil {
				continue
			}
		} else {
			// Gone with the server that ran it: the output the record holds is all
			// there is, and the end is the stop every task gets when Juggler quits.
			settled[keyStatus] = string(ops.TaskFailed)
			settled[keyStopped] = true
			settled[keyExitCode] = -1
		}
		if w.doc.settleBackgroundTaskRecord(taskID, settled) {
			count++
		}
	}
	return count
}
