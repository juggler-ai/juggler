//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import "io"

// process is a shell running in a pseudo-terminal: a Unix pty, or a ConPTY on
// Windows (process_unix.go, process_windows.go).
type process interface {
	// Read is what the shell prints; it fails once the terminal is closed.
	io.Reader
	// Write is typing.
	io.Writer
	Resize(cols, rows int) error
	Pid() int
	// Wait waits for the shell to exit and returns its exit code.
	Wait() int
	// Terminate kills the shell and everything it started. What it returns is
	// closed once they are gone: a shell given time to exit (one hung up) may
	// still be writing what it keeps, such as its history, until then.
	Terminate() <-chan struct{}
	// Close releases the terminal. Safe to call more than once.
	Close()
	// Foreground is the job the shell is running in the foreground — a command
	// typed at its prompt that has not finished — or false while the shell is
	// at its prompt, or when that cannot be told.
	Foreground() (job, bool)
	// Interrupt is Ctrl-C to a job; KillJob ends it and whatever it started,
	// leaving the shell. Both are safe to call for a job that has ended.
	Interrupt(job)
	KillJob(job)
}

// job is a command a shell is running in the foreground. On Unix id is its
// process group; on Windows the pid of the shell's child running it.
type job struct {
	id      int
	command string // its command line, or "" when that could not be read
}

// startProcess starts cmd in a new pseudo-terminal of the given size. A
// variable so tests can run a terminal on a process they script.
var startProcess = startPlatformProcess
