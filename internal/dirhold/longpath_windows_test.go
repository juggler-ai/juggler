//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package dirhold

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

// A folder watched through its 8.3 short name is the folder being moved
// through its long one, and the other way round: otherwise the watcher lets go
// of nothing and Windows refuses the move ("Access is denied").
func TestWithinSeesThroughShortNames(t *testing.T) {
	long := filepath.Join(t.TempDir(), "a folder with a long name")
	if err := os.MkdirAll(filepath.Join(long, "inside"), 0o755); err != nil {
		t.Fatal(err)
	}
	from, err := windows.UTF16PtrFromString(long)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]uint16, windows.MAX_PATH)
	n, err := windows.GetShortPathName(from, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 {
		t.Skipf("no short name to be had here: %v", err)
	}
	short := windows.UTF16ToString(buf[:n])
	if short == long {
		t.Skip("this volume makes no 8.3 short names")
	}
	if !Within(filepath.Join(short, "inside"), long) {
		t.Errorf("%s, by its short name, was not seen within %s", filepath.Join(short, "inside"), long)
	}
	if !Within(filepath.Join(long, "inside"), short) {
		t.Errorf("%s was not seen within %s, its short name", filepath.Join(long, "inside"), short)
	}
	if Within(long+"-other", short) {
		t.Errorf("a sibling folder was taken for one inside %s", short)
	}
}
