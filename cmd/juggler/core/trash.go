//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"juggler/internal/atomicio"
	"juggler/internal/ostrash"
)

// trashOrRemove moves a conversation's folder to the OS trash, so the user can
// get back what they deleted, and removes it for good when that fails (no
// Finder, a network volume, an overlong path, a handle held in the folder):
// the folder is Juggler's own, and leaving it behind would keep the
// conversation. The removal outlasts a briefly held handle on Windows.
func trashOrRemove(path string) error {
	if err := moveToOSTrash(path); err == nil {
		return nil
	}
	return atomicio.RobustRemoveAll(path)
}

// moveToOSTrash is trashOrRemove's trip to the OS trash (DisableOSTrash).
var moveToOSTrash = ostrash.MoveToTrash

// DisableOSTrash makes every trashOrRemove from here on a permanent delete,
// for a process whose deletions are not the user's: a server under --test, or
// a test binary. The OS trash keeps what it is given until the user empties
// it, and is a shell operation that slows as it fills. Call it before the
// session manager is made.
func DisableOSTrash() {
	moveToOSTrash = func(string) error { return ostrash.ErrUnavailable }
}
