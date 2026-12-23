//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/childcontain"
	"juggler/cmd/juggler/msg"
	"juggler/internal/ingress"
	"juggler/internal/jlog"
	"juggler/internal/logpaths"
)

// defaultChildProgressWindow is childProgressWindow outside tests.
const defaultChildProgressWindow = 20 * time.Second

// childProgressWindow is how long a session child may go without printing a
// line while it starts or stops before it is taken as wedged and its process
// tree is killed, or while it decides whether to retire before it is given up
// on and stopped (requestRetirement). A child prints a line as it passes each
// stage of any of them (ingress.ProgressPrefix), so the time each takes in all
// is bounded only by its progress. The window must outlast the longest stage a child bounds itself:
// the native quit that follows its teardown, which it gives 15 s. A variable
// so tests can shorten it.
var childProgressWindow = defaultChildProgressWindow

// quietSteps is how many ticks make up a quietWindow.
const quietSteps = 20

// quietWindow measures how long a child has said nothing in time this process
// itself ran: childProgressWindow cut into quietSteps ticks, counted as they
// are received. A time.Ticker drops the ticks a receiver missed, so a stall
// of the whole machine, in which neither the child nor its watcher runs, adds
// one tick however long it lasts, rather than spending the window at once and
// killing a child whose next line is already waiting in the pipe.
type quietWindow struct {
	ticker *time.Ticker
	ticks  int
}

// newQuietWindow starts a quiet window of span.
func newQuietWindow(span time.Duration) *quietWindow {
	return &quietWindow{ticker: time.NewTicker(max(span/quietSteps, time.Millisecond))}
}

// reset starts the window again: the child has shown progress.
func (q *quietWindow) reset() { q.ticks = 0 }

// passed counts a tick received from q.ticker.C and reports whether the
// window has gone by.
func (q *quietWindow) passed() bool {
	q.ticks++
	return q.ticks >= quietSteps
}

// stop releases the ticker.
func (q *quietWindow) stop() { q.ticker.Stop() }

// childReapGrace is how long a child gets to be reaped once it has been
// killed, or has closed its output on its way out, before it is given up on
// (awaitKilled) or killed (awaitProgressing).
const childReapGrace = 3 * time.Second

// ExitOtherBuild is the status a session child exits with, before its
// handshake, when it is not the build its machine server spawns children from
// (ingress.SupervisorBuildEnv): the binary at the server's path has been
// replaced since the server started, and only relaunching the server takes
// the new build up.
const ExitOtherBuild = 75

// errOtherBuild is spawnChild's answer for a child that exited with
// ExitOtherBuild. Respawning cannot help, so it ends a session at once; the
// session's record carries its message (failForBuild) for a page to show.
var errOtherBuild = msg.NewError("Another build of Juggler is installed in place of the one this server runs. Relaunch the Juggler server to open sessions.")

// child is one live session-child process: today's per-project server, spawned
// with --session-child and contained via childcontain for tree-kill. That flag
// binds it to a loopback ephemeral port, so it is reachable only through the
// proxy.
type child struct {
	cmd       *exec.Cmd
	contained *childcontain.Child
	addr      string
	// exited closes when the process has been reaped, or when a kill has had
	// its grace and the process still has not been (see end).
	exited chan struct{}
	ended  sync.Once
	// exit is how the process ended (nil if it couldn't be reaped), and
	// waitErr why it couldn't. Both are written once, before exited closes,
	// and read only after.
	exit    *os.ProcessState
	waitErr error
	// ingressSecret is this child's alone, handed to it in its environment
	// (ingress.SecretEnv). The proxy sends it to vouch that a request came from
	// a caller off loopback (see handleProjectProxy).
	ingressSecret string
	// apiToken is the child's API token, minted here and handed to it in its
	// environment (ingress.TokenEnv): what its spawner sends to call its API.
	apiToken string
	// stdin is the write end of the child's standard input. Closing it asks
	// the child to stop (ingress.LifecycleEnv).
	stdin io.Closer
	// progress receives a token for each line the child prints. It holds one,
	// and a line printed while one is waiting adds none.
	progress chan struct{}
	// outputEnded closes once the child's standard output has ended, after
	// which nothing more can show progress.
	outputEnded chan struct{}
	// lastStage is the stage the child last reported (ingress.ProgressPrefix),
	// named when it is killed for making no progress.
	lastStage atomic.Pointer[string]
	// stopAsked closes once stop has asked the child to stop, from when stop
	// alone reads progress; stopOnce closes it.
	stopAsked chan struct{}
	stopOnce  sync.Once
}

