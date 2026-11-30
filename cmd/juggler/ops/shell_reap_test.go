//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// escapeGroupPrefix returns a shell prefix that runs its argument in a NEW
// session (hence a new process group), so a child launched through it is not
// reaped by a SIGKILL aimed at the leader's process group. Linux ships setsid(1);
// macOS does not, but its perl has POSIX::setsid. Returns "" if neither exists.
func escapeGroupSleep(seconds string) string {
	if _, err := exec.LookPath("setsid"); err == nil {
		return "setsid sleep " + seconds
	}
	if _, err := exec.LookPath("perl"); err == nil {
		return "perl -e 'use POSIX; POSIX::setsid(); sleep " + seconds + "'"
	}
	return ""
}

// TestExecuteStreaming_TimeoutReturnsDespiteEscapedChild guards the fix for the
// unbounded-wait defect on the cancel/timeout branch. A command can spawn a
// grandchild that escapes its process group and inherits the output pipe's write
// end. On timeout, killProcessGroup only reaches the leader's group, so that
// grandchild survives and keeps the pipe open — which used to wedge `<-cmdDone`
// (cmd.Wait blocks until every pipe-fd holder exits) and `readerWG.Wait()` until
// the grandchild exited on its own, long past the deadline. The teardown must
// instead be bounded by killGrace + reapGrace and return promptly, well before
// the grandchild's own lifetime elapses.
func TestExecuteStreaming_TimeoutReturnsDespiteEscapedChild(t *testing.T) {
	requirePOSIXShell(t)
	// The escaped grandchild sleeps far longer than the test's own bound, so if
	// teardown ever waited on it the test would blow past the assertion below.
	escaped := escapeGroupSleep("15")
	if escaped == "" {
		t.Skip("no setsid/perl available to launch a group-escaping child")
	}

	dir := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(dir, nil))
	// Tiny teardown grace so the test measures boundedness, not the real 5s+7s.
	shellOps.killGrace = 50 * time.Millisecond
	shellOps.reapGrace = 300 * time.Millisecond

	// Leader is silent and outlives its 200ms timeout; before its own sleep it
	// launches the group-escaping grandchild, which inherits (and holds open) the
	// stdout pipe. The foreground `sleep 5` stays in the leader's group and is
	// reaped normally; only the escaped child lingers, and it must NOT gate return.
	command := escaped + " & sleep 5"

	out := make(chan ShellStreamChunk, 64)
	returned := make(chan ShellStreamChunk, 1)
	go func() {
		var last ShellStreamChunk
		for c := range out {
			if c.Done {
				last = c
			}
		}
		returned <- last
	}()

	start := time.Now()
	shellOps.ExecuteStreaming(context.Background(), "shell-reap", "", command, "", 200, out)
	elapsed := time.Since(start)

	// Bound: 200ms timeout + 50ms kill grace + 300ms reap grace + generous slack.
	// The pre-fix code returned only after the escaped `sleep 15` exited (~15s).
	if elapsed > 5*time.Second {
		t.Fatalf("ExecuteStreaming did not return promptly on timeout with an escaped child: took %v", elapsed)
	}

	done := <-returned
	if done.ShellID != "shell-reap" || !done.Done {
		t.Fatalf("expected a terminal Done chunk, got %+v", done)
	}
	if done.Error == "" {
		t.Fatalf("timed-out command must report an error, got clean completion: %+v", done)
	}
}

// outcomeRaceRuns is how many times the deadline-race tests run their command.
// Each run leaves both of the code's select arms ready, so the code picks one at
// random; a wrong arm escapes every run with probability 2^-outcomeRaceRuns.
const outcomeRaceRuns = 16

// holdOutcomeUntilBothReady is a beforeOutcome that returns only once the
// command's deadline has passed and the kill it caused has been reaped, so the
// deadline and the exit are both waiting when the outcome is read.
func holdOutcomeUntilBothReady(ctx context.Context, exited <-chan struct{}) {
	<-ctx.Done()
	<-exited
}

// TestExecuteStreaming_DeadlineThatKilledTheCommandIsReported: the command is
// built with its context, so os/exec kills it the moment the deadline passes,
// and its exit is often ready by the time the deadline is read — on a busy
// machine, nearly always. Which of the two the code sees first is a coin toss,
// and the outcome must not depend on it: a command the deadline killed timed
// out. (On Windows, where the kill is a job close that exits 0, the wrong arm
// reported "clean completion" under test-all.)
func TestExecuteStreaming_DeadlineThatKilledTheCommandIsReported(t *testing.T) {
	requirePOSIXShell(t)
	shellOps := NewShellOperations(NewPathScope(t.TempDir(), nil))
	shellOps.killGrace = 50 * time.Millisecond
	shellOps.reapGrace = 300 * time.Millisecond
	shellOps.beforeOutcome = holdOutcomeUntilBothReady
	for run := range outcomeRaceRuns {
		out := make(chan ShellStreamChunk, 64)
		go shellOps.ExecuteStreaming(context.Background(), "shell-race", "", "exec sleep 5", "", 200, out)
		var done ShellStreamChunk
		for c := range out {
			if c.Done {
				done = c
			}
		}
		if !done.Done || !strings.Contains(done.Error, "timeout") {
			t.Fatalf("run %d: a command its deadline killed ended %+v; want a timeout error", run, done)
		}
	}
}

