//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

// waitForProcess polls the inventory until want reports true for the project's
// listing, failing the test at the deadline with what was listed instead.
func waitForProcess(t *testing.T, root string, want func([]ProcessInfo) bool) []ProcessInfo {
	t.Helper()
	stop := time.After(5 * time.Second)
	for {
		list := ListProcesses(root)
		if want(list) {
			return list
		}
		select {
		case <-stop:
			t.Fatalf("timed out waiting on the process inventory; listed %+v", list)
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func hasProcess(id string) func([]ProcessInfo) bool {
	return func(list []ProcessInfo) bool {
		for _, p := range list {
			if p.ID == id {
				return true
			}
		}
		return false
	}
}

func hasNoProcess(id string) func([]ProcessInfo) bool {
	return func(list []ProcessInfo) bool { return !hasProcess(id)(list) }
}

func findProcess(list []ProcessInfo, kind string) (ProcessInfo, bool) {
	for _, p := range list {
		if p.Kind == kind {
			return p, true
		}
	}
	return ProcessInfo{}, false
}

// A background task is listed, with the conversation, thread and tool call that
// started it, for exactly as long as its process runs; a stop through the
// inventory ends it.
func TestProcessInventory_BackgroundListedUntilStopped(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	res, err := NewShellOperations(NewPathScope(root, nil)).startBackground(map[string]any{
		"command": "sleep 30", "convId": "conv-a", "threadId": "thread-a", "toolUseId": "call_1",
	})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(id)

	list := waitForProcess(t, root, hasProcess(id))
	p := list[0]
	if p.Kind != ProcessBackground || p.Command != "sleep 30" || p.ConvID != "conv-a" ||
		p.ThreadID != "thread-a" || p.ToolUseID != "call_1" || p.StartedAt == 0 {
		t.Fatalf("background entry carries the wrong identity: %+v", p)
	}

	if !StopProcess(root, id) {
		t.Fatal("StopProcess refused a running background task")
	}
	waitForProcess(t, root, hasNoProcess(id))
	if state := TaskState(id); state.Error != "Killed by user" {
		t.Fatalf("a stop from the inventory should read as a user kill, got %+v", state.TaskOutputState)
	}
}

// The inventory is per project: another project neither lists nor stops it.
func TestProcessInventory_ScopedToProject(t *testing.T) {
	requirePOSIXShell(t)
	root, other := t.TempDir(), t.TempDir()
	res, err := NewShellOperations(NewPathScope(root, nil)).startBackground(map[string]any{"command": "sleep 30"})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(id)
	waitForProcess(t, root, hasProcess(id))

	if hasProcess(id)(ListProcesses(other)) {
		t.Fatal("another project's listing shows this project's task")
	}
	if StopProcess(other, id) {
		t.Fatal("another project stopped this project's task")
	}
}

// A workspace's processes belong to the project it was made from.
func TestProcessInventory_WorkspaceListedUnderItsProject(t *testing.T) {
	requirePOSIXShell(t)
	project, tree := t.TempDir(), t.TempDir()
	scope := NewPathScope(tree, nil).WithProjectRoot(project)
	res, err := NewShellOperations(scope).startBackground(map[string]any{"command": "sleep 30"})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(id)
	waitForProcess(t, project, hasProcess(id))
}

// A foreground streaming command is listed while it runs and can be stopped from
// the inventory, which ends the stream with a user-kill verdict.
func TestProcessInventory_ForegroundStreamingListedAndStoppable(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	out := make(chan ShellStreamChunk, 64)
	owner := ProcessOwner{ConvID: "conv-b", ThreadID: "thread-b", ToolUseID: "call_2"}
	go NewShellOperations(NewPathScope(root, nil)).ExecuteStreamingFor(
		context.Background(), owner, "shell-inv", "sleep 30", "", 60000, out)

	list := waitForProcess(t, root, func(l []ProcessInfo) bool { _, ok := findProcess(l, ProcessForeground); return ok })
	p, _ := findProcess(list, ProcessForeground)
	if p.ID != "shell-inv" || p.Command != "sleep 30" || p.ConvID != "conv-b" ||
		p.ThreadID != "thread-b" || p.ToolUseID != "call_2" {
		t.Fatalf("foreground entry carries the wrong identity: %+v", p)
	}

	if !StopProcess(root, p.ID) {
		t.Fatal("StopProcess refused a running foreground command")
	}
	var last ShellStreamChunk
	deadline := time.After(10 * time.Second)
	for done := false; !done; {
		select {
		case chunk, ok := <-out:
			if !ok {
				done = true
				break
			}
			last = chunk
		case <-deadline:
			t.Fatal("the stream did not end after a stop")
		}
	}
	if !last.Done || last.Error != "Killed by user" || last.Cancelled {
		t.Fatalf("expected a done chunk reading as a user kill, got %+v", last)
	}
	waitForProcess(t, root, hasNoProcess(p.ID))
}

// drainStream reads a streaming command's chunks until its channel closes,
// returning the last one.
func drainStream(t *testing.T, out <-chan ShellStreamChunk) ShellStreamChunk {
	t.Helper()
	var last ShellStreamChunk
	deadline := time.After(10 * time.Second)
	for {
		select {
		case chunk, ok := <-out:
			if !ok {
				return last
			}
			last = chunk
		case <-deadline:
			t.Fatal("the stream did not end")
		}
	}
}

// A cancelled tool call's streaming command is ended by StopToolCommand, and its
// done chunk says it was cancelled — not a user kill — so the engine settles the
// call as cancelled. The call's background task is left running, and nothing is
// held: a later command under the same owner runs to its end.
func TestProcessInventory_StopToolCommandCancelsStreaming(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	owner := ProcessOwner{ConvID: "conv-tc", ThreadID: "", ToolUseID: "call_tc"}

	if StopToolCommand(root, owner) {
		t.Fatal("StopToolCommand reported a stop with nothing running")
	}

	res, err := shellOps.startBackground(map[string]any{
		"command": "sleep 30", "convId": owner.ConvID, "threadId": owner.ThreadID, "toolUseId": owner.ToolUseID,
	})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	bgID, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(bgID)
	// startBackground returns before the task is listed; wait until it is, so the
	// check after the stop compares against a task known to have been running.
	waitForProcess(t, root, hasProcess(bgID))

	out := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), owner, "shell-tc", "sleep 30", "", 60000, out)
	waitForProcess(t, root, hasProcess("shell-tc"))

	if !StopToolCommand(root, owner) {
		t.Fatal("StopToolCommand refused the call's running command")
	}
	if last := drainStream(t, out); !last.Done || !last.Cancelled || last.Error == "Killed by user" {
		t.Fatalf("expected a done chunk reading as cancelled, got %+v", last)
	}
	waitForProcess(t, root, hasNoProcess("shell-tc"))
	// Its state, not just its listing: a task that ended for a reason of its own
	// reports that reason here instead of reading as one StopToolCommand ended.
	if s := TaskState(bgID); !hasProcess(bgID)(ListProcesses(root)) || s.Status != TaskRunning {
		t.Fatalf("the call's background task is no longer running after StopToolCommand: %+v", s)
	}

	later := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), owner, "shell-tc-2", "echo ran", "", 60000, later)
	if last := drainStream(t, later); !last.Done || last.Cancelled || last.Error != "" || last.ExitCode != 0 {
		t.Fatalf("a later command under the same owner should run to its end, got %+v", last)
	}
}

