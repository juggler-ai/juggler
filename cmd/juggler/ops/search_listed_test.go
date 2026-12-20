//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestGrepListedPaths: given "paths", grep searches those files and no
// others — a gitignored one named outright included, one outside the root,
// missing or a folder passed over — and an empty list searches nothing,
// which is not the same as no list, which walks the tree.
func TestGrepListedPaths(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	for _, f := range []string{"a.go", "sub/b.go", "build/c.go"} {
		writeFile(t, filepath.Join(dir, filepath.FromSlash(f)), []byte("needle\n"))
	}
	writeFile(t, filepath.Join(dir, ".gitignore"), []byte("build/\n"))
	writeFile(t, filepath.Join(outside, "d.go"), []byte("needle\n"))
	ops := NewSearchOperations(NewPathScope(dir, nil))

	files := grepFiles(t, ops, map[string]any{"pattern": "needle", "paths": []any{
		"sub/b.go", "build/c.go", filepath.Join(outside, "d.go"), "../" + filepath.Base(outside) + "/d.go", "gone.go", "sub",
	}})
	if want := []string{"sub/b.go", "build/c.go"}; !slices.Equal(files, want) {
		t.Errorf("listed search matched %v, want %v", files, want)
	}

	if files := grepFiles(t, ops, map[string]any{"pattern": "needle", "paths": []any{}}); len(files) != 0 {
		t.Errorf("an empty list matched %v, want nothing", files)
	}

	files = grepFiles(t, ops, map[string]any{"pattern": "needle"})
	slices.Sort(files)
	if want := []string{"a.go", "sub/b.go"}; !slices.Equal(files, want) {
		t.Errorf("no list matched %v, want the walk's %v", files, want)
	}

	files = grepFiles(t, ops, map[string]any{"pattern": "needle", "include": "!**/b.go", "paths": []any{"a.go", "sub/b.go"}})
	if want := []string{"a.go"}; !slices.Equal(files, want) {
		t.Errorf("a listed search with an include matched %v, want %v", files, want)
	}

	if _, err := ops.grep(context.Background(), map[string]any{"pattern": "needle", "paths": "a.go"}); err == nil ||
		!strings.Contains(err.Error(), "paths must be a list") {
		t.Errorf("paths as a string: err = %v, want a list error", err)
	}
}
