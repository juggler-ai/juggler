//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package integration_test

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"juggler/internal/ingress"
	"juggler/tests/helpers"
)

// childProgressWindow is how long a machine server lets a session child go
// without a line while it starts or stops before it kills the child's process
// tree (machineserver's childProgressWindow, outside tests).
const childProgressWindow = 20 * time.Second

// TestSessionChildReportsProgressAndStopsWhenItsInputCloses is the real
// child's half of the machine server's lifecycle protocol
// (ingress.LifecycleEnv). The suite's server is spawned as the machine server
// spawns a session child — its flags, its ingress secret and API token, the
// lifecycle variable, and a pipe on its standard input — and the test stands
// in for the machine server, reading what the child prints.
//
// The child must report each startup phase before its address, and a close of
// its standard input — the only way the machine server asks a child to stop,
// on every OS — must take it through its whole teardown, reporting each step,
// to an exit of its own with status 0. Every wait is bounded as the machine
// server bounds it: childProgressWindow with no line from the child is where
// the machine server would have killed it, so the test fails there. Nothing
// in the test kills the child before it has exited, so its status is its own.
// A conversation created during the session is on disk afterwards.
func TestSessionChildReportsProgressAndStopsWhenItsInputCloses(t *testing.T) {
	iso := newIsolatedRun(t)
	token := ingress.NewSecret()
	env := helpers.EnvWithOverride(iso.env, ingress.SecretEnv, ingress.NewSecret())
	env = helpers.EnvWithOverride(env, ingress.TokenEnv, token)
	env = helpers.EnvWithOverride(env, ingress.LifecycleEnv, "1")
	project := newProjectDir(t)
	logFile := filepath.Join(iso.logs, "session-child", "server.log")

	// The machine server's own command line for a child (newChildCommand).
	cmd := exec.Command(iso.binary, "--session-child", "--port", "0", "--log-file", logFile, "--project", project) //nolint:gosec // the suite's own binary
	cmd.Env = env
	helpers.SetProcGroupAttr(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderrPath := filepath.Join(iso.base, "session-child-stderr.log")
	stderrFile, err := os.Create(stderrPath)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = stderrFile
	if err := cmd.Start(); err != nil {
		_ = stderrFile.Close()
		t.Fatalf("start %s: %v", iso.binary, err)
	}
	_ = stderrFile.Close()

	// Reaped as the machine server reaps a child (reapChild), not through
	// cmd.Wait, which would also wait for the end of output that a process the
	// child started may hold open.
	exited := make(chan struct{})
	var exit *os.ProcessState
	var waitErr error
	go func() {
		exit, waitErr = cmd.Process.Wait()
		close(exited)
	}()
	t.Cleanup(func() {
		select {
		case <-exited:
		default:
			helpers.SignalGroup(cmd, syscall.SIGKILL)
			<-exited
		}
	})

	lines := make(chan string, 256)
	go func() {
		defer close(lines)
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			lines <- sc.Text()
		}
	}()

	var stages []string // every progress stage seen, in order
	diagnose := func() string {
		b, _ := os.ReadFile(stderrPath)
		return fmt.Sprintf("stages seen: %q\nstderr:\n%s\n%s", stages, b, tailOf(logFile, 40))
	}

	// Startup: every line is progress, and the address ends it.
	var addr string
	quiet := time.NewTimer(childProgressWindow)
	defer quiet.Stop()
	for addr == "" {
		select {
		case line, ok := <-lines:
			if !ok {
				lines = nil
				continue
			}
			quiet.Reset(childProgressWindow)
			if stage, ok := strings.CutPrefix(line, ingress.ProgressPrefix); ok {
				stages = append(stages, stage)
			}
			if a, ok := strings.CutPrefix(line, "JUGGLER_ADDR="); ok {
				addr = strings.TrimSpace(a)
			}
		case <-exited:
			t.Fatalf("session child exited before printing its address (%v)\n%s", exit, diagnose())
		case <-quiet.C:
			t.Fatalf("session child printed nothing for %s while starting; the machine server would have killed it\n%s", childProgressWindow, diagnose())
		}
	}
	started := slices.Clone(stages)
	if len(started) == 0 || started[0] != "starting: config" {
		t.Fatalf("stages before the address = %q; want each startup phase reported, from \"starting: config\"", started)
	}
	for _, want := range []string{"starting: instance lock", "starting: session", "starting: server"} {
		if !slices.Contains(started, want) {
			t.Fatalf("stages before the address = %q; want %q among them", started, want)
		}
	}
	for _, s := range started {
		if !strings.HasPrefix(s, "starting: ") {
			t.Fatalf("stage %q reported before the address, among %q; want only startup phases", s, started)
		}
	}

	// State written during the session, to look for once it has stopped.
	code, body := sessionCall(t, http.MethodPost, "http://"+addr+"/api/conversations", token, map[string]string{"name": "kept across a stop"})
	var created struct {
		ID string `json:"id"`
	}
	if code != http.StatusOK && code != http.StatusCreated || json.Unmarshal([]byte(body), &created) != nil || created.ID == "" {
		t.Fatalf("create conversation: status %d, body %s", code, body)
	}

	// Ask it to stop, as the machine server does (child.stop), and follow it
	// out for as long as it goes on reporting progress.
	if err := stdin.Close(); err != nil {
		t.Fatalf("close the child's standard input: %v", err)
	}
	asked := len(stages)
	quiet.Reset(childProgressWindow)
	for done := false; !done; {
		select {
		case line, ok := <-lines:
			if !ok {
				lines = nil
				continue
			}
			quiet.Reset(childProgressWindow)
			if stage, ok := strings.CutPrefix(line, ingress.ProgressPrefix); ok {
				stages = append(stages, stage)
			}
		case <-exited:
			done = true
		case <-quiet.C:
			t.Fatalf("session child printed nothing for %s after its standard input closed; the machine server would have killed it\n%s", childProgressWindow, diagnose())
		}
	}
	// A line printed just before the exit may still be in the pipe.
	if lines != nil {
		for line := range lines {
			if stage, ok := strings.CutPrefix(line, ingress.ProgressPrefix); ok {
				stages = append(stages, stage)
			}
		}
	}
	if waitErr != nil || !exit.Success() {
		t.Fatalf("session child ended %v (%v) after its standard input closed; want status 0\n%s", exit, waitErr, diagnose())
	}

	// The phases after the one that prints the address may be reported after
	// the stop was asked for.
	stopping := stages[asked:]
	for len(stopping) > 0 && strings.HasPrefix(stopping[0], "starting: ") {
		stopping = stopping[1:]
	}
	if len(stopping) == 0 || stopping[0] != "stopping: requested" {
		t.Fatalf("stages after the stop = %q; want \"stopping: requested\" first — the child did not take its closed input as a stop", stopping)
	}
	// The server's teardown, step by step, in order.
	at := 0
	for _, want := range []string{"stopping: websocket clients", "stopping: workers", "stopping: session manager"} {
		i := slices.Index(stopping[at:], want)
		if i < 0 {
			t.Fatalf("stages after the stop = %q; want %q, after the server's teardown steps before it", stopping, want)
		}
		at += i + 1
	}
	// The app's teardown stack, walked to its last entry.
	var last string
	for _, s := range stopping {
		if strings.HasPrefix(s, "stopping: teardown ") {
			last = s
		}
	}
	var n, of int
	if _, err := fmt.Sscanf(last, "stopping: teardown %d of %d", &n, &of); err != nil || n != of {
		t.Fatalf("stages after the stop = %q; want the teardown walked to its last step (\"stopping: teardown N of N\")", stopping)
	}
	logged, _ := os.ReadFile(logFile)
	if !strings.Contains(string(logged), "Graceful shutdown complete") {
		t.Fatalf("server.log has no \"Graceful shutdown complete\"; the server's teardown did not finish\n%s", diagnose())
	}

	raw, err := os.ReadFile(filepath.Join(project, ".juggler", "session.json"))
	if err != nil {
		t.Fatalf("session.json after the stop: %v", err)
	}
	var session struct {
		ConversationOrder []string `json:"conversationOrder"`
	}
	if err := json.Unmarshal(raw, &session); err != nil {
		t.Fatalf("decode session.json %s: %v", raw, err)
	}
	if !slices.Contains(session.ConversationOrder, created.ID) {
		t.Fatalf("session.json after the stop lists %v; want the conversation %s created during the session", session.ConversationOrder, created.ID)
	}
	if _, err := os.Stat(convDocPath(t, project, created.ID)); err != nil {
		t.Fatalf("conversation %s's doc after the stop: %v", created.ID, err)
	}
}

// tailOf returns the last n lines of the file at path, headed by its name, for
// a failure message.
func tailOf(path string, n int) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Sprintf("%s: %v", path, err)
	}
	lines := strings.Split(strings.TrimRight(string(data), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return fmt.Sprintf("── tail of %s ──\n%s", path, strings.Join(lines, "\n"))
}
