//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"juggler/cmd/juggler/gitrepo"
)

// A watcher keys every tree of a repository by the directory they share, so two
// trees of one repository have to name it identically however each was reached:
// git spells a main tree's directory relative to it and a linked tree's common
// directory absolutely, through whatever symbolic links lie in between (macOS
// keeps its temporary directories under one).
func TestGitDirsOfAMainTreeAndItsLinkedWorktree(t *testing.T) {
	t.Parallel()
	p := newGitProject(t)
	p.write("a.txt", "one\n")
	p.commit("init")
	linked := filepath.Join(t.TempDir(), "linked")
	p.git("worktree", "add", "-q", "-b", "side", linked)

	mainGit, mainCommon, err := gitrepo.GitDirs(t.Context(), p.dir)
	if err != nil {
		t.Fatalf("gitrepo.GitDirs(main): %v", err)
	}
	linkedGit, linkedCommon, err := gitrepo.GitDirs(t.Context(), linked)
	if err != nil {
		t.Fatalf("gitrepo.GitDirs(linked): %v", err)
	}

	wantCommon := canonical(t, filepath.Join(p.dir, ".git"))
	if mainGit != wantCommon || mainCommon != wantCommon {
		t.Errorf("main tree: git dir %q, common dir %q; want both %q", mainGit, mainCommon, wantCommon)
	}
	if linkedCommon != mainCommon {
		t.Errorf("linked tree's common dir %q differs from the main tree's %q", linkedCommon, mainCommon)
	}
	if want := filepath.Join(wantCommon, "worktrees", "linked"); linkedGit != want {
		t.Errorf("linked tree's git dir = %q, want %q", linkedGit, want)
	}
}

// A directory that is no repository is said to be one, not answered with the
// repository above it or with nothing.
func TestGitDirsOutsideARepository(t *testing.T) {
	t.Parallel()
	if _, _, err := gitrepo.GitDirs(t.Context(), t.TempDir()); err == nil {
		t.Error("GitDirs succeeded in a directory that is no repository")
	}
}

// The watcher re-reads status whenever the index changes, so a status read that
// rewrote the index — even byte for byte, which still moves its timestamp and
// still fires the event — would have the watcher chasing its own tail. This is
// the one guarantee the watcher's loop rests on.
func TestGitStatusLeavesTheIndexAlone(t *testing.T) {
	t.Parallel()
	p := newGitProject(t)
	p.write("kept.txt", "one\ntwo\n")
	p.write("edited.txt", "one\n")
	p.commit("init")
	p.write("edited.txt", "one\nEDITED\n")
	p.write("untracked.txt", "new\n")
	// The same temptation TestGitReviewChangesNothingOnDisk sets up: stale stat
	// information git would like to refresh and write back.
	p.write("kept.txt", "one\ntwo\n")
	p.backdate("kept.txt")

	index := filepath.Join(p.dir, ".git", "index")
	// Backdating the index makes a rewrite visible at any filesystem timestamp
	// resolution: whatever git writes is stamped now.
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(index, old, old); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(index)
	if err != nil {
		t.Fatal(err)
	}

	if repos := p.card(); len(repos) != 1 || repos[0].Changed == 0 {
		t.Fatalf("the status read saw nothing to report: %+v", repos)
	}

	after, err := os.Stat(index)
	if err != nil {
		t.Fatal(err)
	}
	if !after.ModTime().Equal(before.ModTime()) || after.Size() != before.Size() {
		t.Errorf("the status read rewrote the index (%v, %d bytes → %v, %d bytes)",
			before.ModTime(), before.Size(), after.ModTime(), after.Size())
	}
}

// Repos is the card's own search, so the repositories a watcher reports changes
// in are named exactly as the card names them.
func TestReposNamesWhatTheCardNames(t *testing.T) {
	t.Parallel()
	p := newGitProject(t)
	p.write("a.txt", "x\n")
	p.commit("init")
	p.nested("libs/inner").write("b.txt", "y\n")

	var fromCard []string
	for _, repo := range p.card() {
		fromCard = append(fromCard, repo.Path)
	}
	var fromRepos []string
	for _, dir := range gitrepo.Repos(t.Context(), p.root) {
		fromRepos = append(fromRepos, gitrepo.RepoPath(p.root, dir))
	}
	if len(fromRepos) != 2 || len(fromCard) != 2 {
		t.Fatalf("Repos named %v, the card %v; want two each", fromRepos, fromCard)
	}
	for i := range fromCard {
		if fromCard[i] != fromRepos[i] {
			t.Errorf("Repos named %v, the card %v", fromRepos, fromCard)
			break
		}
	}
}

// A tree of more repositories than the card reads, some deeper than it reads,
// lists every one of them for the user to pick, reads the few near the top, and
// says which it did not read — and those it read are what a watcher watches.
func TestStatusListsEveryRepositoryAndReadsTheFirstFew(t *testing.T) {
	t.Parallel()
	p := newGitProject(t)
	p.write("a.txt", "x\n")
	p.commit("init")
	// Stand-ins: a `.git` file is what the search finds a submodule by. Git
	// cannot read them, which makes them Unread when read — not NotRead.
	stand := func(rel string) {
		dir := filepath.Join(p.root, filepath.FromSlash(rel))
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, ".git"), []byte("gitdir: nowhere\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	stand("a/b/c/d/deep")
	// How many the card reads is what gitrepo.ReadSet keeps of a long list of
	// repositories near the top.
	var shallow []string
	for i := range 1000 {
		shallow = append(shallow, filepath.Join(p.root, fmt.Sprintf("x%d", i)))
	}
	readMax := len(gitrepo.ReadSet(p.root, shallow))
	extra := readMax + 8
	for i := range extra {
		stand(fmt.Sprintf("pkgs/p%02d", i))
	}

	card := p.card()
	if len(card) != extra+2 {
		t.Fatalf("listed %d repositories, want every one of %d", len(card), extra+2)
	}
	var read, notRead []string
	for _, repo := range card {
		if repo.NotRead {
			notRead = append(notRead, repo.Path)
		} else {
			read = append(read, repo.Path)
		}
	}
	if len(read) != readMax || read[0] != "" {
		t.Errorf("read %d starting %q, want the root and the first %d after it", len(read), read[0], readMax-1)
	}
	if !slices.Contains(notRead, "a/b/c/d/deep") {
		t.Errorf("a repository deeper than the card reads was read: not read %v", notRead)
	}
	var watched []string
	for _, dir := range gitrepo.Repos(t.Context(), p.root) {
		watched = append(watched, gitrepo.RepoPath(p.root, dir))
	}
	if !slices.Equal(watched, read) {
		t.Errorf("Repos names %v, the card read %v", watched, read)
	}
}

// canonical resolves every symbolic link in an absolute path.
func canonical(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}
