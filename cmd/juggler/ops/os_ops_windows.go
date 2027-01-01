//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package ops

import (
	"os/exec"

	"juggler/internal/sysopen"
)

// newOpenCmds opens a path with its default Windows handler, passed whole and
// never through cmd.exe, which would run whatever follows an "&" in a file name
// (see sysopen.Argv).
//
// The opener exits 0 whatever happens — where no association exists, Windows
// asks the user itself — so its exit says nothing, and starting it is all there
// is to know.
func newOpenCmds(path string) []launcher {
	argv := sysopen.Argv("windows", path)
	return []launcher{{cmd: exec.Command(argv[0], argv[1:]...), exit: exitSaysNothing}} //nolint:gosec // one argument, no shell
}

// newRevealCmds selects a path in Explorer. One way to ask, because Windows has
// one file manager. `explorer` returns a non-zero status as a matter of course,
// having done exactly what was asked, so reading it would report every
// successful reveal as a failure.
func newRevealCmds(path string) []launcher {
	return []launcher{{cmd: exec.Command("explorer", "/select,"+path), exit: exitSaysNothing}}
}
