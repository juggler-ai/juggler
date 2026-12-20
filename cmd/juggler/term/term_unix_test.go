//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !windows

package term

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A real shell is seen running a command, by its command line, and is seen
// back at its prompt once a stop has interrupted it.
func TestTerminalSeesWhatARealShellRuns(t *testing.T) {
	useRealShell(t, "/bin/sh")
	busy := newBusyLog()
	reg := NewRegistry(Config{OnBusy: busy.onBusy, Env: func(*exec.Cmd, map[string]string) []string {
		return []string{"PATH=/usr/bin:/bin", "PS1=$ ", "TERM=xterm-256color"}
	}})
	defer reg.Shutdown()
	if _, err := reg.Ensure("real", EnsureOptions{Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	until := func(what string, ok func() bool) {
		t.Helper()
		deadline, has := t.Deadline()
		for !ok() {
			if has && time.Until(deadline) < time.Second {
				t.Fatalf("never saw %s; told %q", what, busy.said())
			}
			reg.checkBusy()
			time.Sleep(10 * time.Millisecond)
		}
	}
	until("the shell's prompt", func() bool { return reg.List()[0].Running })
	if err := reg.Input("real", "v", "sleep 300\r"); err != nil {
		t.Fatal(err)
	}
	until("sleep running", func() bool { return busy.said() == "busy sleep 300" })
	busy.stop("sleep 300")
	until("sleep stopped", func() bool { return busy.said() == "busy sleep 300, done sleep 300" })
}

// useRealShell makes the shell at path the only shell there is, for this test.
func useRealShell(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); err != nil {
		t.Skipf("no %s here: %v", path, err)
	}
	profileCache.Lock()
	prevList, prevAt := profileCache.list, profileCache.at
	profileCache.list = []Profile{{ID: "sh", Label: "sh", Default: true, path: path}}
	profileCache.at = time.Now()
	profileCache.Unlock()
	t.Cleanup(func() {
		profileCache.Lock()
		profileCache.list, profileCache.at = prevList, prevAt
		profileCache.Unlock()
	})
}

// A shutdown hangs each shell up and waits for it to go, so that what a shell
// writes as it exits (zsh's and bash's history) is written before the server
// exits — after which the shell would be killed outright. Bash, because the
// wait is for the shells that keep a history: dash, /bin/sh on Debian and
// Ubuntu, runs no HUP trap while it waits at its prompt, so its trap never
// fires and it is killed once the grace runs out, which is all it needs.
func TestShutdownWaitsForAHungUpShell(t *testing.T) {
	useRealShell(t, "/bin/bash")
	dir := t.TempDir()
	saved := filepath.Join(dir, "saved")
	reg := NewRegistry(Config{Env: func(*exec.Cmd, map[string]string) []string {
		return []string{"PATH=/usr/bin:/bin", "PS1=$ ", "TERM=xterm-256color"}
	}})
	if _, err := reg.Ensure("real", EnsureOptions{Dir: dir}); err != nil {
		t.Fatal(err)
	}
	v := newRecorder()
	if err := reg.Attach("real", "v", v.deliver); err != nil {
		t.Fatal(err)
	}
	// The marker is computed, so the echo of the typed line (which may come
	// before or after the shell's prompt) can never be mistaken for it.
	if err := reg.Input("real", "v", "trap 'sleep 0.2; echo yes > saved; exit 0' HUP; echo trap-$((40+2))\r"); err != nil {
		t.Fatal(err)
	}
	v.waitFor(t, "the trap set", func(evs []Event) bool { return strings.Contains(liveData(evs), "trap-42") })
	reg.Shutdown()
	if _, err := os.Stat(saved); err != nil {
		t.Fatalf("Shutdown returned before the hung-up shell had finished exiting: %v", err)
	}
}

// A real shell on a real pty: typed input runs, the terminal says how big it
// is, and the shell's exit code comes back.
func TestTerminalRunsARealShell(t *testing.T) {
	profileCache.Lock()
	prevList, prevAt := profileCache.list, profileCache.at
	profileCache.list = []Profile{{ID: "sh", Label: "sh", Default: true, path: "/bin/sh"}}
	profileCache.at = time.Now()
	profileCache.Unlock()
	t.Cleanup(func() {
		profileCache.Lock()
		profileCache.list, profileCache.at = prevList, prevAt
		profileCache.Unlock()
	})

	dir := t.TempDir()
	reg := NewRegistry(Config{Env: func(*exec.Cmd, map[string]string) []string {
		return []string{"PATH=/usr/bin:/bin", "PS1=$ ", "TERM=xterm-256color"}
	}})
	defer reg.Shutdown()
	if _, err := reg.Ensure("real", EnsureOptions{Dir: dir, Cols: 77, Rows: 19}); err != nil {
		t.Fatal(err)
	}
	v := newRecorder()
	if err := reg.Attach("real", "v", v.deliver); err != nil {
		t.Fatal(err)
	}
	if err := reg.Input("real", "v", "echo sum-$((40+2)); stty size; pwd\r"); err != nil {
		t.Fatal(err)
	}
	v.waitFor(t, "the command's output", func(evs []Event) bool {
		out := liveData(evs)
		return strings.Contains(out, "sum-42") && strings.Contains(out, "19 77") && strings.Contains(out, dir[strings.LastIndex(dir, "/"):])
	})
	if err := reg.Input("real", "v", "exit 7\r"); err != nil {
		t.Fatal(err)
	}
	v.waitFor(t, "the exit", func(evs []Event) bool {
		last := evs[len(evs)-1]
		return last.Exited && last.ExitCode == 7
	})
}
