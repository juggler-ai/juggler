//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !windows

package ops

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// newShellCmd builds the command that runs an approved shell string through a
// POSIX shell. On Unix that shell is the local `sh` — the same syntax the
// command-approval analyser tokenises.
func newShellCmd(ctx context.Context, command string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "sh", "-c", command)
	takeGroupOnCancel(cmd)
	return cmd
}

// newPythonCmd builds the command that runs Python with the program supplied
// on stdin (caller sets cmd.Stdin).
func newPythonCmd(ctx context.Context) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "python3", "-")
	takeGroupOnCancel(cmd)
	return cmd
}

// groupCancelGrace is how long a cancelled command's process group has to
// answer the SIGTERM before what is left of it is SIGKILLed. It is the longest
// grace any stop policy gives (killPolicy), so it never cuts a policy's polite
// window short; while the leader is unreaped those policies escalate on their
// own clocks, and this is what reaches the members that outlive it.
const groupCancelGrace = streamKillGrace

// groupProbeInterval is how often a cancelled command's group is checked for
// members while its grace runs.
const groupProbeInterval = 25 * time.Millisecond

// takeGroupOnCancel replaces the kill os/exec performs when the command's
// context is done.
//
// Its default is Process.Kill: a SIGKILL to the shell alone. Everything the
// shell started stays in the process group setProcGroup made and is never
// signalled at all. When those children hold the output pipe, the wait for the
// pipe keeps the leader unreaped and the stop policies' escalations take the
// group in the end. When they do not — a dev server logging to a file, a
// daemon, anything under nohup — the dead shell is reaped at once, every
// escalation stands down because a reaped pid is no longer ours to name, and the
// work keeps running while the user is told it was stopped. The SIGKILL also
// lands before any polite signal, so nothing in the command ever gets a SIGTERM
// it could clean up on.
//
// So the cancel signals the group: SIGTERM at once, then SIGKILL after
// groupCancelGrace to whatever is still in it, whether or not the leader has
// been reaped by then.
//
// Naming the group after the leader is reaped is safe where naming the leader's
// pid would not be. The group id is the leader's pid, and neither Linux nor
// macOS hands out a pid that is still in use as a process group id: the id stays
// ours for as long as any member of the group lives, zombies included. The
// cancel begins only while the leader is unreaped, which proves the group is
// ours then, and the watch stops for good at the first probe that finds the
// group empty. For the SIGKILL to reach a stranger, the group would have to
// empty and the kernel would have to cycle through every other free pid between
// two probes groupProbeInterval apart.
func takeGroupOnCancel(cmd *exec.Cmd) {
	cmd.Cancel = func() error {
		// Signal(0) refuses once Wait has reaped the leader, and os/exec can
		// call this after that: then the group's id proves nothing, and the
		// cancel is late for a command that has already finished, as os/exec's
		// own kill would report.
		if err := cmd.Process.Signal(syscall.Signal(0)); errors.Is(err, os.ErrProcessDone) {
			return err
		}
		if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setpgid {
			// No group of its own to name, so the leader is all there is.
			return cmd.Process.Kill()
		}
		pgid := cmd.Process.Pid
		_ = syscall.Kill(-pgid, syscall.SIGTERM)
		go killGroupAfterGrace(pgid, groupCancelGrace)
		// nil leaves Wait reporting the command's own exit status rather than
		// an error of ours, as it did when the kill was os/exec's.
		return nil
	}
}

// terminateTree is a stop's polite signal: SIGTERM to the command's whole
// process group, and SIGKILL after grace to whatever is still in it, whether or
// not the leader has been reaped by then. A command already reaped is left
// alone: its pid, and so its group's id, may be someone else's.
//
// The stop cannot leave the group to the context's cancel (takeGroupOnCancel).
// That runs on os/exec's own goroutine, at no set time, and stands down once
// the leader is reaped — and a SIGTERM to the leader alone ends a shell that is
// only waiting on its children, whose spawner then reaps it. Whichever runs
// first decides, so on a loaded machine the children were never signalled at
// all and kept running behind a task reported as stopped.
func terminateTree(task stoppingTask, grace time.Duration) {
	select {
	case <-task.reaped:
		return
	default:
	}
	cmd := task.cmd
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setpgid {
		// No group of its own to name, so the leader is all there is.
		_ = cmd.Process.Signal(syscall.SIGTERM)
		return
	}
	pgid := cmd.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	go killGroupAfterGrace(pgid, grace)
}

// killGroupAfterGrace SIGKILLs process group pgid once grace has passed, unless
// a probe finds it empty first. A group found empty is never signalled again:
// from then on its id may be handed to a stranger.
func killGroupAfterGrace(pgid int, grace time.Duration) {
	deadline := time.NewTimer(grace)
	defer deadline.Stop()
	probe := time.NewTicker(groupProbeInterval)
	defer probe.Stop()
	for {
		select {
		case <-probe.C:
			if groupEmpty(pgid) {
				return
			}
		case <-deadline.C:
			if !groupEmpty(pgid) {
				_ = syscall.Kill(-pgid, syscall.SIGKILL)
			}
			return
		}
	}
}

// groupEmpty reports whether no process is left in group pgid. A member that
// cannot be signalled (EPERM) is still a member.
func groupEmpty(pgid int) bool {
	return errors.Is(syscall.Kill(-pgid, 0), syscall.ESRCH)
}

// shellEnv adapts the environment applyProjectEnv built to the shell the
// command runs in. The local sh reads it as it is; the Windows twin has to
// route it into WSL when WSL is the shell.
func shellEnv(_ *exec.Cmd, env []string, _ map[string]string) []string {
	return env
}

// setProcGroup puts the command in a process group of its own, which is what
// its cancel and every escalation name to reach all of its children.
func setProcGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// startContained starts a command whose whole process tree can later be killed
// together. On Unix the containment is the process group setProcGroup asked for
// before the command was built, so there is nothing left to do once it is
// running; the Windows twin has to place the tree in a job object here, which it
// can only do after the process exists.
func startContained(cmd *exec.Cmd) error {
	return cmd.Start()
}

// releaseContainment frees whatever held the command's tree. A process group
// costs nothing to leave behind, so this is a no-op; the Windows twin closes a
// job handle.
func releaseContainment(_ *exec.Cmd) {}

// killProcessGroup kills the process and all its children
func killProcessGroup(cmd *exec.Cmd) {
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}
