//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !windows

package ops

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A stopped command's children are the command too. These children write
// nowhere near the output pipe — a dev server logging to a file, a daemon — so
// nothing holds cmd.Wait once the shell is gone, the shell is reaped at once,
// and every escalation that waits for the shell to linger has nothing to do.
// What reaches them is the context's own cancel, which has to take the group.
//
// catcher traps SIGTERM and leaves a mark, so it shows whether the stop was a
// signal it could answer; ignorer ignores SIGTERM, so it shows whether the stop
// still ends what will not answer one. Each publishes its pid only once its trap
// is set, so a test that stops the command after reading both pids never stops
// a child before it is ready to show anything.
const (
	catcherScript = `sh -c 'trap "echo caught > caught; exit 0" TERM; echo $$ > catcher.tmp; mv catcher.tmp catcher.pid; while :; do sleep 0.1; done' >/dev/null 2>&1 &`
	ignorerScript = `sh -c 'trap "" TERM; echo $$ > ignorer.tmp; mv ignorer.tmp ignorer.pid; exec sleep 300' >/dev/null 2>&1 &`
)

// processGone reports whether pid names no process (or only a zombie, which
// kill(pid, 0) would still find: a zombie runs nothing).
func processGone(pid int) bool {
	if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
		return true
	}
	stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	// "pid (comm) S ...": the state follows the last ')'.
	s := string(stat)
	if i := strings.LastIndexByte(s, ')'); i >= 0 && i+2 < len(s) {
		return s[i+2] == 'Z'
	}
	return false
}