// newChildCommand builds the exec.Cmd for a session child. A package variable
// so tests can substitute a stub child process. bin comes from the supervisor's
// own executable path (or $JUGGLER_SERVER_BIN) and the args are fixed flags,
// the supervisor's own extra flags (Server.childExtraArgs), and a validated
// project path, passed as separate argv elements — no shell, nothing
// request-derived beyond the directory path the control API validated.
var newChildCommand = func(bin, project string, extra []string) *exec.Cmd {
	args := []string{"--session-child",
		"--port", "0",
		"--log-file", logpaths.ServerLogPath(project)}
	args = append(args, extra...)
	args = append(args, "--project", project)
	// nosemgrep: go.lang.security.audit.dangerous-exec-command.dangerous-exec-command
	return exec.Command(bin, args...) //nolint:gosec // operator-controlled bin+args, no shell
}

// reapChild waits for a session child's process to exit and reaps it. A
// package variable so tests can stand in a reap that never returns, as for a
// process stuck in the kernel on its way out.
var reapChild = func(p *os.Process) (*os.ProcessState, error) { return p.Wait() }

// errUnreaped is a child's waitErr when it was given up on: killed, its grace
// spent, and still not reaped — a process stuck in the kernel on its way out,
// which no signal can end.
var errUnreaped = errors.New("it did not exit after being killed")

// launchIdentityEnv are the variables macOS gives a launched app to name its
// launch: its bundle identifier and its launchd job. Whoever started this
// process passes them on — the desktop app, or the terminal of a bare
// juggler. A session child runs AppKit (the engine WebView), and one carrying
// them checks in with LaunchServices as that app: opening the app then brings
// the child forward instead of launching it. A child is spawned without them.
var launchIdentityEnv = []string{"__CFBundleIdentifier", "XPC_SERVICE_NAME", "XPC_FLAGS"}

// isLaunchIdentity reports whether kv, a NAME=value environment entry, is one
// of launchIdentityEnv.
func isLaunchIdentity(kv string) bool {
	name, _, _ := strings.Cut(kv, "=")
	return slices.Contains(launchIdentityEnv, name)
}

// isSupervisorLink reports whether kv, a NAME=value environment entry, tells a
// child how to reach a machine server, which session it is there, or which
// build it must be to serve it. Only the
// server spawning the child may say that (childEnv); one its own environment
// carried is dropped.
func isSupervisorLink(kv string) bool {
	name, _, _ := strings.Cut(kv, "=")
	switch name {
	case ingress.SupervisorAddrEnv, ingress.SupervisorTokenEnv, ingress.SupervisorSessionEnv, ingress.SupervisorBuildEnv:
		return true
	}
	return false
}

