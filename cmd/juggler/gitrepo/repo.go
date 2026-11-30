//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package gitrepo says where the repositories under a project are, and which
// paths a client may name in them: the search for repositories (Repos, List,
// ScanForReview), the resolution of a client's `repo` and `path` to directories
// and files the server may read (ResolveRepo, FileInRepo), and what a
// repository's git directories say about it without running git where that can
// be avoided (GitDirs, Identity, OperationIn).
//
// It sits above gitcmd and below the packages that read a repository (gitview)
// and write one (gitops), which is where both of them learn where a repository
// is. It reads, and never writes.
package gitrepo

import (
	"context"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"juggler/cmd/juggler/msg"
)

// RequestError is a request refused for what it asked for — a path outside the
// root, a directory that is not a repository in it, a scope that names nothing —
// as distinct from a read git could not produce. The first is the asker's to fix
// and the second is not, so the two are told apart by type.
// Its text is a msg.Error, which Unwrap returns, so a handler can send the
// message for the client to show translated.
type RequestError struct{ err *msg.Error }

// Refuse is the RequestError that refuses a request with m.
func Refuse(m *msg.Error) *RequestError {
	return &RequestError{err: m}
}

// Error returns the refusal in English.
func (e *RequestError) Error() string {
	if e.err == nil {
		return ""
	}
	return e.err.Error()
}

// Unwrap returns the refusal's message as a *msg.Error.
func (e *RequestError) Unwrap() error {
	if e.err == nil {
		return nil
	}
	return e.err
}

// repoFindFresh is how long a repository found under a project is taken to be
// there without searching again. See resolveRepoDir for why that is safe.
const repoFindFresh = 10 * time.Second

// foundReposMax bounds how many found repositories are remembered. Only a
// repository a search found is remembered, so this is the number of
// repositories across every project the server reads rather than anything a
// client can grow by asking.
const foundReposMax = 1024

// foundKey names a remembered repository: the project root it was found under,
// and its path there.
type foundKey struct{ root, rel string }

// foundRepos remembers the repositories resolveRepoDir found, for
// repoFindFresh each. foundLock is held while it is read or written.
var (
	foundRepos = map[foundKey]repoFound{}
	foundLock  = make(chan struct{}, 1)
)

// ResolveRepo is the directory git runs in for the repository a client named by
// its path relative to root, or a *RequestError when root holds no such
// repository, or the context's error when the search ran out of time.
//
// Without that check an ordinary subdirectory is accepted, and git — which looks
// upward for a repository when the directory it is given is not one — answers
// from whatever repository sits above the project, which may be one the user
// never opened.
func ResolveRepo(ctx context.Context, root, repoRel string) (string, error) {
	rel, ok := CleanRelative(repoRel)
	if !ok {
		return "", Refuse(msg.NewError("Not a path inside the project: repo"))
	}
	dir, ok := resolveRepoDir(ctx, root, rel)
	if !ok {
		// Discovery that ran out of time finds nothing, which is not the same as
		// there being nothing to find. Reported as the latter it becomes a settled
		// fact about the project rather than the passing failure it is.
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", Refuse(msg.NewError("Not a repository in this project: repo"))
	}
	return dir, nil
}

// FileInRepo turns a client's repository-relative path into an absolute one
// inside dir, or refuses it with a *RequestError: empty, climbing out, or
// reaching out through a symbolic link (see fileWithinRepo).
func FileInRepo(dir, fileRel string) (string, error) {
	rel, ok := CleanRelative(fileRel)
	if !ok || rel == "" {
		return "", Refuse(msg.NewError("Not a path inside the repository: path"))
	}
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if !fileWithinRepo(abs, dir) {
		return "", Refuse(msg.NewError("Not a path inside the repository: path"))
	}
	return abs, nil
}

// resolveRepoDir is the search behind ResolveRepo.
//
// Every read of the git client starts here, so a repository found is
// remembered for repoFindFresh, and only one found: one that was not is
// searched for again on the next read, which is how a repository created a
// moment ago is found. What is remembered is checked again on every use, and
// cheaply — the directory still holds a `.git`, and still resolves to the
// place it did — so a repository deleted, or a directory swapped for a link to
// somewhere else, is refused at once, by the search it is sent back to. What
// the check cannot see is a repository the searches would no longer reach for
// their limits (one past the count they stop at, say), and that lasts no
// longer than the freshness.
//
// The git watcher (gitops) knows when a tree's repositories change, but it
// watches only the trees a client is watching, and lives above this package;
// the check on use is what makes a remembered repository safe, and the
// freshness only bounds the rare change it misses.
func resolveRepoDir(ctx context.Context, root, repoRel string) (string, bool) {
	dir := filepath.Join(root, filepath.FromSlash(repoRel))
	key := foundKey{root: root, rel: repoRel}
	if found, ok := recallFound(key); ok {
		if time.Since(found.at) < repoFindFresh && found.stillThere(dir) {
			return dir, true
		}
		forgetFound(key)
	}
	if !repoIsAmong(dir, List(ctx, root)) &&
		// The card's search skips the directories that cost the most to walk, and
		// the review's search does not — so a checkout under vendor/ can be listed
		// for review, and a file in it has to be openable from that list. The
		// thorough search is only paid for once the card's has said no.
		!repoIsAmong(dir, ScanForReview(ctx, root).Repos) {
		return "", false
	}
	rememberFound(key, repoFound{real: RealPath(dir), at: time.Now()})
	return dir, true
}

