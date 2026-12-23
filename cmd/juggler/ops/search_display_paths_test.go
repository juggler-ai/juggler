//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"os"
	"path/filepath"
	"testing"
)

// TestDisplayPathsThroughSymlinkedRoot: a root reached through a symlink (as
// macOS's /var is a link to /private/var) shows the same root-relative path
// for a file named by the link's path or by its resolved one, and a file
// beside the root shows the ../ path that leads to it.
func TestDisplayPathsThroughSymlinkedRoot(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(base, "real")
	writeFile(t, filepath.Join(real, "sub", "a.go"), []byte("x\n"))
	writeFile(t, filepath.Join(base, "beside", "b.go"), []byte("x\n"))
	link := filepath.Join(base, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Skipf("cannot create a directory symlink here: %v", err)
	}

	d := newDisplayPaths(link)
	for _, tc := range []struct{ abs, want string }{
		{filepath.Join(link, "sub", "a.go"), "sub/a.go"},
		{filepath.Join(real, "sub", "a.go"), "sub/a.go"},
		{filepath.Join(base, "beside", "b.go"), "../beside/b.go"},
	} {
		if got := d.rel(tc.abs); got != tc.want {
			t.Errorf("rel(%s) = %q, want %q", tc.abs, got, tc.want)
		}
	}
}
