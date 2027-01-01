//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitrepo

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"juggler/cmd/juggler/gitcmd"
	"juggler/cmd/juggler/internal/gitclocks"
)

// GitDirs names the two directories git keeps a working tree's state in, each
// absolute with every symbolic link resolved. gitDir holds what belongs to this
// tree alone — HEAD, the index, the files of an operation in progress — and
// commonDir what every tree of the repository shares: refs, packed-refs, the
// stash, the configuration. In a main tree they are the same directory; in a
// linked worktree, whose `.git` is a file, gitDir is `<commonDir>/worktrees/<name>`.
//
// The links are resolved because the two are compared across trees: git spells a
// main tree's directory relative to the tree and a linked tree's common directory
// as the real path, so the same directory reached through a symbolic link (macOS
// keeps its temporary directories under one) would otherwise be two.
func GitDirs(ctx context.Context, dir string) (gitDir, commonDir string, err error) {
	out, err := gitcmd.Capture(ctx, dir, gitclocks.Status.PerCmd, 64*1024, gitDirsArgs...)
	if err != nil {
		return "", "", err
	}
	return parseGitDirs(dir, out.Kept)
}

// WriteDirs is GitDirs for a write: read off disk where it can be (see
// Identity), and otherwise asked of git on ctx alone, as the write's own
// commands are (gitcmd.Exec). GitDirs runs on the status card's clock, which a
// git that is merely slow on a busy machine outlives, and a write refused
// before it began because finding its repository took longer than a status
// card may wait is a write the user asked for and did not get.
func WriteDirs(ctx context.Context, dir string) (gitDir, commonDir string, err error) {
	if id, ok := Identity(dir); ok {
		return id.gitDir, id.commonDir, nil
	}
	res, err := gitcmd.Exec(ctx, gitcmd.Request{Dir: dir, Args: gitDirsArgs})
	if err != nil {
		return "", "", err
	}
	return parseGitDirs(dir, res.Stdout)
}

// gitDirsArgs asks git for a working tree's two directories, one per line.
var gitDirsArgs = []string{"rev-parse", "--git-dir", "--git-common-dir"}

// parseGitDirs reads what gitDirsArgs printed when run in dir.
func parseGitDirs(dir string, out []byte) (gitDir, commonDir string, err error) {
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	if len(lines) != 2 {
		return "", "", errors.New("git rev-parse named no git directory")
	}
	if gitDir, err = resolveGitDir(dir, lines[0]); err != nil {
		return "", "", err
	}
	if commonDir, err = resolveGitDir(dir, lines[1]); err != nil {
		return "", "", err
	}
	return gitDir, commonDir, nil
}

// DirsOf is GitDirs read off disk where it can be (see Identity), and asked of
// git where it cannot.
func DirsOf(ctx context.Context, dir string) (gitDir, commonDir string, err error) {
	if id, ok := Identity(dir); ok {
		return id.gitDir, id.commonDir, nil
	}
	return GitDirs(ctx, dir)
}

// resolveGitDir makes one directory rev-parse printed absolute and real. git
// prints it relative to the directory it ran in, or absolute.
func resolveGitDir(dir, printed string) (string, error) {
	if !filepath.IsAbs(printed) {
		printed = filepath.Join(dir, printed)
	}
	return filepath.EvalSymlinks(printed)
}

// ID names a repository by its two directories, as GitDirs does. It is
// comparable, which is what a cache keyed on a repository needs of it.
type ID struct{ gitDir, commonDir string }

// CommonDir is the directory every tree of the repository shares, where git
// reads info/exclude.
func (id ID) CommonDir() string { return id.commonDir }

// Identity reads the directories of the repository whose working tree is dir
// off disk, the way git finds them, so that a cached read can be keyed on them
// without running git: `.git` is the git directory, or a file naming it, and a
// `commondir` file in it names the common directory relative to it. Both come
// back absolute with their links resolved, as GitDirs gives them.
//
// The environment cannot point git elsewhere: gitcmd strips the variables that
// would. false is a repository this does not recognise; such a read is simply
// not cached.
func Identity(dir string) (ID, bool) {
	dotGit := filepath.Join(dir, ".git")
	info, err := os.Stat(dotGit)
	if err != nil {
		return ID{}, false
	}
	gitDir := dotGit
	if !info.IsDir() {
		named, ok := GitFile(dir)
		if !ok {
			return ID{}, false
		}
		gitDir = named
		if !filepath.IsAbs(gitDir) {
			gitDir = filepath.Join(dir, gitDir)
		}
	}
	if gitDir, err = filepath.EvalSymlinks(gitDir); err != nil {
		return ID{}, false
	}
	if _, err := os.Stat(filepath.Join(gitDir, "HEAD")); err != nil {
		return ID{}, false
	}
	common := gitDir
	if named, ok := readSmallFile(filepath.Join(gitDir, "commondir")); ok {
		if !filepath.IsAbs(named) {
			named = filepath.Join(gitDir, named)
		}
		if common, err = filepath.EvalSymlinks(named); err != nil {
			return ID{}, false
		}
	} else if _, err := os.Lstat(filepath.Join(gitDir, "commondir")); !errors.Is(err, fs.ErrNotExist) {
		return ID{}, false
	}
	return ID{gitDir: gitDir, commonDir: common}, true
}

// GitFile is the git directory named by dir's `.git` when that is a file, as
// a linked worktree's or a submodule's is: the path as written, relative to
// dir or absolute, and neither resolved nor checked to exist — a tree moved
// away from its repository still names where the repository was. false is a
// `.git` that is missing, a directory, or not a file git would read.
func GitFile(dir string) (string, bool) {
	dotGit := filepath.Join(dir, ".git")
	if info, err := os.Stat(dotGit); err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	named, ok := readSmallFile(dotGit)
	if !ok || !strings.HasPrefix(named, "gitdir: ") {
		return "", false
	}
	return filepath.FromSlash(strings.TrimPrefix(named, "gitdir: ")), true
}

// readSmallFile is the first line of one of git's own pointer files, which
// hold a path and nothing else.
func readSmallFile(p string) (string, bool) {
	f, err := os.Open(p) //nolint:gosec // a file of git's inside a repository the project holds
	if err != nil {
		return "", false
	}
	defer f.Close() //nolint:errcheck // read-only
	b, err := io.ReadAll(io.LimitReader(f, 64<<10))
	if err != nil {
		return "", false
	}
	line, _, _ := strings.Cut(string(b), "\n")
	line = strings.TrimRight(line, "\r")
	return line, line != ""
}

// IsObjectID reports whether s is a whole object id as git prints one: forty
// lowercase hex digits under SHA-1, sixty-four under SHA-256. Only such a name
// is fixed; an abbreviation can become ambiguous, and a ref can move.
func IsObjectID(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if (s[i] < '0' || s[i] > '9') && (s[i] < 'a' || s[i] > 'f') {
			return false
		}
	}
	return true
}
