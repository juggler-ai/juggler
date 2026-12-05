//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"fmt"
	"os/exec"
	"syscall"
	"time"
)

// runContained is the one lifecycle every shell and python command goes
// through, from start to a verdict: start the command with its whole tree
// contained, wait for it on a goroutine of its own, take the tree when the
// command's context ends first, bound the wait for that to land, and say how it
// ended. The callers — execute, executePythonCode, startBackground and
// ExecuteStreamingFor — each build their command, its output sink and the
// inventory entry before calling it, and turn the outcome into their own report.
//
// Why the wait after a kill is bounded: a command's output is a pipe os/exec
// copies from (cmd.Stdout is never an *os.File here), so cmd.Wait() returns
// only once every holder of the pipe's write end has gone. Something that
// survived the kill — a grandchild that left the process group (setsid, a
// double fork), or that a kill aimed at a leader already gone could not reach —
// would otherwise hold the caller long past its deadline, for as long as it
// cared to live. So the wait is capped by the reap grace, and spec.abandon
// releases whatever the reader is blocked on. cmd.Wait() keeps its own
// goroutine and its channel is buffered, so nothing leaks.
func (ops *ShellOperations) runContained(spec runSpec) runOutcome {
	cmd, ctx := spec.cmd, spec.ctx
	outcome := runOutcome{timeout: spec.timeout}

	if err := startContained(cmd); err != nil {
		// Starting counts against the deadline, and a start slow enough to
		// outlast it (a loaded Windows machine) ends with Start refusing the
		// expired context: the command timed out, not failed to start. A start
		// refused because the command was stopped first is that stop.
		outcome.kind = ops.endedBy(spec, runStartFailed)
		outcome.cause = err
		return outcome
	}
	ops.started()

	reaped := spec.reaped
	if reaped == nil {
		reaped = make(chan struct{})
	}
	task := stoppingTask{cmd: cmd, reaped: reaped}
	if spec.onStart != nil {
		spec.onStart(task)
	}

	done := make(chan error, 1)
	exited := make(chan struct{}) // closes once done holds the exit
	go func() {
		err := cmd.Wait()
		releaseContainment(cmd)
		close(reaped) // from here the pid may name something else
		if spec.onReaped != nil {
			spec.onReaped()
		}
		done <- err
		close(exited)
	}()

	if ops.beforeOutcome != nil {
		ops.beforeOutcome(ctx, exited)
	}

	// The command is built with ctx, so os/exec kills it the moment ctx ends,
	// and its exit is often ready by the time ctx's end is read: which arm the
	// select takes is then chance. An exit that failed while ctx was over is
	// ctx's doing (on Windows the wait error is ctx.Err() itself, a tree closed
	// with its job exiting 0), and is reported as the timeout or cancel it was.
	// An exit that came first and is not ctx's doing is the command's own.
	var waitErr error
	exitedFirst := false
	select {
	case <-ctx.Done():
	case waitErr = <-done:
		exitedFirst = true
	}
	if exitedFirst && (waitErr == nil || ctx.Err() == nil) {
		outcome.kind = runExited
		if waitErr != nil {
			code, ok := exitCodeOf(waitErr)
			if !ok {
				outcome.kind, outcome.cause = runWaitFailed, waitErr
				return outcome
			}
			outcome.exitCode = code
		}
		return outcome
	}

	if !exitedFirst {
		spec.kill.apply(ctx, task, ops.killGraceOrDefault())
		select {
		case <-done:
		case <-time.After(ops.reapGraceOrDefault()):
			if spec.abandon != nil {
				spec.abandon()
			}
		}
	}
	outcome.kind = ops.endedBy(spec, runCancelled)
	return outcome
}

// endedBy says which of the context's ends stopped the command: a stop the user
// asked for, its deadline, or its caller going away. otherwise is the verdict
// when the context had not ended at all, which only a start can see.
func (ops *ShellOperations) endedBy(spec runSpec, otherwise runKind) runKind {
	switch {
	case spec.stopper != nil && spec.stopper.requested():
		return runKilledByUser
	case spec.ctx.Err() == context.DeadlineExceeded:
		return runTimedOut
	case spec.ctx.Err() == context.Canceled:
		return runCancelled
	}
	return otherwise
}