// A stop asked for by the tool call, before its command has started, is not
// lost: the command is stopped the moment it is listed. The call is shown
// running before its process exists, so this is the order a quick Stop takes.
func TestProcessInventory_StopByOwnerBeforeStart(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	owner := ProcessOwner{ConvID: "conv-e", ThreadID: "thread-e", ToolUseID: "usershell_e"}

	res, err := shellOps.Execute(context.Background(), "stopProcess", map[string]any{
		"convId": owner.ConvID, "threadId": owner.ThreadID, "toolUseId": owner.ToolUseID,
	})
	if err != nil {
		t.Fatalf("stopProcess by tool call: %v", err)
	}
	if got := res.(map[string]any); got["stopped"] != false || got["pending"] != true {
		t.Fatalf("a stop before the start should be held, not done: %+v", got)
	}

	// Another project's command with the same owner is not the one asked about.
	otherRoot := t.TempDir()
	otherOut := make(chan ShellStreamChunk, 64)
	go NewShellOperations(NewPathScope(otherRoot, nil)).ExecuteStreamingFor(
		context.Background(), owner, "shell-early-other", "sleep 30", "", 60000, otherOut)
	waitForProcess(t, otherRoot, hasProcess("shell-early-other"))
	defer StopProcess(otherRoot, "shell-early-other")

	out := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), owner, "shell-early", "sleep 30", "", 60000, out)
	var last ShellStreamChunk
	deadline := time.After(10 * time.Second)
	for done := false; !done; {
		select {
		case chunk, ok := <-out:
			if !ok {
				done = true
				break
			}
			last = chunk
		case <-deadline:
			t.Fatal("a stop asked for before the start never ended the command")
		}
	}
	if !last.Done || last.Error != "Killed by user" {
		t.Fatalf("expected a done chunk reading as a user kill, got %+v", last)
	}
	if !hasProcess("shell-early-other")(ListProcesses(otherRoot)) {
		t.Fatal("a held stop reached another project's command")
	}

	// Held once: the next command for the same call runs.
	again := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), owner, "shell-again", "sleep 30", "", 60000, again)
	waitForProcess(t, root, hasProcess("shell-again"))
	StopProcess(root, "shell-again")
}