// spawnChild starts a session child for project and waits for its ready
// handshake (a JUGGLER_ADDR=<host:port> line on stdout). The child keeps
// running after return; the caller owns stopping it via stop(). Once ctx is
// done nothing is started, and a child still in its handshake is killed and
// reaped before spawnChild returns ctx's error. env is added to the child's
// environment (Server.childEnv); nil adds nothing.
func spawnChild(ctx context.Context, bin, project string, extra, env []string) (*child, error) {
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("session child for %s not started: %w", project, err)
	}
	cmd := newChildCommand(bin, project, extra)

	// A secret of this child's own, by which the proxy vouches for a caller off
	// loopback, and the API token the child serves, minted here so its spawner
	// holds it. Appended after the inherited environment, where exec gives the
	// last duplicate precedence, so values the spawner itself inherited never
	// stand in for them.
	secret, token := ingress.NewSecret(), ingress.NewSecret()
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	cmd.Env = slices.DeleteFunc(cmd.Env, func(kv string) bool { return isLaunchIdentity(kv) || isSupervisorLink(kv) })
	cmd.Env = append(cmd.Env, ingress.SecretEnv+"="+secret, ingress.TokenEnv+"="+token)
	cmd.Env = append(cmd.Env, ingress.LifecycleEnv+"=1")
	cmd.Env = append(cmd.Env, env...)

	// The child's stderr carries only genuine panics / pre-logging output;
	// capture it to the project's crash sink (single writer per project). The
	// child keeps its own fd after Start, so our copy closes below.
	if sink := openStderrSink(project); sink != nil {
		cmd.Stderr = sink
		defer sink.Close()
	} else {
		cmd.Stderr = os.Stderr
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("session child stdout pipe: %w", err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("session child stdin pipe: %w", err)
	}

	childcontain.Prepare(cmd)
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start session child: %w", err)
	}
	contained, err := childcontain.Adopt(cmd)
	if err != nil {
		jlog.Error("[machineserver] child containment incomplete for %s: %v", project, err)
	}

	c := &child{cmd: cmd, contained: contained, exited: make(chan struct{}), ingressSecret: secret, apiToken: token,
		stdin: stdin, progress: make(chan struct{}, 1), outputEnded: make(chan struct{}), stopAsked: make(chan struct{})}

	// Monitor: reap the process and release containment resources exactly once,
	// whatever caused the exit. Everyone else observes c.exited.
	reap := reapChild
	go func() {
		exit, err := reap(cmd.Process)
		c.contained.Cleanup()
		_ = stdin.Close()
		c.end(exit, err)
	}()

	// Scan stdout for the ready handshake, taking every line as progress, then
	// keep draining so the child never blocks on a full pipe. A line too long
	// to scan ends the scan, not the draining. Both end at EOF, when the child
	// exits.
	addrCh := make(chan string, 1)
	go func() {
		defer close(c.outputEnded)
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			line := sc.Text()
			if addr, ok := strings.CutPrefix(line, "JUGGLER_ADDR="); ok {
				select {
				case addrCh <- strings.TrimSpace(addr):
				default:
				}
			}
			if stage, ok := strings.CutPrefix(line, ingress.ProgressPrefix); ok {
				c.lastStage.Store(&stage)
			}
			select {
			case c.progress <- struct{}{}:
			default:
			}
		}
		_, _ = io.Copy(io.Discard, stdout)
	}()

	window := childProgressWindow
	quiet := newQuietWindow(window)
	defer quiet.stop()
	for {
		select {
		case addr := <-addrCh:
			c.addr = addr
			return c, nil
		case <-c.exited:
			if c.exit != nil && c.exit.ExitCode() == ExitOtherBuild {
				return nil, fmt.Errorf("session child for %s: %w", project, errOtherBuild)
			}
			return nil, fmt.Errorf("session child for %s exited before reporting its address (see %s)",
				project, logpaths.StderrLogPath(project))
		case <-ctx.Done():
			c.kill()
			return nil, fmt.Errorf("session child for %s cancelled before reporting its address: %w", project, ctx.Err())
		case <-c.progress:
			quiet.reset()
		case <-quiet.ticker.C:
			if !quiet.passed() {
				continue
			}
			if c.progressWaiting() {
				quiet.reset()
				continue
			}
			c.kill()
			return nil, fmt.Errorf("session child for %s made no progress for %s while starting%s, and was killed (see %s)",
				project, window, c.lastStageNote(), logpaths.ServerLogPath(project))
		}
	}
}

// progressWaiting takes a line the child printed that has not been counted
// yet, reporting whether there was one: select picks at random among ready
// cases, so the last tick of a window may come ahead of a line already read.
func (c *child) progressWaiting() bool {
	select {
	case <-c.progress:
		return true
	default:
		return false
	}
}

// lastStageNote names the stage the child last reported, for a message that
// follows another clause, or is "" if it reported none.
func (c *child) lastStageNote() string {
	if stage := c.lastStage.Load(); stage != nil {
		return fmt.Sprintf(" (its last stage: %s)", *stage)
	}
	return ""
}

// SessionChild is a session child spawned for a caller of its own rather than
// for this package's registry: `juggler run`'s, which serves that run alone
// and is stopped when it ends.
type SessionChild struct{ c *child }

// SpawnSessionChild starts a session child for project, from this binary as
// a machine server would, with extra flags after its own. It returns once the
// child has reported its address; the caller stops it with Stop. ctx ending
// before then kills the child and reports why.
func SpawnSessionChild(ctx context.Context, project string, extra ...string) (*SessionChild, error) {
	bin, err := childBinPath()
	if err != nil {
		return nil, err
	}
	c, err := spawnChild(ctx, bin, project, extra, nil)
	if err != nil {
		return nil, err
	}
	return &SessionChild{c: c}, nil
}

// Addr is the loopback host:port the child serves on.
func (s *SessionChild) Addr() string { return s.c.addr }

// Token is the API token minted for the child, sent to call its API.
func (s *SessionChild) Token() string { return s.c.apiToken }

// Exited closes when the child process has ended.
func (s *SessionChild) Exited() <-chan struct{} { return s.c.exited }

