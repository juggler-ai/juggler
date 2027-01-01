//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin

package ops

import "os/exec"

// newOpenCmds opens a path with its default macOS handler. `open` returns once
// LaunchServices has accepted the path, and exits non-zero only when it has
// refused it — no application for the type — so its exit is the answer.
func newOpenCmds(path string) []launcher {
	return []launcher{{cmd: exec.Command("open", path), exit: exitsOnHandoff}}
}

// newRevealCmds selects a path in Finder (-R reveals the item in its container).
// One way to ask, because macOS has one file manager; `open -R` refuses with a
// non-zero exit when there is nothing there to reveal.
func newRevealCmds(path string) []launcher {
	return []launcher{{cmd: exec.Command("open", "-R", path), exit: exitsOnHandoff}}
}
