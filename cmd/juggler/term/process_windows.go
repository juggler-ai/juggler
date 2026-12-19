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

// conptyBuild is the build of Windows, whose ConPTY every shell runs on.
func conptyBuild() int {
	return int(windows.RtlGetVersion().BuildNumber)
}

// startPlatformProcess starts cmd on a ConPTY, which clears the screen as its
// shell starts. With keepScreen it is created to inherit the cursor instead:
// it asks where the cursor is (cursorQuery) and prints nothing, nor starts the
// shell, until it is answered.
func startPlatformProcess(cmd *exec.Cmd, cols, rows int, keepScreen bool) (process, error) {
	flags := 0
	if keepScreen {
		flags = windows.PSEUDOCONSOLE_INHERIT_CURSOR
	}
	cpty, err := conpty.New(cols, rows, flags)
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

func (p *winProcess) Terminate() <-chan struct{} {
	if p.child != nil {
		_ = p.child.Terminate()
	} else {
		_ = windows.TerminateProcess(p.handle, 1)
	}
	gone := make(chan struct{})
	close(gone)
	return gone
}

// Foreground is a process the shell started, if it has one (procTree.foreground
// says which count). A WSL shell's commands run inside Linux, where none of
// them is a process here; its profile says so (Profile.noJobs), and it is
// never asked.
func (p *winProcess) Foreground() (job, bool) {
	return processTree().foreground(uint32(p.pid)) //nolint:gosec // a pid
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
		// Only what it started: never an older process listing a reused pid.
		for _, kid := range tree.kidsOf(pid) {
			kill(kid)
		}
		if h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid); err == nil {
			_ = windows.TerminateProcess(h, 1)
			_ = windows.CloseHandle(h)
		}
	}
	kill(uint32(j.id)) //nolint:gosec // a pid
}

// processTree reads the system's processes, or none when it cannot. When each
// started is read only when asked, and kept for the snapshot's life.
func processTree() procTree {
	started := map[uint32]int64{}
	tree := procTree{children: map[uint32][]uint32{}, names: map[uint32]string{}, started: func(pid uint32) (int64, bool) {
		if at, ok := started[pid]; ok {
			return at, at != 0
		}
		at := processStarted(pid)
		started[pid] = at
		return at, at != 0
	}}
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

// processStarted is when a process started, in 100ns units since 1601, or 0
// when it cannot be opened.
func processStarted(pid uint32) int64 {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(h) //nolint:errcheck // a query handle
	var created, exited, kernel, user windows.Filetime
	if windows.GetProcessTimes(h, &created, &exited, &kernel, &user) != nil {
		return 0
	}
	return int64(created.HighDateTime)<<32 | int64(created.LowDateTime)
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
