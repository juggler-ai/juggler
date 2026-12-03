//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"fmt"
	"io"
	"sync"
	"time"
)

// ShellStreamChunk represents a chunk of streaming output.
//
// A normal chunk carries Data (with Done=false) or is the terminal completion
// chunk (Done=true, optional ExitCode/Error). A *status* chunk is neither: it
// carries Status (e.g. "awaiting-permission" or "running") with empty Data and
// Done=false, so the UI can surface why a silent command is still running
// without it being mistaken for output or completion. Status is empty on every
// data/completion chunk.
//
// OutputFile/OutputBytes/Truncated carry the full-output spill accounting and
// appear only on the terminal Done chunk (empty/zero when nothing spilled).
type ShellStreamChunk struct {
	ShellID  string `json:"shellId"`
	Data     string `json:"data"`
	Done     bool   `json:"done"`
	ExitCode int    `json:"exitCode,omitempty"`
	Error    string `json:"error,omitempty"`
	Status   string `json:"status,omitempty"`  // "awaiting-permission" | "running"; empty for data/done chunks
	Hint     string `json:"hint,omitempty"`    // human-readable explanation for the status
	Blocked  bool   `json:"blocked,omitempty"` // true when the command was refused and never ran
	// Cancelled is set on the done chunk of a command its caller cancelled —
	// not one the user stopped from the process list, nor one that timed out —
	// so the tool call settles as cancelled rather than as a result.
	Cancelled   bool   `json:"cancelled,omitempty"`
	OutputFile  string `json:"outputFile,omitempty"`
	OutputBytes int64  `json:"outputBytes,omitempty"`
	Truncated   bool   `json:"truncated,omitempty"`
}

// ExecuteStreaming runs a shell command with real-time output streaming.
// Output is sent via the output channel as chunks arrive.
// The function returns when the command completes or context is cancelled.
// On cancellation, sends SIGTERM to gracefully stop the process.
func (ops *ShellOperations) ExecuteStreaming(
	ctx context.Context,
	shellID string,
	convID string,
	command string,
	cwd string,
	timeoutMs int,
	output chan<- ShellStreamChunk,
) {
	ops.ExecuteStreamingFor(ctx, ProcessOwner{ConvID: convID}, shellID, command, cwd, timeoutMs, output)
}