func recallFound(key foundKey) (repoFound, bool) {
	foundLock <- struct{}{}
	defer func() { <-foundLock }()
	found, ok := foundRepos[key]
	return found, ok
}

func forgetFound(key foundKey) {
	foundLock <- struct{}{}
	defer func() { <-foundLock }()
	delete(foundRepos, key)
}

// rememberFound keeps found under key. A full memo first lets go of what is no
// longer fresh, and of everything when that is not enough: forgetting a
// repository only costs the next read a search.
func rememberFound(key foundKey, found repoFound) {
	foundLock <- struct{}{}
	defer func() { <-foundLock }()
	if len(foundRepos) >= foundReposMax {
		for k, f := range foundRepos {
			if time.Since(f.at) >= repoFindFresh {
				delete(foundRepos, k)
			}
		}
		if len(foundRepos) >= foundReposMax {
			clear(foundRepos)
		}
	}
	foundRepos[key] = found
}

// repoFound is a repository a search found under a project: where it really
// is, and when it was found.
type repoFound struct {
	real string
	at   time.Time
}

// stillThere reports whether dir is still the repository that was found: the
// same place, and still holding the `.git` the search found it by.
func (f repoFound) stillThere(dir string) bool {
	if RealPath(dir) != f.real {
		return false
	}
	_, err := os.Lstat(filepath.Join(dir, ".git"))
	return err == nil
}

// repoIsAmong reports whether dir is one of the repositories found, comparing
// resolved paths so that two names for one place are one place.
func repoIsAmong(dir string, repos []string) bool {
	resolved := RealPath(dir)
	for _, found := range repos {
		if RealPath(found) == resolved {
			return true
		}
	}
	return false
}

// fileWithinRepo reports whether abs names a file inside dir.
//
// Every directory along the way is resolved, because a symlinked directory is
// how a lexically innocent path leaves the project, and resolving is the only
// way to find that out. The last component is deliberately not resolved: a link
// is a file a diff describes rather than opens, and resolving it would refuse to
// say anything at all about a link purely because of what it names. That is
// safe only because it is paired with the Lstat in gitview's untrackedDiff — the
// link's own text is read with Readlink, and nothing at the end of it is opened.
func fileWithinRepo(abs, dir string) bool {
	parent, realDir := RealPath(filepath.Dir(abs)), RealPath(dir)
	if parent == realDir {
		return true
	}
	return strings.HasPrefix(parent, realDir+string(filepath.Separator))
}

// CleanRelative normalises a client-supplied relative path and reports false for
// one that is absolute or climbs above where it is anchored. "" is allowed and
// means the anchor itself, which is how the root repository names itself.
//
// These paths are slash-separated whatever the client is, and they are judged
// here without the host's path rules: `filepath` answers for the machine the
// server happens to run on, which would make what escapes a property of the
// server rather than of the path. A backslash is refused outright for the same
// reason — folding it to a separator, which is what ToSlash does on Windows,
// turns `web\js\app.js` and `C:\Windows` into ordinary-looking relative paths
// that every check below then waves through.
func CleanRelative(raw string) (string, bool) {
	rel := strings.TrimSpace(raw)
	if rel == "" {
		return "", true
	}
	if strings.ContainsAny(rel, "\\\x00") || strings.HasPrefix(rel, "/") || hasDriveLetter(rel) {
		return "", false
	}
	cleaned := path.Clean(rel)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || cleaned == "." {
		return "", false
	}
	return cleaned, true
}

// hasDriveLetter reports whether a path opens with a Windows drive specifier
// such as "C:". It is absolute on Windows and names nothing anywhere else, so
// it is refused wherever the server is running.
func hasDriveLetter(p string) bool {
	if len(p) < 2 || p[1] != ':' {
		return false
	}
	return (p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')
}
