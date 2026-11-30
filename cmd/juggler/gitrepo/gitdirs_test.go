//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitrepo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/internal/gitclocks/gitclockstest"
)

// TestMain runs git with no settings but the ones the tests set themselves,
// from a HOME of the package's own, and lends every git clock enough time that
// none of them is what a test measures.
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "gitrepo-home-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	for k, v := range map[string]string{"GIT_CONFIG_NOSYSTEM": "1", "HOME": home, "XDG_CONFIG_HOME": filepath.Join(home, ".config")} {
		if err := os.Setenv(k, v); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
	restore := gitclockstest.Lend(time.Minute, 5*time.Minute)
	code := m.Run()
	restore()
	_ = os.RemoveAll(home)
	os.Exit(code)
}

// gitIn runs one git command in dir and fails the test if it could not.
func gitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.email=test@example.com", "-c", "user.name=Juggler Test", "-c", "commit.gpgsign=false"}, args...)...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
}

// What a repository's directories are is read off disk the way git reads it,
// and comes to what git says: a main tree, a linked worktree, and a tree whose
// .git is a file naming a directory elsewhere.
func TestIdentityMatchesGitDirs(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skipf("git is not installed here: %v", err)
	}
	dir := t.TempDir()
	gitIn(t, dir, "init", "-q")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gitIn(t, dir, "add", "-A")
	gitIn(t, dir, "commit", "-qm", "one")
	linked := filepath.Join(t.TempDir(), "linked")
	gitIn(t, dir, "worktree", "add", "-q", linked)
	separate := filepath.Join(t.TempDir(), "separate")
	gitIn(t, dir, "init", "-q", "--separate-git-dir", filepath.Join(t.TempDir(), "elsewhere.git"), separate)

	for _, d := range []string{dir, linked, separate} {
		gitDir, common, err := GitDirs(t.Context(), d)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := Identity(d)
		if !ok || got.gitDir != gitDir || got.commonDir != common {
			t.Errorf("%s: read as %+v (%v), git says %s and %s", d, got, ok, gitDir, common)
		}
	}
	if _, ok := Identity(t.TempDir()); ok {
		t.Error("a directory that is no repository has an identity")
	}
}