// TestExecute_DeadlineThatKilledTheCommandIsReported is the foreground twin.
func TestExecute_DeadlineThatKilledTheCommandIsReported(t *testing.T) {
	requirePOSIXShell(t)
	shellOps := NewShellOperations(NewPathScope(t.TempDir(), nil))
	shellOps.reapGrace = 300 * time.Millisecond
	shellOps.beforeOutcome = holdOutcomeUntilBothReady
	for run := range outcomeRaceRuns {
		res, err := shellOps.execute(context.Background(), map[string]any{
			"command": "exec sleep 5",
			"timeout": float64(200),
		})
		if err == nil || !strings.Contains(err.Error(), "timeout") {
			t.Fatalf("run %d: a command its deadline killed returned %v, %v; want a timeout error", run, res, err)
		}
	}
}

// TestExecute_TimeoutReturnsDespiteEscapedChild is the foreground twin of the
// test above, and the promise matters more here: this is the path a user is
// waiting on when they press Escape, and the handler goroutine serving them is
// what a wedged teardown holds. The mechanism is the same — cmd.Stdout is a
// cappedBuffer rather than an *os.File, so os/exec's copier and cmd.Wait() stay
// blocked until every holder of the internal pipe has gone, and a grandchild
// that escaped the process group is not reached by the kill.
func TestExecute_TimeoutReturnsDespiteEscapedChild(t *testing.T) {
	requirePOSIXShell(t)
	escaped := escapeGroupSleep("15")
	if escaped == "" {
		t.Skip("no setsid/perl available to launch a group-escaping child")
	}

	dir := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(dir, nil))
	// Tiny grace so the test measures boundedness, not the real 7s.
	shellOps.reapGrace = 300 * time.Millisecond

	start := time.Now()
	_, err := shellOps.execute(context.Background(), map[string]any{
		"command": escaped + " & sleep 5",
		"timeout": float64(200),
	})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("a command killed by its deadline must report an error, not a clean result")
	}
	// Bound: 200ms timeout + 300ms reap grace + generous slack. Unbounded, this
	// returned only once the escaped `sleep 15` had gone.
	if elapsed > 5*time.Second {
		t.Fatalf("execute did not return promptly on timeout with an escaped child: took %v", elapsed)
	}
}

// firedDeadline is a parent context whose deadline passes when the test fires
// it, not on a clock. A command's own context derives from it, so the command
// reads that as its deadline passing — at a moment chosen by the command's
// progress rather than by a guess at how long the machine takes to get there.
type firedDeadline struct {
	context.Context // Background, for Value
	done            chan struct{}
}

func newFiredDeadline() *firedDeadline {
	return &firedDeadline{Context: context.Background(), done: make(chan struct{})}
}

func (d *firedDeadline) fire()                       { close(d.done) }
func (d *firedDeadline) Done() <-chan struct{}       { return d.done }
func (d *firedDeadline) Deadline() (time.Time, bool) { return time.Time{}, false }
func (d *firedDeadline) Err() error {
	select {
	case <-d.done:
		return context.DeadlineExceeded
	default:
		return nil
	}
}

// escapedPythonChild is a Python program that starts a child holding its
// stdout and exits at once. The child writes "up" when it is running, sleeps
// far longer than any teardown should take, then writes "done". It starts a
// session of its own, so on Unix the kill aimed at the program's process group
// misses it; on Windows the program is gone before the deadline, so a kill that
// walks the tree down from it finds nothing to walk.
const escapedPythonChild = `import subprocess, sys
child = "import pathlib, time\npathlib.Path('up').write_text('up')\ntime.sleep(30)\npathlib.Path('done').write_text('done')\n"
subprocess.Popen([sys.executable, "-c", child], stdout=sys.stdout, stderr=sys.stderr, start_new_session=True)
`

// TestExecutePython_TimeoutReturnsDespiteEscapedChild is the Python twin of the
// tests above. Python's output is a cappedBuffer too, so cmd.Wait() waits on
// every holder of the pipe, and a child still holding it would keep the call
// waiting past its deadline for as long as the child cared to live. The call
// must instead end with its timeout, and without waiting on the child.
func TestExecutePython_TimeoutReturnsDespiteEscapedChild(t *testing.T) {
	requirePython(t)
	dir := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(dir, nil))
	shellOps.reapGrace = 300 * time.Millisecond // measure boundedness, not the real 7s

	deadline := newFiredDeadline()
	type result struct {
		res any
		err error
	}
	returned := make(chan result, 1)
	go func() {
		res, err := shellOps.execute(deadline, map[string]any{"code": escapedPythonChild, "timeout": float64(60000)})
		returned <- result{res, err}
	}()

	// The deadline falls once the child is up and holding the pipe, never
	// before: a deadline that took the program before it started the child
	// would leave nothing to escape, and prove nothing.
	up := filepath.Join(dir, "up")
	waitUntil := time.After(stopBudget)
	for {
		if _, err := os.Stat(up); err == nil {
			break
		}
		select {
		case r := <-returned:
			t.Fatalf("python returned %v, %v before its child was up", r.res, r.err)
		case <-waitUntil:
			t.Fatalf("the child never wrote %s", up)
		case <-time.After(10 * time.Millisecond):
		}
	}
	deadline.fire()

	r := <-returned
	if _, err := os.Stat(filepath.Join(dir, "done")); err == nil {
		t.Fatalf("python returned only after its escaped child had finished: it waited on the child, past its deadline (returned %v, %v)", r.res, r.err)
	}
	if r.err == nil || !strings.Contains(r.err.Error(), "python timeout") {
		t.Fatalf("python killed by its deadline returned %v, %v; want a python timeout error", r.res, r.err)
	}
}
