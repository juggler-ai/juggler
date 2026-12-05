//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package app

import (
	"io"
	"os"
	"os/signal"
	"syscall"

	"juggler/internal/ingress"
)

// childLifecycle is a session child's half of ingress.LifecycleEnv: it
// prints a progress line as the child passes each stage of starting, of
// deciding whether to retire, and of stopping, by which its spawner tells a
// slow child from a wedged one, and
// it hears the spawner ask it to stop, by closing its standard input. For a
// launch whose spawner does not follow it, every method does nothing.
type childLifecycle struct {
	on bool
}

// newChildLifecycle returns the lifecycle of a launch, on when its spawner
// follows it.
func newChildLifecycle(on bool) *childLifecycle {
	if on {
		// The lines go down a pipe to the spawner. Once it has gone, a line
		// written to standard output would end this process with SIGPIPE,
		// partway through its teardown; with SIGPIPE notified, the write
		// fails instead.
		signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	}
	return &childLifecycle{on: on}
}

// progress tells the spawner the child has reached stage.
func (l *childLifecycle) progress(stage string) {
	if l == nil || !l.on {
		return
	}
	// One write, which os.File serialises with every other, so a line is
	// never interleaved with another.
	_, _ = os.Stdout.WriteString(ingress.ProgressPrefix + stage + "\n")
}

// stopRequested returns a channel that closes once the spawner asks the
// child to stop, by closing its standard input; nil, never ready, when the
// spawner does not follow it.
func (l *childLifecycle) stopRequested() <-chan struct{} {
	if l == nil || !l.on {
		return nil
	}
	asked := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		close(asked)
	}()
	return asked
}
