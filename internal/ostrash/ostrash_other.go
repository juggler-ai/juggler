//go:build !windows && !darwin

//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ostrash

import (
	"sync"

	gotrash "github.com/laurent22/go-trash"
)

// probeTrash serialises go-trash's first availability check. Its Linux build
// caches the probe result and the tool name in plain package globals with no
// synchronisation, so two concurrent first callers race — and a caller that
// sees the availability flag set before the tool name is written execs an
// empty command. Doing the first probe under a sync.Once orders every later
// read of those globals behind it.
var probeTrash sync.Once

// moveToOSTrash moves path to the OS trash through go-trash (gio/gvfs on Linux).
func moveToOSTrash(path string) error {
	probeTrash.Do(func() { gotrash.IsAvailable() })
	if !gotrash.IsAvailable() {
		return ErrUnavailable
	}
	_, err := gotrash.MoveToTrash(path)
	return err
}
