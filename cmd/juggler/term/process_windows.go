//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package term

import (
	"os"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"github.com/charmbracelet/x/conpty"
	"golang.org/x/sys/windows"

	"juggler/cmd/juggler/childcontain"
	"juggler/internal/jlog"
)

// winProcess is a shell on a ConPTY, in a job object so that it and everything
// it starts end together.
type winProcess struct {
	cpty   *conpty.ConPty
	handle windows.Handle
	pid    int
	child  *childcontain.Child
	once   sync.Once
}

func startPlatformProcess(cmd *exec.Cmd, cols, rows int) (process, error) {
	cpty, err := conpty.New(cols, rows, 0)
	if err != nil {
		return nil, err
	}
	env := cmd.Env
	if env == nil {
		env = os.Environ()
	}
	pid, handle, err := cpty.Spawn(cmd.Path, cmd.Args, &syscall.ProcAttr{Dir: cmd.Dir, Env: env})
	if err != nil {
		_ = cpty.Close()
		return nil, err
	}
	p := &winProcess{cpty: cpty, handle: windows.Handle(handle), pid: pid}
	if proc, err := os.FindProcess(pid); err == nil {
		cmd.Process = proc
		child, err := childcontain.Adopt(cmd)
		if err != nil {
			jlog.Info("[Terminal] Containment of pid %d is incomplete: %v", pid, err)
		}
		p.child = child
	}
	return p, nil
}

func (p *winProcess) Read(b []byte) (int, error)  { return p.cpty.Read(b) }
func (p *winProcess) Write(b []byte) (int, error) { return p.cpty.Write(b) }
func (p *winProcess) Resize(cols, rows int) error { return p.cpty.Resize(cols, rows) }
func (p *winProcess) Pid() int                    { return p.pid }

func (p *winProcess) Wait() int {
	_, _ = windows.WaitForSingleObject(p.handle, windows.INFINITE)
	var code uint32
	if err := windows.GetExitCodeProcess(p.handle, &code); err != nil {
		return -1
	}
	return int(code)
}

func (p *winProcess) Terminate() {
	if p.child != nil {
		_ = p.child.Terminate()
		return
	}
	_ = windows.TerminateProcess(p.handle, 1)
}

// Foreground is a child process of the shell, if it has one. A console has no
// foreground job to ask about: whatever the shell started and has not seen end
// is taken to be what it is running. A WSL shell's commands run inside Linux,
// where none of them is a child of it here, so such a shell never reads as busy.
func (p *winProcess) Foreground() (job, bool) {
	tree := processTree()
	kids := tree.children[uint32(p.pid)] //nolint:gosec // a pid
	if len(kids) == 0 {
		return job{}, false
	}
	// The last listed is the likeliest to be the command typed last.
	child := kids[len(kids)-1]
	return job{id: int(child), command: joinArgs([]string{tree.names[child]})}, true
}

// Interrupt is Ctrl-C typed into the console, which every process attached to
// it is sent — the shell ignores it while it waits on a command.
func (p *winProcess) Interrupt(job) {
	_, _ = p.cpty.Write([]byte{0x03})
}

// KillJob ends the shell's child and everything that child started.
func (p *winProcess) KillJob(j job) {
	if j.id <= 0 || j.id == p.pid {
		return
	}
	tree := processTree()
	var kill func(pid uint32)
	kill = func(pid uint32) {
		for _, kid := range tree.children[pid] {
			kill(kid)
		}
		if h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid); err == nil {
			_ = windows.TerminateProcess(h, 1)
			_ = windows.CloseHandle(h)
		}
	}
	kill(uint32(j.id)) //nolint:gosec // a pid
}

// procTree is every process's children, in the order the system lists them —
// roughly the order they started — and every process's executable name.
type procTree struct {
	children map[uint32][]uint32
	names    map[uint32]string
}

// processTree reads the system's processes, or none when it cannot.
func processTree() procTree {
	tree := procTree{children: map[uint32][]uint32{}, names: map[uint32]string{}}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return tree
	}
	defer windows.CloseHandle(snap) //nolint:errcheck // a snapshot handle
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snap, &entry); err == nil; err = windows.Process32Next(snap, &entry) {
		pid, parent := entry.ProcessID, entry.ParentProcessID
		if pid == 0 || pid == parent {
			continue
		}
		tree.children[parent] = append(tree.children[parent], pid)
		tree.names[pid] = windows.UTF16ToString(entry.ExeFile[:])
	}
	return tree
}

// Close closes the pseudo console, which is also what ends a Read: ConPTY's
// output pipe stays open after the shell exits until its console is closed.
func (p *winProcess) Close() {
	p.once.Do(func() {
		_ = p.cpty.Close()
		if p.child != nil {
			p.child.Cleanup()
		}
		_ = windows.CloseHandle(p.handle)
	})
}
