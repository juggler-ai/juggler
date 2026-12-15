//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// TestDirectorySizeTotalsTheTree asserts directorySize counts every regular
// file under the folder, hidden and nested ones included, counts the folders
// beneath it but not itself, and does not follow a symlink — one pointing back
// at the tree would otherwise count it twice.
func TestDirectorySizeTotalsTheTree(t *testing.T) {
	dir := t.TempDir()
	tree := filepath.Join(dir, "tree")
	write := func(rel string, n int) {
		t.Helper()
		full := filepath.Join(tree, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, make([]byte, n), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("a.txt", 100)
	write(".hidden", 20)
	write("sub/b.bin", 3000)
	write("sub/deeper/c", 4)
	if runtime.GOOS != "windows" {
		if err := os.Symlink(tree, filepath.Join(tree, "sub", "loop")); err != nil {
			t.Fatal(err)
		}
	}

	ops := NewTreeOperations(NewPathScope(dir, nil))
	got, err := ops.Execute(context.Background(), "directorySize", map[string]any{"path": "tree"})
	if err != nil {
		t.Fatalf("directorySize: %v", err)
	}
	res := got.(map[string]any)
	if res["bytes"] != int64(3124) || res["files"] != 4 || res["dirs"] != 2 {
		t.Fatalf("got bytes=%v files=%v dirs=%v, want 3124, 4, 2", res["bytes"], res["files"], res["dirs"])
	}
	if res["truncated"] != false || res["partial"] != false {
		t.Fatalf("a readable tree came back as a lower bound: %v", res)
	}

	if _, err := ops.Execute(context.Background(), "directorySize", map[string]any{"path": "tree/a.txt"}); err == nil {
		t.Fatal("a file was measured as a folder")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := ops.Execute(ctx, "directorySize", map[string]any{"path": "tree"}); err == nil {
		t.Fatal("a cancelled walk answered as if it had finished")
	}
}