// A tool call runs one foreground command at a time. When the call is run again
// while its earlier command is still going — an engine reloaded mid-command
// re-runs the calls it was running — the earlier command is stopped, so the two
// never run side by side.
func TestProcessInventory_RerunSupersedesForeground(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	owner := ProcessOwner{ConvID: "conv-f", ThreadID: "thread-f", ToolUseID: "call_f"}

	first := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), owner, "shell-first", "sleep 30", "", 60000, first)
	waitForProcess(t, root, hasProcess("shell-first"))

	// Another conversation's call with the same tool-use id is not a re-run.
	stranger := ProcessOwner{ConvID: "conv-g", ThreadID: "thread-f", ToolUseID: "call_f"}
	strangerOut := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), stranger, "shell-stranger", "sleep 30", "", 60000, strangerOut)
	waitForProcess(t, root, hasProcess("shell-stranger"))
	defer StopProcess(root, "shell-stranger")

	second := make(chan ShellStreamChunk, 64)
	go shellOps.ExecuteStreamingFor(context.Background(), owner, "shell-second", "sleep 30", "", 60000, second)
	defer StopProcess(root, "shell-second")

	var last ShellStreamChunk
	deadline := time.After(10 * time.Second)
	for done := false; !done; {
		select {
		case chunk, ok := <-first:
			if !ok {
				done = true
				break
			}
			last = chunk
		case <-deadline:
			t.Fatalf("the earlier run kept going beside its re-run; listed %+v", ListProcesses(root))
		}
	}
	if !last.Done {
		t.Fatalf("expected the earlier run to end with a done chunk, got %+v", last)
	}
	list := waitForProcess(t, root, hasNoProcess("shell-first"))
	if !hasProcess("shell-second")(list) || !hasProcess("shell-stranger")(list) {
		t.Fatalf("the re-run, or another conversation's call, was stopped too: %+v", list)
	}
}

// Which run of a tool call is the re-run is decided by the order the runs were
// asked for, not the order they were listed. Starting a process can take
// hundreds of milliseconds on Windows, so a run cancelled and re-run at once
// can see its re-run listed first; listed late, it must not take the re-run
// for its own earlier run and stop it. It is the stale one, and it is stopped.
func TestProcessInventory_LateEarlierRunDoesNotStopItsRerun(t *testing.T) {
	root := t.TempDir()
	scope := NewPathScope(root, nil)
	owner := ProcessOwner{ConvID: "conv-late", ThreadID: "", ToolUseID: "call_late"}

	asked := WithRunOrder(context.Background())
	reasked := WithRunOrder(context.Background())

	var rerunStopped, earlierStopped atomic.Bool
	untrackRerun := trackProcess("shell-rerun", ProcessForeground, "sleep 30", scope, root, owner,
		runOrderFrom(reasked), func() { rerunStopped.Store(true) })
	defer untrackRerun()
	untrackEarlier := trackProcess("shell-earlier", ProcessForeground, "sleep 30", scope, root, owner,
		runOrderFrom(asked), func() { earlierStopped.Store(true) })
	defer untrackEarlier()

	if rerunStopped.Load() {
		t.Fatal("the earlier run, listed late, stopped its re-run")
	}
	if !earlierStopped.Load() {
		t.Fatal("the earlier run, listed after its re-run, was left running beside it")
	}
}

