//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"juggler/internal/jlog"
)

// agentProc is a spawned ACP agent subprocess and its stdio handles.
type agentProc struct {
	stdin  io.WriteCloser
	stdout io.Reader
	kill   func()
	reap   func()
}

// agentEnv returns the agent process's environment.
func agentEnv(agent Command) []string {
	// toolsEnv is appended last so it overrides inherited or configured values.
	env := os.Environ()
	for k, v := range agent.Env {
		env = append(env, k+"="+v)
	}
	// The agent's hook can then name `juggler` alone, and get this build.
	if exe, err := os.Executable(); err == nil && agent.toolFile != "" {
		path, ok := agent.Env["PATH"]
		if !ok {
			path = os.Getenv("PATH")
		}
		dir := filepath.Dir(exe)
		if path != "" {
			dir += string(os.PathListSeparator) + path
		}
		env = append(env, "PATH="+dir)
	}
	return append(env, toolsEnv+"="+agent.toolFile)
}

// spawnAgent starts a located ACP agent in the given working directory, wiring
// stdin/stdout for the JSON-RPC transport and draining stderr into the log. The
// agent inherits the process environment plus the command's own env. kill is
// non-blocking (close stdin + SIGKILL); reap is a once-guarded cmd.Wait().
//
// A variable, so tests can stand an in-memory agent in for the process.
var spawnAgent = func(_ context.Context, workingDir string, agent Command) (*agentProc, error) {
	if agent.Path == "" {
		return nil, fmt.Errorf("acp: no agent command configured")
	}
	// Not exec.CommandContext: cancelling a turn must NOT kill the agent (that
	// would drop the session). Cancellation is cooperative via session/cancel;
	// process teardown happens only on Close / crash recovery.
	cmd := exec.Command(agent.Path, agent.Args...) //nolint:gosec // user-configured agent command
	cmd.Dir = workingDir
	cmd.Env = agentEnv(agent)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("acp: start %q: %w", agent.Path, err)
	}
	jlog.Info("[acp] spawned agent %s (pid %d)", agent.Path, cmd.Process.Pid)

	// Drain stderr on its own goroutine; reap waits it out so cmd.Wait never
	// closes the stderr pipe from under an in-flight read (see reap).
	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		drainStderr(stderr)
	}()

	var killOnce sync.Once
	kill := func() {
		killOnce.Do(func() {
			_ = stdin.Close()
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
		})
	}
	var reapOnce sync.Once
	reap := func() {
		reapOnce.Do(func() {
			// cmd.Wait closes the stdio pipes, so it must not run until every
			// pipe read has finished: stdout is done (the reader calls reap only
			// after its Scan hits EOF), and this waits out the stderr drain.
			stderrWG.Wait()
			if err := cmd.Wait(); err != nil {
				jlog.Debug("[acp] agent %s exited: %v", agent.Path, err)
			}
		})
	}

	return &agentProc{
		stdin:  stdin,
		stdout: stdout,
		kill:   kill,
		reap:   reap,
	}, nil
}

// drainStderr forwards the agent's stderr to the debug log, one line at a time,
// until the pipe closes (agent exit). Matches claudecode's stderr handling:
// stderr is diagnostics, never protocol.
func drainStderr(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 8*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r\n")
		if line == "" {
			continue
		}
		jlog.Debug("[acp] stderr: %s", line)
	}
}
