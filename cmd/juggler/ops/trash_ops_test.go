//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"juggler/internal/ostrash"
)

// TestTrashIsTheUsersAlone asserts the trash tool is ClientOnly: nothing
// approves what it does, so the agent's entry must refuse it.
func TestTrashIsTheUsersAlone(t *testing.T) {
	if !trashRegistration.ClientOnly {
		t.Fatal("the trash tool is reachable from the agent's tool calls")
	}
}

// TestTrashMovesWhatItIsGivenAndRefusesTheRest asserts trash hands a file, a
// folder and a symlink to the OS trash — the link itself, not what it points
// at — and refuses the tree it works in, anything holding it, a volume's root,
// a path that climbs with "..", and a path that is not there, handing none of
// those to the trash.
func TestTrashMovesWhatItIsGivenAndRefusesTheRest(t *testing.T) {
	base := t.TempDir()
	project := filepath.Join(base, "project")
	bin := filepath.Join(base, "bin")
	for _, dir := range []string{filepath.Join(project, "folder", "inner"), bin} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []string{"a.txt", "folder/inner/b.txt", "kept.txt"} {
		if err := os.WriteFile(filepath.Join(project, file), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	linked := os.Symlink(filepath.Join(project, "kept.txt"), filepath.Join(project, "link")) == nil

	var trashed []string
	previous := ostrash.Replace(func(path string) error {
		trashed = append(trashed, path)
		return os.Rename(path, filepath.Join(bin, filepath.Base(path)))
	})
	t.Cleanup(func() { ostrash.Replace(previous) })

	ops := NewTrashOperations(NewPathScope(project, nil))
	trash := func(path string) error {
		_, err := ops.Execute(context.Background(), "trash", map[string]any{"path": path})
		return err
	}

	moved := []string{"a.txt", filepath.Join(project, "folder")}
	if linked {
		moved = append(moved, "link")
	}
	for _, path := range moved {
		if err := trash(path); err != nil {
			t.Fatalf("trash %s: %v", path, err)
		}
	}
	for _, gone := range []string{"a.txt", "folder", "link"} {
		if _, err := os.Lstat(filepath.Join(project, gone)); err == nil {
			t.Fatalf("%s is still in the project after it was trashed", gone)
		}
	}
	if _, err := os.Stat(filepath.Join(project, "kept.txt")); err != nil {
		t.Fatalf("trashing the link took what it points at too: %v", err)
	}

	before := len(trashed)
	for _, path := range []string{".", project, base, filepath.VolumeName(base) + string(filepath.Separator),
		"folder/../kept.txt", "missing.txt"} {
		if err := trash(path); err == nil {
			t.Fatalf("trash %q was allowed", path)
		}
	}
	if len(trashed) != before {
		t.Fatalf("a refused path reached the trash: %v", trashed[before:])
	}
	if _, err := os.Stat(filepath.Join(project, "kept.txt")); err != nil {
		t.Fatalf("a refused trash removed something: %v", err)
	}
}
