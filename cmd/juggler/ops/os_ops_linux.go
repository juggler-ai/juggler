//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !darwin && !windows

package ops

import (
	"net/url"
	"os/exec"
	"path/filepath"
)

// newOpenCmds opens a path with the user's default handler via xdg-open.
func newOpenCmds(path string) []launcher {
	return []launcher{xdgOpen(path)}
}

// xdgOpen hands a path to `xdg-open`, which documents its failures as exit
// codes — no handler for the type, or a path it could not act on. On a desktop
// it recognises it delegates and returns; on one it does not, it runs the
// handler itself in the foreground and exits only when that does.
func xdgOpen(path string) launcher {
	return launcher{cmd: exec.Command("xdg-open", path), exit: mayBecomeApp}
}

// newRevealCmds reveals a path in the file manager, best way first.
//
// The freedesktop way is org.freedesktop.FileManager1.ShowItems, which every
// major file manager implements (Nautilus, Dolphin, Nemo, Thunar) and which
// actually selects the file — the thing the button says it does.
// `--print-reply` is what makes it a question: without it dbus-send returns
// success whether or not anyone was listening, and there would be nothing to
// fall back from. With it, dbus-send returns with the reply, or fails when none
// comes within D-Bus's own reply timeout.
//
// Where no file manager answers that call, opening the containing directory is
// the universal equivalent: not a selection, but the folder the file is in.
func newRevealCmds(path string) []launcher {
	item := (&url.URL{Scheme: "file", Path: path}).String()
	return []launcher{
		{
			cmd: exec.Command(
				"dbus-send", "--session", "--print-reply",
				"--dest=org.freedesktop.FileManager1",
				"/org/freedesktop/FileManager1",
				"org.freedesktop.FileManager1.ShowItems",
				"array:string:"+item, "string:",
			),
			exit: exitsOnHandoff,
		},
		xdgOpen(filepath.Dir(path)),
	}
}