// awaitFile waits until name exists in dir, or fails with why it was owed.
func awaitFile(t *testing.T, dir, name, owed string) {
	t.Helper()
	deadline := time.After(stopBudget)
	for {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("%s (no %s after %v)", owed, name, stopBudget)
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// readPid reads the pid a command wrote to dir/name, and makes sure a process
// the test failed to stop does not outlive it.
func readPid(t *testing.T, dir, name string) int {
	t.Helper()
	awaitFile(t, dir, name, "the command never recorded its child's pid")
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		t.Fatalf("%s holds %q, not a pid", name, raw)
	}
	t.Cleanup(func() {
		if !processGone(pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return pid
}

// awaitGone waits until pid has ended, or fails with why it was owed.
func awaitGone(t *testing.T, pid int, owed string) {
	t.Helper()
	deadline := time.After(stopBudget)
	for !processGone(pid) {
		select {
		case <-deadline:
			t.Fatalf("%s (pid %d still running after %v)", owed, pid, stopBudget)
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// TestKilledBackgroundTaskTakesChildrenOffThePipe is the user's Stop on a
// background task whose children do not hold its output.
func TestKilledBackgroundTaskTakesChildrenOffThePipe(t *testing.T) {
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	res, err := shellOps.startBackground(map[string]any{
		"command": catcherScript + " " + ignorerScript + " wait",
	})
	if err != nil {
		t.Fatalf("startBackground failed: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	if id == "" {
		t.Fatalf("startBackground returned no task_id: %+v", res)
	}
	t.Cleanup(func() { KillTask(id) })
	readPid(t, root, "catcher.pid")
	ignorer := readPid(t, root, "ignorer.pid")

	if !KillTask(id) {
		t.Fatalf("KillTask did not stop a running task")
	}
	waitForNotRunning(t, id, stopBudget)

	awaitFile(t, root, "caught", "a child of the stopped task was never sent a SIGTERM it could answer")
	awaitGone(t, ignorer, "a child of the stopped task that ignores SIGTERM outlived the stop")
}

// TestStopBeforeTheRegistryHoldsTheCommandSignalsItsChildren is the user's Stop
// landing after the command has started but before its spawner has handed it to
// the registry, which then holds no command to signal. The spawner, told that a
// stop came first, owes the children the same polite SIGTERM a stop gives.
func TestStopBeforeTheRegistryHoldsTheCommandSignalsItsChildren(t *testing.T) {
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	release := make(chan struct{})
	var releaseOnce sync.Once
	letSpawnerOn := func() { releaseOnce.Do(func() { close(release) }) }
	shellOps.afterStart = func() { <-release }
	t.Cleanup(letSpawnerOn)

	res, err := shellOps.startBackground(map[string]any{
		"command": catcherScript + " " + ignorerScript + " wait",
	})
	if err != nil {
		t.Fatalf("startBackground failed: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	if id == "" {
		t.Fatalf("startBackground returned no task_id: %+v", res)
	}
	t.Cleanup(func() { KillTask(id) })
	readPid(t, root, "catcher.pid")
	ignorer := readPid(t, root, "ignorer.pid")

	if !KillTask(id) {
		t.Fatalf("KillTask did not stop a running task")
	}
	letSpawnerOn()

	awaitFile(t, root, "caught", "a child of a task stopped before the registry held it was never sent a SIGTERM it could answer")
	awaitGone(t, ignorer, "a child of a task stopped before the registry held it that ignores SIGTERM outlived the stop")
}

// TestCancelledStreamingCommandSignalsItsChildren is the streaming path's
// cancel, whose polite SIGTERM has to reach more than a shell that is already
// gone.
func TestCancelledStreamingCommandSignalsItsChildren(t *testing.T) {
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	out := make(chan ShellStreamChunk, 64)
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		for range out { //nolint:revive // draining is the point
		}
	}()
	go shellOps.ExecuteStreaming(ctx, "shell-cancel-children", "", catcherScript+" wait", "", 60000, out)
	readPid(t, root, "catcher.pid")
	cancel()
	<-drained

	awaitFile(t, root, "caught", "a child of the cancelled command was never sent a SIGTERM it could answer")
}

// startUncancellableTree starts catcher and ignorer under a shell that waits on
// them, in a process group of its own, with no context: os/exec's cancel never
// runs, so nothing signals the group unless the stop under test does. That is
// the race the stops lose on a loaded machine made certain — the polite SIGTERM
// to the shell ends it, its spawner reaps it, and only then would the context's
// group SIGTERM have run, which a reaped leader turns away. Returns the task as a
// stop holds it, the channel closed once it is reaped, and the ignorer's pid.
func startUncancellableTree(t *testing.T, root string) (stoppingTask, chan struct{}, int) {
	t.Helper()
	cmd := exec.Command("sh", "-c", catcherScript+" "+ignorerScript+" wait")
	cmd.Dir = root
	setProcGroup(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	reaped := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(reaped)
	}()
	t.Cleanup(func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-reaped
	})
	readPid(t, root, "catcher.pid")
	return stoppingTask{cmd: cmd, reaped: reaped}, reaped, readPid(t, root, "ignorer.pid")
}

// TestStopReachesTheGroupWhenTheShellIsReapedFirst is a user's Stop on a
// background task (the registry's signalShellStop) when the context's cancel
// never reaches the group. The stop itself has to: the children get a SIGTERM
// they can answer, and what ignores it is taken once the grace is up.
func TestStopReachesTheGroupWhenTheShellIsReapedFirst(t *testing.T) {
	root := t.TempDir()
	task, reaped, ignorer := startUncancellableTree(t, root)
	shell := &BackgroundShell{ID: "bg-uncancellable", cmd: task.cmd, reaped: reaped, cancel: func() {}}

	if signalShellStop(shell) == nil {
		t.Fatalf("signalShellStop returned no task for a running command")
	}

	awaitFile(t, root, "caught", "a child of the stopped task was never sent a SIGTERM it could answer")
	awaitGone(t, ignorer, "a child of the stopped task that ignores SIGTERM outlived the stop")
}

// TestStreamingStopReachesTheGroupWhenTheShellIsReapedFirst is the same for a
// streaming command's cancel (termThenKillTree).
func TestStreamingStopReachesTheGroupWhenTheShellIsReapedFirst(t *testing.T) {
	root := t.TempDir()
	task, _, ignorer := startUncancellableTree(t, root)

	termThenKillTree.apply(context.Background(), task, 200*time.Millisecond)

	awaitFile(t, root, "caught", "a child of the cancelled command was never sent a SIGTERM it could answer")
	awaitGone(t, ignorer, "a child of the cancelled command that ignores SIGTERM outlived the cancel")
}
