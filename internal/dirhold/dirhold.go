//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package dirhold lets a folder be moved while this process watches folders
// inside it.
//
// On Windows a folder cannot be renamed, or moved to the Recycle Bin, while
// any handle is open on a folder inside it ("Access is denied"), and a
// directory watch is exactly such a handle. A watcher that holds directories
// registers here, and whatever moves a folder for the user asks every watcher
// to let go of that folder's subtree first. Elsewhere a watch never stands in
// the way of a move, and Release does nothing.
package dirhold

import (
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
)

// A Holder lets go of every directory it watches at or under dir, and returns
// what watches them again; the restore is called once the move is over,
// whether or not it happened, and must ignore directories that are gone.
type Holder func(dir string) (restore func())

var (
	nextID  atomic.Uint64
	holders sync.Map // uint64 -> Holder
)

// Register adds a holder, until the returned function is called.
func Register(h Holder) (unregister func()) {
	id := nextID.Add(1)
	holders.Store(id, h)
	return func() { holders.Delete(id) }
}

// Release asks every holder to let go of dir and everything under it, on a
// platform where a held directory blocks moving the folder around it. Call the
// returned function once the move is over.
func Release(dir string) (restore func()) {
	if runtime.GOOS != "windows" {
		return func() {}
	}
	var restores []func()
	holders.Range(func(_, h any) bool {
		restores = append(restores, h.(Holder)(dir))
		return true
	})
	return func() {
		for _, r := range restores {
			r()
		}
	}
}

// Within reports whether path is dir or lies under it, ignoring case where the
// file system does (Windows and macOS by default), and on Windows however
// either is spelled: one may come through an 8.3 short name (C:\Users\RUNNER~1,
// which TEMP often is) and the other through the long one.
func Within(path, dir string) bool {
	path, dir = filepath.Clean(longPath(path)), filepath.Clean(longPath(dir))
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		path, dir = strings.ToLower(path), strings.ToLower(dir)
	}
	if path == dir {
		return true
	}
	return strings.HasPrefix(path, strings.TrimSuffix(dir, string(filepath.Separator))+string(filepath.Separator))
}
