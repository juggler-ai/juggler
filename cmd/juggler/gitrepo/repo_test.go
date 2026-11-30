//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitrepo

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// standIn makes rel under root look like a repository to the search, which
// finds one by its `.git` alone.
func standIn(t *testing.T, root, rel string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(rel), ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
}

func TestCleanRelativeAcceptsPathsInside(t *testing.T) {
	tests := []struct{ in, want string }{
		{"", ""},
		{"main.go", "main.go"},
		{"web/js/app.js", "web/js/app.js"},
		{"  web/js/app.js  ", "web/js/app.js"},
		{"web/../web/js/app.js", "web/js/app.js"},
		{"web/./app.js", "web/app.js"},
	}
	for _, tc := range tests {
		got, ok := CleanRelative(tc.in)
		if !ok || got != tc.want {
			t.Errorf("CleanRelative(%q) = %q, %v; want %q, true", tc.in, got, ok, tc.want)
		}
	}
}

// Where a diff may be pointed is the whole of its security: it reads whatever
// it is given, so anything that leaves the anchor is refused outright rather
// than clamped back inside it.
//
// Every one of these is refused on every platform. What a path escapes to is a
// property of the client that sent it, not of the machine the server happens to
// run on, so a Windows path is refused by a Linux server and vice versa.
func TestCleanRelativeRefusesPathsOutside(t *testing.T) {
	for _, in := range []string{
		"/etc/passwd",
		"..",
		"../secrets",
		"web/../../secrets",
		".",
		`C:\Windows\system.ini`,
		"C:/Windows/system.ini",
		`web\js\app.js`,
		`\\server\share`,
		"//server/share",
		"web/\x00/app.js",
	} {
		if got, ok := CleanRelative(in); ok {
			t.Errorf("CleanRelative(%q) = %q, true; want refused", in, got)
		}
	}
}

// git looks upward for a repository when the directory it is handed is not one,
// so an ordinary subdirectory accepted as `repo` would answer from whatever
// repository sits above the project. Only directories discovery actually found
// are repositories.
func TestResolveRepoDirRefusesADirectoryThatIsNotARepo(t *testing.T) {
	root := t.TempDir()
	standIn(t, root, "nested")
	if err := os.MkdirAll(filepath.Join(root, "plain"), 0o750); err != nil {
		t.Fatal(err)
	}

	if _, ok := resolveRepoDir(t.Context(), root, "nested"); !ok {
		t.Error("refused a directory holding a .git")
	}
	if got, ok := resolveRepoDir(t.Context(), root, "plain"); ok {
		t.Errorf("resolveRepoDir(plain) = %q, true; want refused — it is not a repo", got)
	}
}

// A path can be lexically innocent and still leave the project by passing
// through a symlinked directory, which no amount of cleaning the string finds.
// A link at the end of the path is the one that is kept: it is a file to be
// described, and a diff reads its text rather than opening it.
func TestFileWithinRepoRefusesAPathThatLeavesThroughASymlink(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "repo")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{dir, outside} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(dir, "escape")); err != nil {
		t.Skipf("symlinks unavailable here: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	if !fileWithinRepo(filepath.Join(dir, "ordinary.go"), dir) {
		t.Error("refused an ordinary path inside the repo")
	}
	if fileWithinRepo(filepath.Join(dir, "escape", "secret.txt"), dir) {
		t.Error("accepted a path that leaves the repo through a symlinked directory")
	}
	if fileWithinRepo(dir, dir) {
		t.Error("accepted the directory itself as a file inside it")
	}
	// The link itself lives in the repo whatever it names, and naming something
	// outside is the fact about it worth reporting.
	if !fileWithinRepo(filepath.Join(dir, "escape"), dir) {
		t.Error("refused a link inside the repo for pointing out of it")
	}
}

// A search that stopped early is the other way a review comes back partial, and
// it says which ceiling it met rather than leaving the shortfall to be noticed.
func TestScanSaysWhereItStopped(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	standIn(t, root, "")
	standIn(t, root, "a")
	standIn(t, root, "b/c")

	t.Run("every repository", func(t *testing.T) {
		found := scan(t.Context(), root, scanLimits{maxRepos: 8, maxDirs: 64})
		if len(found.Repos) != 3 {
			t.Errorf("found %d repositories, want 3", len(found.Repos))
		}
		if len(found.Cut) != 0 {
			t.Errorf("Cut = %v, want nothing — the search reached the whole tree", found.Cut)
		}
	})
	t.Run("too many repositories", func(t *testing.T) {
		found := scan(t.Context(), root, scanLimits{maxRepos: 2, maxDirs: 64})
		if len(found.Repos) != 2 {
			t.Errorf("found %d repositories, want the 2 it was allowed", len(found.Repos))
		}
		if !strings.Contains(fmt.Sprint(found.Cut), "2 repositories") {
			t.Errorf("Cut = %v, want the repository ceiling named", found.Cut)
		}
	})
	t.Run("too many directories", func(t *testing.T) {
		found := scan(t.Context(), root, scanLimits{maxRepos: 8, maxDirs: 2})
		if !strings.Contains(fmt.Sprint(found.Cut), "2 directories") {
			t.Errorf("Cut = %v, want the directory ceiling named", found.Cut)
		}
	})
	// Juggler's own state is never a repository the user opened the project to
	// read, whatever the limits allow.
	t.Run("juggler's own state", func(t *testing.T) {
		standIn(t, root, ".juggler/workspace")
		for _, repo := range ScanForReview(t.Context(), root).Repos {
			if strings.Contains(repo, ".juggler") {
				t.Errorf("the search walked into %q", repo)
			}
		}
	})
}
