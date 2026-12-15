//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package ostrash moves files and folders to the operating system's trash —
// the macOS Trash through the Finder, so Put Back works; the Windows Recycle
// Bin; the freedesktop trash elsewhere — and does nothing else. A move that
// cannot be made is an error, never a permanent delete: whether to delete
// instead is the caller's decision, and for a user's own files the answer is
// no.
package ostrash

import (
	"errors"
	"sync/atomic"
)

// ErrUnavailable is MoveToTrash's answer where there is no trash to move to: a
// macOS login with no Finder (ssh), a Linux desktop with no trash tool.
var ErrUnavailable = errors.New("there is no trash on this system to move it to")

// mover is what MoveToTrash calls: the platform's trash, unless Replace swapped it.
type mover func(path string) error

var move atomic.Pointer[mover]

func init() {
	fn := mover(moveToOSTrash)
	move.Store(&fn)
}

// MoveToTrash moves path — a file, a folder and everything in it, or a
// symlink as the link itself — to the OS trash. On success path no longer
// exists.
func MoveToTrash(path string) error {
	return (*move.Load())(path)
}

// Replace has every MoveToTrash from here on call fn instead, and returns what
// it replaced, for a process whose deletions are not the user's (a server
// under --test) and for tests. The OS trash keeps what it is given until the
// user empties it, and is a shell operation that slows as it fills.
func Replace(fn func(path string) error) func(path string) error {
	next := mover(fn)
	return *move.Swap(&next)
}
