//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package term

import "strings"

// procTree is the system's processes as Windows lists them, which is how a
// shell's job is found there (process_windows.go). Kept apart from reading
// them so that finding the job is tested against a tree a test builds.
type procTree struct {
	children map[uint32][]uint32 // every process's children, in the order listed: roughly the order they started
	names    map[uint32]string   // every process's executable name
	// started is when a process started, in any unit that orders, or false
	// when that cannot be read. Asked of a shell and its children only: on
	// Windows it means opening each.
	started func(pid uint32) (int64, bool)
}

// consoleHelpers are processes a console or WSL keeps beside a shell, which
// are never a command typed at it, by lower-case executable name.
var consoleHelpers = map[string]bool{
	"conhost.exe": true, "openconsole.exe": true, "wslhost.exe": true, "wslrelay.exe": true,
}

// foreground is the job a shell is running: a console has no foreground job
// to ask about, so whatever the shell started and has not seen end is taken
// to be what it is running — but only what it started. A launcher that
// started the real shell is looked through: a shell whose only child has its
// own name is taken to be one, as Git for Windows' bin\bash.exe is, and the
// child to be the shell. Helpers the console keeps are left out, and so is a
// process older than its parent: Windows lists the parent a process had, and
// a pid reused by the shell inherits an earlier holder's orphans.
func (t procTree) foreground(shell uint32) (job, bool) {
	if kids := t.kidsOf(shell); len(kids) == 1 && strings.EqualFold(t.names[kids[0]], t.names[shell]) {
		shell = kids[0]
	}
	kids := t.kidsOf(shell)
	if len(kids) == 0 {
		return job{}, false
	}
	// The last listed is the likeliest to be the command typed last. What it
	// is called is what it runs: a shell that forks before starting a command,
	// as Git Bash's does, has the fork's name, not the command's.
	child := kids[len(kids)-1]
	named := child
	for {
		below := t.kidsOf(named)
		if len(below) != 1 {
			break
		}
		named = below[0]
	}
	return job{id: int(child), command: joinArgs([]string{t.names[named]})}, true
}

// kidsOf is what pid started that may be a command: its children, less the
// console's helpers and any that started before it did.
func (t procTree) kidsOf(pid uint32) []uint32 {
	var out []uint32
	for _, kid := range t.children[pid] {
		if consoleHelpers[strings.ToLower(t.names[kid])] || t.olderThan(kid, pid) {
			continue
		}
		out = append(out, kid)
	}
	return out
}

// olderThan reports whether a started before b, when both can be told.
func (t procTree) olderThan(a, b uint32) bool {
	if t.started == nil {
		return false
	}
	at, okA := t.started(a)
	bt, okB := t.started(b)
	return okA && okB && at < bt
}