// Stop asks the child to shut down, waits while it makes progress, kills its
// process tree if it stops making any, and returns once it has exited.
func (s *SessionChild) Stop() { s.c.stop() }

// end records how the child ended and closes exited, once: the first of the
// monitor's reap and a kill giving up on it (abandonKilled) wins.
func (c *child) end(exit *os.ProcessState, err error) {
	c.ended.Do(func() {
		c.exit, c.waitErr = exit, err
		close(c.exited)
	})
}

// awaitKilled waits for a child that has just been tree-killed to be reaped.
// One that is not within the grace is stuck where no signal reaches it, and
// is given up on: exited closes for it as for any other, so its supervisor,
// and a shutdown waiting on that supervisor, do not wait on the reap for good.
// The monitor stays parked in the reap, which ends with the process, if ever.
func (c *child) awaitKilled() {
	select {
	case <-c.exited:
	case <-time.After(childReapGrace):
		jlog.Error("[machineserver] session child pid %d did not exit after kill; giving up on it", c.cmd.Process.Pid)
		c.end(nil, errUnreaped)
	}
}

// kill tree-kills a child that never finished its handshake, and returns once
// it has been reaped or given up on (awaitKilled).
func (c *child) kill() {
	_ = c.contained.Terminate()
	c.awaitKilled()
}

// stop tears the child down: it asks the child to stop by closing its
// standard input (ingress.LifecycleEnv), waits while the child shuts down and
// goes on reporting progress (awaitProgressing), and kills its process tree
// only once it has gone childProgressWindow without a line. It returns once
// the process has exited, or has been given up on as unreapable
// (awaitKilled).
func (c *child) stop() {
	if c == nil || c.cmd == nil || c.cmd.Process == nil {
		return
	}
	if c.stopAsked != nil {
		c.stopOnce.Do(func() { close(c.stopAsked) })
	}
	if c.stdin != nil {
		_ = c.stdin.Close()
	}
	if !c.awaitProgressing() {
		_ = c.contained.Terminate()
	}
	c.awaitKilled()
}

// awaitProgressing waits for a child asked to stop to exit, for as long as it
// goes on printing lines. It reports true once the child has exited. It
// reports false, having logged why, when childProgressWindow passes with no
// line from it, or when its output has ended and it is not reaped within
// childReapGrace after.
func (c *child) awaitProgressing() bool {
	window := childProgressWindow
	quiet := newQuietWindow(window)
	defer quiet.stop()
	ended := c.outputEnded
	// reaped is armed once the child's output has ended: a child that has
	// closed it is on its way out, and nothing more it does can show.
	var reaped <-chan time.Time
	var reapWait *time.Timer
	defer func() {
		if reapWait != nil {
			reapWait.Stop()
		}
	}()
	for {
		select {
		case <-c.exited:
			return true
		case <-c.progress:
			quiet.reset()
		case <-ended:
			ended = nil
			reapWait = time.NewTimer(childReapGrace)
			reaped = reapWait.C
		case <-reaped:
			jlog.Error("[machineserver] session child pid %d closed its output but was not reaped within %s; killing its process tree", c.cmd.Process.Pid, childReapGrace)
			return false
		case <-quiet.ticker.C:
			if ended == nil || !quiet.passed() {
				continue
			}
			if c.progressWaiting() {
				quiet.reset()
				continue
			}
			jlog.Error("[machineserver] session child pid %d made no progress for %s while stopping%s; killing its process tree", c.cmd.Process.Pid, window, c.lastStageNote())
			return false
		}
	}
}

// exitedCleanly reports whether the exited process ended with status 0: a
// deliberate shutdown, not a crash. Call only after exited has closed.
func (c *child) exitedCleanly() bool {
	return c.exit != nil && c.exit.Success()
}

// exitReason describes how the exited process ended ("exit status 3",
// "signal: killed"). Call only after exited has closed.
func (c *child) exitReason() string {
	if c.exit == nil {
		return fmt.Sprintf("session child could not be reaped: %v", c.waitErr)
	}
	return "session child ended: " + c.exit.String()
}

// openStderrSink opens the per-project raw-stderr crash file for a session
// child (logpaths.StderrLogPath): one file per project means a single writer.
// Returns nil if it can't be opened; the caller falls back to our stderr.
func openStderrSink(project string) *os.File {
	p := logpaths.StderrLogPath(project)
	if os.MkdirAll(filepath.Dir(p), 0o755) != nil {
		return nil
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil
	}
	return f
}