// A stop asked for by the tool call reaches every process it has listed, not
// just the first found.
func TestProcessInventory_StopByOwnerStopsAll(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	params := map[string]any{"command": "sleep 30", "convId": "conv-h", "threadId": "thread-h", "toolUseId": "call_h"}
	var ids []string
	for range 2 {
		res, err := shellOps.startBackground(params)
		if err != nil {
			t.Fatalf("startBackground: %v", err)
		}
		id, _ := res.(map[string]any)["task_id"].(string)
		defer KillTask(id)
		waitForProcess(t, root, hasProcess(id))
		ids = append(ids, id)
	}

	stopped, held := StopOwnedProcess(root, ProcessOwner{ConvID: "conv-h", ThreadID: "thread-h", ToolUseID: "call_h"})
	if !stopped || held {
		t.Fatalf("expected the call's processes stopped now, got stopped=%v held=%v", stopped, held)
	}
	for _, id := range ids {
		waitForProcess(t, root, hasNoProcess(id))
	}
}

// The one-shot execute op is listed too, and a stop ends the call.
func TestProcessInventory_ExecuteListedAndStoppable(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	errCh := make(chan error, 1)
	go func() {
		_, err := NewShellOperations(NewPathScope(root, nil)).execute(context.Background(), map[string]any{
			"command": "sleep 30", "convId": "conv-c", "toolUseId": "call_3", "timeout": float64(60000),
		})
		errCh <- err
	}()

	list := waitForProcess(t, root, func(l []ProcessInfo) bool { _, ok := findProcess(l, ProcessForeground); return ok })
	p, _ := findProcess(list, ProcessForeground)
	if p.ConvID != "conv-c" || p.ToolUseID != "call_3" {
		t.Fatalf("execute entry carries the wrong identity: %+v", p)
	}
	if !StopProcess(root, p.ID) {
		t.Fatal("StopProcess refused a running execute")
	}
	select {
	case err := <-errCh:
		if err == nil || err.Error() != killedByUser {
			t.Fatalf("expected the stopped execute to report a user kill, got %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("execute did not return after a stop")
	}
	waitForProcess(t, root, hasNoProcess(p.ID))
}

// Python code run through execute is listed as python.
func TestProcessInventory_PythonListed(t *testing.T) {
	requirePython(t)
	root := t.TempDir()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = NewShellOperations(NewPathScope(root, nil)).execute(context.Background(), map[string]any{
			"code": "import time; time.sleep(30)", "convId": "conv-d", "timeout": float64(60000),
		})
	}()
	list := waitForProcess(t, root, func(l []ProcessInfo) bool { _, ok := findProcess(l, ProcessPython); return ok })
	p, _ := findProcess(list, ProcessPython)
	if !StopProcess(root, p.ID) {
		t.Fatal("StopProcess refused running python")
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("python did not return after a stop")
	}
}

// The shell ops list and stop through the inventory, within the caller's project.
func TestProcessInventory_ShellOps(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	res, err := shellOps.Execute(context.Background(), "startBackground", map[string]any{"command": "sleep 30"})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(id)
	waitForProcess(t, root, hasProcess(id))

	listed, err := shellOps.Execute(context.Background(), "listProcesses", nil)
	if err != nil {
		t.Fatalf("listProcesses: %v", err)
	}
	if procs, _ := listed.(map[string]any)["processes"].([]ProcessInfo); !hasProcess(id)(procs) {
		t.Fatalf("listProcesses did not list the task: %+v", listed)
	}

	other := NewShellOperations(NewPathScope(t.TempDir(), nil))
	if res, _ := other.Execute(context.Background(), "stopProcess", map[string]any{"id": id}); res.(map[string]any)["stopped"] != false {
		t.Fatalf("another project's stopProcess reached this task: %+v", res)
	}
	if res, _ := shellOps.Execute(context.Background(), "stopProcess", map[string]any{"id": id}); res.(map[string]any)["stopped"] != true {
		t.Fatalf("stopProcess did not stop the task: %+v", res)
	}
	waitForProcess(t, root, hasNoProcess(id))
}

// Every change to the table is announced, with the project it happened in.
func TestProcessInventory_AnnouncesChanges(t *testing.T) {
	requirePOSIXShell(t)
	root := t.TempDir()
	changed := make(chan string, 16)
	remove := OnProcessesChanged(func(projectRoot string) {
		if sameProject(projectRoot, root) {
			changed <- projectRoot
		}
	})
	defer remove()

	res, err := NewShellOperations(NewPathScope(root, nil)).startBackground(map[string]any{"command": "sleep 30"})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(id)

	// Each wait is bounded by the test's own deadline, not a span of its own:
	// how soon a stopped task's exit lands is the machine's, and a missing
	// announcement hangs here with the test named.
	<-changed // start
	if !StopProcess(root, id) {
		t.Fatal("StopProcess found no running task to stop")
	}
	<-changed // exit
}
