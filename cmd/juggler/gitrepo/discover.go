//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitrepo

import (
	"context"
	"io/fs"
	"path/filepath"
	"strings"

	"juggler/cmd/juggler/msg"
)

// The card's search. It lists every repository a pruned, capped walk finds, so
// the user can pick any of them, but the card reads only the few near the top
// — a git repo lives at the top of its tree, so a few levels catch the root
// repo and its direct submodules — since it reads them on every change. What
// the walk misses is what an explicit review is for.
const (
	scanMaxDepth = 4     // directory levels below the project root whose repos are read
	scanMaxRepos = 32    // the most repos read
	listMaxRepos = 256   // the most repos listed, read or not
	listMaxDirs  = 20000 // directories walked to list them
)

// The review's search. A review is asked for rather than polled, so it can
// afford a search the card cannot: nothing is skipped for being expensive, and
// whatever it still fails to reach is reported instead of dropped.
//
// reviewMaxRepos and reviewMaxDirs stop an unbounded walk of a tree nobody
// meant to hand over — a home directory opened as a project. The directory
// count is the one that binds in practice: it is roughly a large monorepo with
// its dependencies installed, reached in well under a second, and a project
// past it gets a manifest that says where the search stopped.
const (
	reviewMaxRepos = 64
	reviewMaxDirs  = 100000
)

// scanLimits bounds a search for repositories. The status card runs one on
// every poll and wants it cheap; an explicit review runs one when asked and
// wants it complete, settling for saying where it stopped.
type scanLimits struct {
	maxRepos int  // repositories named before the search gives up
	maxDirs  int  // directories visited before it gives up; 0 for no limit
	maxDepth int  // levels below the root it descends; 0 for no limit
	prune    bool // skip directories that are expensive to walk and rarely repositories
}

// Scan is what one search found, and each way it fell short of the whole tree
// — in the words the user reads, since a reader is what an incomplete answer
// needs. Cut being empty is the only thing that makes Repos the whole list, so
// the two travel together.
type Scan struct {
	Repos []string
	Cut   []msg.Message
}

// cut records a way the search fell short, once. A ceiling met a thousand times
// is one fact about the search and not a thousand of them.
func (s *Scan) cut(reason msg.Message) {
	for _, existing := range s.Cut {
		if existing.English() == reason.English() {
			return
		}
	}
	s.Cut = append(s.Cut, reason)
}

// scan walks the project tree and returns the absolute path of every directory
// holding a `.git` entry. `.git` is a directory in a normal repo and a file in a
// submodule or linked worktree, so both are recognised. The walk aborts
// promptly if ctx is cancelled (e.g. the client disconnected).
//
// Juggler's own state and git's internals are never walked into whatever the
// limits say: neither holds a repository anybody opened this project to read.
func scan(ctx context.Context, root string, limits scanLimits) Scan {
	found := Scan{Repos: []string{}}
	sep := string(filepath.Separator)
	dirs := 0

	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // unreadable entry — skip it, keep walking
		}
		if ctx.Err() != nil {
			found.cut(msg.New("The search for repositories ran out of time"))
			return filepath.SkipAll
		}
		if len(found.Repos) >= limits.maxRepos {
			found.cut(msg.New("Stopped after finding {count} repositories", "count", limits.maxRepos))
			return filepath.SkipAll
		}

		if !d.IsDir() {
			// A `.git` file marks a submodule or linked-worktree repo root.
			if d.Name() == ".git" {
				found.Repos = append(found.Repos, filepath.Dir(p))
			}
			return nil
		}

		name := d.Name()
		if name == ".git" {
			found.Repos = append(found.Repos, filepath.Dir(p))
			return fs.SkipDir // never descend into git internals
		}
		if p == root {
			return nil // always scan the root itself
		}
		if name == ".juggler" {
			return fs.SkipDir
		}

		dirs++
		if limits.maxDirs > 0 && dirs > limits.maxDirs {
			found.cut(msg.New("Stopped after searching {count} directories", "count", limits.maxDirs))
			return filepath.SkipAll
		}
		if limits.prune {
			// Large, slow, and almost never a repository the project was opened to
			// review — but "almost never" is why only the cheap search skips them.
			switch name {
			case "node_modules", "vendor", "dist", "build":
				return fs.SkipDir
			}
		}
		if limits.maxDepth > 0 {
			if rel, rerr := filepath.Rel(root, p); rerr == nil {
				if strings.Count(rel, sep)+1 >= limits.maxDepth {
					return fs.SkipDir
				}
			}
		}
		return nil
	})

	return found
}

// ScanForReview is the search a review runs — and the one ResolveRepo falls
// back on, because the two have to agree about which repositories exist. A
// manifest listing a repository whose files then cannot be opened is worse than
// one that never listed it.
func ScanForReview(ctx context.Context, root string) Scan {
	return scan(ctx, root, scanLimits{maxRepos: reviewMaxRepos, maxDirs: reviewMaxDirs})
}

// List is the search for the repositories the user can pick from: as deep as
// the tree goes, but pruned of the directories that cost the most to walk, and
// capped in repositories and in directories walked, since the card runs it on
// every change.
func List(ctx context.Context, root string) []string {
	return scan(ctx, root, scanLimits{
		maxRepos: listMaxRepos,
		maxDirs:  listMaxDirs,
		prune:    true,
	}).Repos
}

// ReadSet picks, from what List found, the repositories the card reads and the
// watcher watches: those near the top of the tree, scanMaxDepth levels at most,
// the first scanMaxRepos of them in the order the walk met them — the ones a
// shallow walk stopping at that many would find.
func ReadSet(root string, listed []string) []string {
	sep := string(filepath.Separator)
	out := []string{}
	for _, dir := range listed {
		if len(out) >= scanMaxRepos {
			break
		}
		rel, err := filepath.Rel(root, dir)
		if err != nil {
			continue
		}
		// The walk descends into a directory only above the depth limit, so only
		// a repository there has its `.git` seen.
		if rel == "." || strings.Count(rel, sep)+1 < scanMaxDepth {
			out = append(out, dir)
		}
	}
	return out
}

// Repos is every repository under root whose status the card reads (ReadSet of
// List) — not the longer list it names the rest in, unread — so a caller
// watching them watches what the card counts, and names each by RepoPath as the
// card does.
func Repos(ctx context.Context, root string) []string {
	return ReadSet(root, List(ctx, root))
}

// RepoPath names a repository found under root the way the card and the API do:
// relative, forward-slashed, and "" for the root repository itself.
func RepoPath(root, dir string) string {
	rel, err := filepath.Rel(root, dir)
	if err != nil || rel == "." {
		return ""
	}
	return filepath.ToSlash(rel)
}