// ExecuteStreamingFor is ExecuteStreaming for a command whose owner is known in
// full, so the process inventory can lead back to the tool call that started it.
// shellID is the command's inventory id as well as its stream id.
func (ops *ShellOperations) ExecuteStreamingFor(
	ctx context.Context,
	owner ProcessOwner,
	shellID string,
	command string,
	cwd string,
	timeoutMs int,
	output chan<- ShellStreamChunk,
) {
	defer close(output)
	convID := owner.ConvID
	// Numbered before anything can delay the start: a run asked for later can
	// be listed first.
	order := runOrderFrom(ctx)

	// Blocked marks the one error the caller must not retry: the command was
	// refused outright, so there is no output and nothing about the environment
	// to fix. Without it a refusal is indistinguishable from a command that ran
	// and failed, and the model retries it until it runs out of patience.
	if err := bestEffortShellSanityCheck(command); err != nil {
		output <- ShellStreamChunk{
			ShellID: shellID,
			Done:    true,
			Error:   fmt.Sprintf("invalid command: %v", err),
			Blocked: true,
		}
		return
	}

	// Default and cap timeout. A negative one asks for no deadline, which a
	// command whose caller waits on it cannot have; it is refused as an unusable
	// cwd is, and is not Blocked: the same command with a deadline would run.
	if timeoutMs < 0 {
		output <- ShellStreamChunk{
			ShellID: shellID,
			Done:    true,
			Error:   errNoDeadlineForeground.Error(),
		}
		return
	}
	if timeoutMs == 0 {
		timeoutMs = defaultExecTimeoutMs
	}
	timeout := capTimeout(timeoutMs)

	// Working directory, validated to stay within the project root.
	workingDir, err := validateCwd(ops.scope.Root(), cwd)
	if err != nil {
		output <- ShellStreamChunk{
			ShellID: shellID,
			Done:    true,
			Error:   err.Error(),
		}
		return
	}

	// Create timeout context
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Build command
	cmd := newShellCmd(ctx, command)
	setProcGroup(cmd)
	cmd.Dir = workingDir
	ops.applyProjectEnv(cmd)

	// Create pipe for merged stdout/stderr
	pipeReader, pipeWriter := io.Pipe()
	cmd.Stdout = pipeWriter
	cmd.Stderr = pipeWriter

	// Listed while it runs, from before it starts, so whoever hears its first
	// write finds it running (startBackground says why). A stop cancels ctx,
	// which runContained turns into SIGTERM and then the process group; one
	// arriving before the start keeps the command from starting. A cancel of
	// its tool call (StopToolCommand) cancels ctx without the user's mark, so
	// the command ends cancelled and its done chunk says so.
	// Untracked on return — the output channel's close is deferred first, so it
	// runs after this.
	stopper := newUserStop(cancel)
	untrack := trackCancellableProcess(shellID, ProcessForeground, command, ops.scope, workingDir, owner, order, stopper.stop, cancel)
	defer untrack()

	// WaitGroup to track reader goroutine
	var readerWG sync.WaitGroup

	// firstByteCh is closed the moment the command emits its first output byte.
	// The watchdog (below) uses it to stand down — a chatty/normal command never
	// triggers any status chunk. statusTurn, a one-token channel, orders the
	// two: the close and a status send each hold its token, and a status is sent
	// only while firstByteCh is open, so a status chunk never follows output,
	// even when a deadline and the first byte land together.
	firstByteCh := make(chan struct{})
	var firstByteOnce sync.Once
	statusTurn := make(chan struct{}, 1)
	statusTurn <- struct{}{}
	signalFirstByte := func() {
		firstByteOnce.Do(func() {
			<-statusTurn
			close(firstByteCh)
			statusTurn <- struct{}{}
		})
	}
	// sendStatus sends a status chunk unless output has begun.
	sendStatus := func(c ShellStreamChunk) {
		<-statusTurn
		defer func() { statusTurn <- struct{}{} }()
		select {
		case <-firstByteCh:
		default:
			output <- c
		}
	}

	// Output-volume guard. We forward the first outputHeadLimit bytes live, then
	// stop forwarding and retain only the last outputTailLimit bytes in a ring.
	// The reader keeps draining the pipe at full speed regardless (discarding the
	// middle) so the child process never blocks on a full pipe, and clients are
	// never flooded with tens of thousands of chunks. The retained tail is
	// delivered once, appended to the completion chunk below.
	// Head/tail-capped, UTF-8-safe forwarder: forwards output chunks live up to
	// outputHeadLimit bytes, then retains only the last outputTailLimit bytes.
	// fwd.suffix() yields the dropped-middle marker + retained tail, appended to
	// the completion chunk below; signalFirstByte fires the moment output first
	// appears so the watchdog can stand down.
	fwd := newCappedForwarder(outputHeadLimit, outputTailLimit, func(s string) {
		output <- ShellStreamChunk{ShellID: shellID, Data: s}
	}).withSpill(ops.scope.Root(), newSpillFile(spillDirFor(ops.scope.ProjectRoot(), convID), shellID))

	// Watchdog: while the command is silent and unfinished, surface *why*.
	// A short filesystem-access probe runs in its own goroutine; a pending
	// macOS TCC consent dialog makes it block. If the probe is still blocked
	// past its deadline (and no output has arrived) we emit the specific
	// "awaiting-permission" status. Otherwise, after a longer heartbeat
	// interval of continued silence, we emit a neutral "running" status that
	// asserts nothing about permissions. Both are non-Done, empty-Data chunks.
	probe := ops.probeFnOrDefault()
	probeDeadline := ops.probeDeadlineOrDefault()
	heartbeatInterval := ops.heartbeatIntervalOrDefault()

	watchdogStop := make(chan struct{})
	var watchdogWG sync.WaitGroup
	var stopOnce sync.Once
	// stopWatchdog signals the watchdog to exit and joins it. It MUST complete
	// before any final chunk is sent and before output is closed, so the
	// watchdog can never send on output after close. Idempotent.
	stopWatchdog := func() {
		stopOnce.Do(func() { close(watchdogStop) })
		watchdogWG.Wait()
	}
	// Registered after `defer close(output)` (top of func) so, by LIFO order,
	// this runs first — the watchdog is always joined before the channel closes.
	defer stopWatchdog()

	watchdog := func() {
		// Run the probe off this goroutine so a blocking stat doesn't wedge the
		// watchdog itself; probeReturned closes when the probe decides.
		probeReturned := make(chan struct{})
		go func() {
			probe(workingDir)
			close(probeReturned)
		}()

		probeTimer := time.NewTimer(probeDeadline)
		defer probeTimer.Stop()
		heartbeatTimer := time.NewTimer(heartbeatInterval)
		defer heartbeatTimer.Stop()

		for {
			select {
			case <-watchdogStop:
				return
			case <-firstByteCh:
				return
			case <-ctx.Done():
				return
			case <-probeTimer.C:
				select {
				case <-probeReturned:
					// Probe decided in time — not a permission block. The
					// heartbeat still owns the generic-silence case below.
				default:
					// Probe still blocked past its deadline: a consent dialog is
					// almost certainly pending. This is the ONLY path that claims
					// permission.
					sendStatus(ShellStreamChunk{
						ShellID: shellID,
						Status:  "awaiting-permission",
						Hint:    "Waiting for filesystem-access permission — check for a system dialog",
					})
					return
				}
			case <-heartbeatTimer.C:
				select {
				case <-probeReturned:
					// Generic silence with a decided probe — say nothing about
					// permissions.
					sendStatus(ShellStreamChunk{
						ShellID: shellID,
						Status:  "running",
						Hint:    "Running… (no output yet)",
					})
				default:
					// Probe still pending: the awaiting-permission path owns
					// this. (Unreachable while probeDeadline < heartbeatInterval;
					// defensive against misconfiguration.)
				}
				return
			}
		}
	}

	// The reader and the watchdog start once the command has, so a command that
	// never started sends nothing but its verdict. The pipe's writer is closed
	// once the command is reaped, which ends the reader with the whole tail; if
	// the reap grace runs out first, the reader is cut loose instead.
	started := false
	outcome := ops.runContained(runSpec{
		cmd: cmd, ctx: ctx, timeout: timeout, kill: termThenKillTree, stopper: stopper,
		onStart: func(stoppingTask) {
			started = true
			readerWG.Go(func() { fwd.drain(pipeReader, signalFirstByte) })
			watchdogWG.Go(watchdog)
		},
		onReaped: func() { pipeWriter.Close() },
		abandon:  func() { pipeReader.Close() },
	})
	if !started {
		pipeWriter.Close()
		pipeReader.Close()
		output <- ShellStreamChunk{
			ShellID:   shellID,
			Done:      true,
			Error:     outcome.message("command"),
			Cancelled: outcome.kind == runCancelled,
		}
		return
	}

	stopWatchdog()
	readerWG.Wait()    // bounded: the writer closes on the reap, the reader on the reap grace
	pipeReader.Close() // the reader is done; release the pipe
	fwd.closeSpill()   // flush the spill before suffix() names it in the marker
	output <- ShellStreamChunk{
		ShellID:     shellID,
		Data:        fwd.suffix(),
		Done:        true,
		ExitCode:    outcome.exitCode,
		Error:       outcome.message("command"),
		Cancelled:   outcome.kind == runCancelled,
		OutputFile:  fwd.spillPath(),
		OutputBytes: fwd.spillBytes(),
		Truncated:   fwd.middleDropped(),
	}
}
