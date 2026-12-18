//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package term

import "testing"

// proc is one process of a test's tree.
type proc struct {
	pid, parent uint32
	name        string
	started     int64
}

// treeOf is a procTree of these processes, listed in this order.
func treeOf(procs ...proc) procTree {
	t := procTree{children: map[uint32][]uint32{}, names: map[uint32]string{}}
	started := map[uint32]int64{}
	for _, p := range procs {
		t.children[p.parent] = append(t.children[p.parent], p.pid)
		t.names[p.pid] = p.name
		started[p.pid] = p.started
	}
	t.started = func(pid uint32) (int64, bool) {
		at, ok := started[pid]
		return at, ok
	}
	return t
}

// On Windows a shell is busy when it has started something that has not
// ended — but a shell at its prompt has processes under it that are no
// command typed at it, and an idle terminal must not read as running one: a
// quit, or closing its pin, would ask about it.
func TestWindowsShellJobs(t *testing.T) {
	cases := []struct {
		name    string
		tree    procTree
		shell   uint32
		busy    bool
		job     int
		command string
	}{
		{
			name:  "Git Bash at its prompt: bin\\bash.exe is a launcher, the shell its child",
			tree:  treeOf(proc{100, 1, "bash.exe", 10}, proc{101, 100, "bash.exe", 11}),
			shell: 100,
		},
		{
			name: "Git Bash running a command: the shell forks, the fork starts it",
			tree: treeOf(proc{100, 1, "bash.exe", 10}, proc{101, 100, "bash.exe", 11},
				proc{102, 101, "bash.exe", 20}, proc{103, 102, "node.exe", 21}),
			shell: 100, busy: true, job: 102, command: "node.exe",
		},
		{
			name: "a console's and WSL's own helpers are no command",
			tree: treeOf(proc{200, 1, "wsl.exe", 10}, proc{201, 200, "wslhost.exe", 11},
				proc{202, 200, "conhost.exe", 12}, proc{203, 200, "OpenConsole.exe", 13}, proc{204, 200, "WSLRelay.exe", 14}),
			shell: 200,
		},
		{
			name:  "a process older than the shell is an orphan of an earlier holder of its pid",
			tree:  treeOf(proc{300, 1, "pwsh.exe", 50}, proc{301, 300, "node.exe", 10}),
			shell: 300,
		},
		{
			name:  "a command typed at the prompt",
			tree:  treeOf(proc{400, 1, "cmd.exe", 10}, proc{401, 400, "ping.exe", 20}),
			shell: 400, busy: true, job: 401, command: "ping.exe",
		},
		{
			name:  "a shell that started nothing",
			tree:  treeOf(proc{500, 1, "powershell.exe", 10}),
			shell: 500,
		},
	}
	for _, c := range cases {
		j, busy := c.tree.foreground(c.shell)
		if busy != c.busy || (busy && (j.id != c.job || j.command != c.command)) {
			t.Errorf("%s: busy %v with %+v, want busy %v with job %d %q", c.name, busy, j, c.busy, c.job, c.command)
		}
	}
}

// A WSL shell's commands run inside Linux, where none is a process here, so
// whatever it has under it here is never taken for one.
func TestAShellWithNoJobsNeverReadsBusy(t *testing.T) {
	started := withFakeShell(t)
	profileCache.Lock()
	profileCache.list = []Profile{{ID: "wsl:Ubuntu", Label: "Ubuntu (WSL)", Default: true, path: "/bin/sh", noJobs: true}}
	profileCache.Unlock()
	busy := newBusyLog()
	reg := NewRegistry(Config{OnBusy: busy.onBusy})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	proc := <-started
	proc.running(&job{id: 7, command: "wslhost.exe"})
	reg.checkBusy()
	if got := busy.said(); got != "" {
		t.Fatalf("a WSL shell was told as running %q", got)
	}
	if info := reg.List()[0]; info.Busy {
		t.Fatalf("listed as %+v", info)
	}
}