// runSpec is a built, unstarted command and what runContained needs to know
// about it. Only cmd, ctx and kill are required.
type runSpec struct {
	cmd *exec.Cmd
	// ctx is the context cmd was built with: its end is the command's end.
	ctx context.Context
	// timeout is the deadline ctx carries, for the message that names it.
	timeout time.Duration
	kill    killPolicy
	// stopper, when the user can stop the command from the process inventory,
	// is how a stop is told apart from a cancel.
	stopper *userStop
	// reaped, when the caller has already handed it out, is closed the moment
	// cmd.Wait returns (see stoppingTask). runContained makes one when nil.
	reaped chan struct{}

	// onStart runs on the calling goroutine once the command has started and
	// before anything waits on it, with the handle a later kill must go through.
	onStart func(task stoppingTask)
	// onReaped runs on the wait goroutine once cmd.Wait has returned, before the
	// exit is handed over: the last writer to the output sink has gone, so it
	// is where the sink is closed.
	onReaped func()
	// abandon runs when the reap grace expires with the command still unreaped,
	// to unblock whatever is reading the output it will never finish writing.
	abandon func()
}

// killPolicy is what runContained does to a command whose context ended before
// it exited.
type killPolicy int

const (
	// killTreeAtOnce takes the whole tree the moment the context ends. A
	// one-shot op's caller is waiting, and has nothing to say goodbye to.
	killTreeAtOnce killPolicy = iota
	// killTreeOnDeadline takes the tree when the deadline ends the command, and
	// leaves a cancel to whoever cancelled: a background task is stopped by the
	// registry's kill op, which takes the group after killEscalationGrace.
	killTreeOnDeadline
	// termThenKillTree sends the leader SIGTERM, so a command can clean up, and
	// takes the tree after the kill grace unless it has been reaped by then. On
	// Unix the context's cancel has already sent the whole group SIGTERM
	// (takeGroupOnCancel), and takes what outlives a reaped leader.
	termThenKillTree
)

func (p killPolicy) apply(ctx context.Context, task stoppingTask, grace time.Duration) {
	switch p {
	case killTreeAtOnce:
		task.forceKillGroup()
	case killTreeOnDeadline:
		if ctx.Err() == context.DeadlineExceeded {
			task.forceKillGroup()
		}
	case termThenKillTree:
		if task.cmd.Process != nil {
			_ = task.cmd.Process.Signal(syscall.SIGTERM)
			time.AfterFunc(grace, task.forceKillGroup)
		}
	}
}

// runKind is how a command ended.
type runKind int

const (
	runExited       runKind = iota // it exited on its own; exitCode is its status
	runStartFailed                 // it never started; cause says why
	runTimedOut                    // its deadline ended it
	runCancelled                   // its caller went away
	runKilledByUser                // the user stopped it from the process inventory
	runWaitFailed                  // waiting on it failed with no exit status; cause says why
)

// runOutcome is runContained's verdict.
type runOutcome struct {
	kind     runKind
	exitCode int
	cause    error
	timeout  time.Duration
}

// err is the outcome as the error a caller reports, naming the thing that ran
// by noun ("command", "python"); nil for a command that exited, whatever its
// status. A timeout and a cancel are still the context's end to errors.Is.
func (o runOutcome) err(noun string) error {
	switch o.kind {
	case runStartFailed:
		return fmt.Errorf("%s start failed: %w", noun, o.cause)
	case runTimedOut:
		return contextEnd{fmt.Sprintf("%s timeout (exceeded %v)", noun, o.timeout), context.DeadlineExceeded}
	case runCancelled:
		return contextEnd{noun + " cancelled", context.Canceled}
	case runKilledByUser:
		return errKilledByUser
	case runWaitFailed:
		return fmt.Errorf("%s execution failed: %w", noun, o.cause)
	}
	return nil
}

// message is err's text, or "" for a command that exited.
func (o runOutcome) message(noun string) string {
	if err := o.err(noun); err != nil {
		return err.Error()
	}
	return ""
}

// contextEnd is a command ended by its context, in words that name the command,
// wrapping the context error that ended it.
type contextEnd struct {
	text  string
	cause error
}

func (e contextEnd) Error() string { return e.text }
func (e contextEnd) Unwrap() error { return e.cause }
