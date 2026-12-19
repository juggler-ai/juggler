//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !windows

package term

import (
	"errors"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"

	"juggler/cmd/juggler/childcontain"
	"juggler/internal/jlog"
)

// unixProcess is a shell on a Unix pty. The shell leads a session of its own
// with the pty as its controlling terminal, which is what gives it job
// control, and what makes its process group the one to kill.
type unixProcess struct {
	cmd   *exec.Cmd
	pty   *os.File
	child *childcontain.Child
	once  sync.Once
	ended chan struct{} // closed once Wait has returned
}

// conptyBuild is 0: a shell here runs on a pty, not a ConPTY.
func conptyBuild() int { return 0 }

// startPlatformProcess starts cmd on a pty. A pty passes on what the shell
// prints and nothing more, so it never clears the screen: keepScreen asks for
// nothing it does not already do.
func startPlatformProcess(cmd *exec.Cmd, cols, rows int, _ bool) (process, error) {
	// Containment's parent-death signal where the kernel has one; the process
	// group it would also ask for is the session's own here, since a session
	// leader cannot be moved into a group.
	childcontain.Prepare(cmd)
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	attrs := cmd.SysProcAttr
	attrs.Setpgid = false
	attrs.Setsid = true
	attrs.Setctty = true
	f, err := pty.StartWithAttrs(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}, attrs) //nolint:gosec // clamped by clampSize
	if err != nil {
		return nil, err
	}
	child, err := childcontain.Adopt(cmd)
	if err != nil {
		jlog.Info("[Terminal] Containment of pid %d is incomplete: %v", cmd.Process.Pid, err)
	}
	return &unixProcess{cmd: cmd, pty: f, child: child, ended: make(chan struct{})}, nil
}

func (p *unixProcess) Read(b []byte) (int, error) {
	n, err := p.pty.Read(b)
	if errors.Is(err, syscall.EIO) {
		// What Linux says when the last process holding the terminal has gone.
		err = os.ErrClosed
	}
	return n, err
}

func (p *unixProcess) Write(b []byte) (int, error) { return p.pty.Write(b) }

func (p *unixProcess) Resize(cols, rows int) error {
	return pty.Setsize(p.pty, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}) //nolint:gosec // clamped by clampSize
}

func (p *unixProcess) Pid() int { return p.cmd.Process.Pid }

func (p *unixProcess) Wait() int {
	err := p.cmd.Wait()
	close(p.ended)
	p.child.Cleanup()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode()
	}
	if err != nil {
		return -1
	}
	return 0
}

func (p *unixProcess) Terminate() <-chan struct{} {
	// The session's process group is the shell's pid. Hang it up, as closing a
	// terminal window does, so a shell can write its history as it goes; kill
	// whatever is left of the group once the shell has gone, or if it does
	// not go.
	_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGHUP)
	gone := make(chan struct{})
	go func() {
		defer close(gone)
		select {
		case <-p.ended:
		case <-time.After(hangupGrace):
		}
		_ = p.child.Terminate()
	}()
	return gone
}

// hangupGrace is how long a hung-up shell has to exit before it is killed.
const hangupGrace = 2 * time.Second

func (p *unixProcess) Close() {
	p.once.Do(func() { _ = p.pty.Close() })
}

// Foreground is the terminal's foreground process group, when it is not the
// shell's own: a shell with job control puts each command it runs in a group
// of its own and hands it the terminal until it ends or is stopped.
func (p *unixProcess) Foreground() (job, bool) {
	// Through the raw connection: Fd would put the pty into blocking mode, and
	// a blocked Read would then outlast Close.
	raw, err := p.pty.SyscallConn()
	if err != nil {
		return job{}, false
	}
	pgid := 0
	ctlErr := raw.Control(func(fd uintptr) {
		pgid, err = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP)
	})
	if ctlErr != nil || err != nil || pgid <= 0 || pgid == p.cmd.Process.Pid {
		return job{}, false
	}
	return job{id: pgid, command: commandLineOf(pgid)}, true
}

func (p *unixProcess) Interrupt(j job) {
	if j.id > 0 && j.id != p.cmd.Process.Pid {
		_ = syscall.Kill(-j.id, syscall.SIGINT)
	}
}

func (p *unixProcess) KillJob(j job) {
	if j.id > 0 && j.id != p.cmd.Process.Pid {
		_ = syscall.Kill(-j.id, syscall.SIGKILL)
	}
}
