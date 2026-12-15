//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"juggler/cmd/juggler/gitview"
)

func TestDoctorHumanBytes(t *testing.T) {
	for n, want := range map[int64]string{
		512:               "512 B",
		1536:              "1.5 KB",
		1 << 30:           "1 GB",
		3*(1<<30) + 1<<29: "3.5 GB",
	} {
		if got := humanBytes(n); got != want {
			t.Errorf("humanBytes(%d) = %q, want %q", n, got, want)
		}
	}
}

func TestDoctorStorageFindsALargeBin(t *testing.T) {
	env := Env{ProjectState: t.TempDir()}
	trash := filepath.Join(env.ProjectState, "trash", "conv")
	if err := os.MkdirAll(trash, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := checkStorage(context.Background(), env); len(got) != 0 {
		t.Fatalf("an empty bin should say nothing, got %+v", got)
	}
	// A sparse file has the size without the disk use.
	f, err := os.Create(filepath.Join(trash, "doc.yjs"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(binWarnBytes + 1); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	got := checkStorage(context.Background(), env)
	if len(got) != 1 || got[0].ID != "storage.bin" {
		t.Fatalf("want one storage.bin finding, got %+v", got)
	}
}

func TestDoctorWorktreeFindings(t *testing.T) {
	got := worktreeFindings([]gitview.Worktree{
		{Path: "/p", Main: true},
		{Path: "/gone", Prunable: true, Branch: "feat"},
		{Path: "/usb", Prunable: true, Locked: true},
	})
	if len(got) != 1 || got[0].ID != "worktrees.prunable:/gone" || got[0].Fix.Command != "git worktree prune" {
		t.Errorf("want only the unlocked prunable tree, got %+v", got)
	}
}
