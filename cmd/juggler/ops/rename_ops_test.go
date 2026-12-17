//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// TestRenameIsTheUsersAlone asserts the rename tool is ClientOnly: nothing
// approves what it does, so the agent's entry must refuse it.
func TestRenameIsTheUsersAlone(t *testing.T) {
	if !renameRegistration.ClientOnly {
		t.Fatal("the rename tool is reachable from the agent's tool calls")
	}
}

// TestRenameRenamesInPlaceAndRefusesTheRest asserts rename gives a file, a
// folder and a symlink — the link itself, not what it points at — a new name
// in the folder they are in, lets a name change only its case, and refuses a
// name that is a path or no name at all, a name already taken, the tree it
// works in or anything holding it, a volume's root, a path that climbs with
// "..", and a path that is not there, changing nothing on disk for any of
// those.
func TestRenameRenamesInPlaceAndRefusesTheRest(t *testing.T) {
	base := t.TempDir()
	if real, err := filepath.EvalSymlinks(base); err == nil {
		base = real
	}
	project := filepath.Join(base, "project")
	if err := os.MkdirAll(filepath.Join(project, "folder", "inner"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"a.txt", "folder/inner/b.txt", "kept.txt", "Case.txt"} {
		if err := os.WriteFile(filepath.Join(project, file), []byte(file), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	linked := os.Symlink(filepath.Join(project, "kept.txt"), filepath.Join(project, "link")) == nil

	ops := NewRenameOperations(NewPathScope(project, nil))
	rename := func(path, name string) (any, error) {
		return ops.Execute(context.Background(), "rename", map[string]any{"path": path, "name": name})
	}
	names := func() []string {
		t.Helper()
		listed, err := os.ReadDir(project)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, entry := range listed {
			out = append(out, entry.Name())
		}
		return out
	}

	res, err := rename("a.txt", "z.txt")
	if err != nil {
		t.Fatalf("rename a.txt: %v", err)
	}
	if got, _ := res.(map[string]any)["path"].(string); got != filepath.Join(project, "z.txt") {
		t.Fatalf("rename answers with the new path, got %q", got)
	}
	if body, err := os.ReadFile(filepath.Join(project, "z.txt")); err != nil || string(body) != "a.txt" {
		t.Fatalf("a.txt was not renamed to z.txt: %q, %v", body, err)
	}
	if _, err := rename(filepath.Join(project, "folder"), "box"); err != nil {
		t.Fatalf("rename folder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(project, "box", "inner", "b.txt")); err != nil {
		t.Fatalf("the folder was not renamed with what it holds: %v", err)
	}
	if linked {
		if _, err := rename("link", "link2"); err != nil {
			t.Fatalf("rename link: %v", err)
		}
		if target, err := os.Readlink(filepath.Join(project, "link2")); err != nil || target != filepath.Join(project, "kept.txt") {
			t.Fatalf("the link itself was not renamed: %q, %v", target, err)
		}
	}
	if _, err := os.Stat(filepath.Join(project, "kept.txt")); err != nil {
		t.Fatalf("renaming the link moved what it points at: %v", err)
	}
	// On a case-insensitive disk the new name is "taken" by the file itself.
	if _, err := rename("Case.txt", "case.txt"); err != nil {
		t.Fatalf("a rename of only the case was refused: %v", err)
	}
	if !slices.Contains(names(), "case.txt") {
		t.Fatalf("Case.txt was not renamed to case.txt: %v", names())
	}

	before := names()
	for _, c := range []struct{ path, name string }{
		{"kept.txt", ""},
		{"kept.txt", "."},
		{"kept.txt", ".."},
		{"kept.txt", "box/kept.txt"},
		{"kept.txt", `box\kept.txt`},
		{"kept.txt", "z.txt"},
		{"kept.txt", "kept.txt"},
		{"box/../kept.txt", "other.txt"},
		{"missing.txt", "other.txt"},
		{".", "other"},
		{project, "other"},
		{base, "other"},
		{filepath.VolumeName(base) + string(filepath.Separator), "other"},
	} {
		if _, err := rename(c.path, c.name); err == nil {
			t.Fatalf("rename %q to %q was allowed", c.path, c.name)
		}
	}
	if after := names(); !slices.Equal(after, before) {
		t.Fatalf("a refused rename changed the project: %v, was %v", after, before)
	}
	if body, err := os.ReadFile(filepath.Join(project, "z.txt")); err != nil || string(body) != "a.txt" {
		t.Fatalf("a refused rename onto z.txt overwrote it: %q, %v", body, err)
	}
	if _, err := os.Stat(project); err != nil {
		t.Fatalf("a refused rename moved the project: %v", err)
	}
}
