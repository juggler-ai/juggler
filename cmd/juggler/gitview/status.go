//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package gitview reads the git state of a directory tree on this machine: every
// repository under it, the root one and any nested inside it, as the three views
// the app shows of a working tree — the status card's counts (Status), the
// review's complete file manifest (Review) and one file's diff (Diff).
//
// It knows nothing of projects, workspaces or HTTP. It is handed a root it may
// read, runs git there and nowhere above it, and answers in the shapes the API
// sends on unchanged. Which repositories a root holds, and which paths in them
// a request may name, is gitrepo's to say; a refusal is a *gitrepo.RequestError.
// Everything it does is a read (see gitCommand for what that takes), but for
// DropTurnSnapshot, the one ref it writes.
package gitview

import (
	"bytes"
	"context"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"juggler/cmd/juggler/gitrepo"

	"juggler/cmd/juggler/internal/gitclocks"
)

// The card's bounds. Which repositories it lists and reads is gitrepo's
// search (List, ReadSet); what it reads of each is bounded here.
const (
	gitStatusMaxFile = 200 // per repo, the most files listed individually
	gitStatusReaders = 4   // repositories whose status is read at once
)

// gitFileStatus is one file in a repository's working tree. Index and Worktree
// are porcelain status letters — "M", "A", "D", "?" and so on — where "." means
// that side is unmodified.
//
// A submodule's worktree "M" is any of three things, said by the Submodule*
// flags: its checkout is at another commit than the index records (the one
// change the superproject can stage), or it holds edits or untracked files of
// its own, which only a commit inside it can take.
type gitFileStatus struct {
	Path               string `json:"path"`
	OldPath            string `json:"oldPath,omitempty"`
	Index              string `json:"index"`
	Worktree           string `json:"worktree"`
	Conflicted         bool   `json:"conflicted,omitempty"`
	Submodule          bool   `json:"submodule,omitempty"`
	SubmoduleCommit    bool   `json:"submoduleCommit,omitempty"`
	SubmoduleModified  bool   `json:"submoduleModified,omitempty"`
	SubmoduleUntracked bool   `json:"submoduleUntracked,omitempty"`
	Added              *int   `json:"added,omitempty"`
	Removed            *int   `json:"removed,omitempty"`
}

// gitDiffstat is the numeric part of one `git diff --numstat` record. Binary
// files have no numeric record and therefore never masquerade as +0/-0.
type gitDiffstat struct {
	Added   int
	Removed int
}

// RepoStatus is one repository's summary. Path is relative to the project
// root ("" for the root repo itself), always forward-slashed. Files is bounded
// by whatever ceiling its caller asked for; Truncated says the tree holds more
// than the list shows and Total says how many. Changed, Staged and Total count
// the whole tree either way.
type RepoStatus struct {
	Path       string          `json:"path"`
	Changed    int             `json:"changed"` // files with working-tree changes (incl. untracked)
	Staged     int             `json:"staged"`  // files with staged (index) changes
	Conflicted int             `json:"conflicted"`
	Total      int             `json:"total"` // files git reported, listed or not
	Added      int             `json:"added"`
	Removed    int             `json:"removed"`
	Branch     string          `json:"branch"` // "" on a detached head or an unreadable ref
	Upstream   string          `json:"upstream"`
	Head       string          `json:"head"`
	Initial    bool            `json:"initial"`
	Ahead      int             `json:"ahead"`
	Behind     int             `json:"behind"`
	Stashes    int             `json:"stashes"`
	Detached   bool            `json:"detached"`
	Files      []gitFileStatus `json:"files"`
	Truncated  bool            `json:"truncated"`
	// Unread says the repository was found and its status could not be read —
	// git failed there, or the read ran out of time — so everything but Path is
	// unknown rather than clean.
	Unread bool `json:"unread,omitempty"`
	// NotRead says the repository is listed for the user to pick and was not
	// read: it lies past the few the card reads (gitrepo.Repos). Like Unread,
	// everything but Path is unknown rather than clean.
	NotRead bool `json:"notRead,omitempty"`
}

// Status lists the repositories under root and reports, for the few the card
// reads (gitrepo.Repos), each one's branch, divergence from its upstream,
// changed/staged counts and bounded file list — the status card's answer. The
// rest are listed NotRead: this is also the list of repositories the user can
// pick from, which a tree of dozens must not cut short, and reading them all on
// every change would cost more than any card is worth.
//
// It is best-effort: a repo whose `git status` fails or runs out of time (git
// missing, a broken checkout, a busy machine) is listed Unread rather than
// failing the whole answer, which is why it has no error to return. It is still
// listed, since a slow one is not a missing one.
//
// The repositories are read a few at a time, so one slow read — the root's
// asks every submodule as well — does not spend the budget the rest wait on.
func Status(ctx context.Context, root string) []RepoStatus {
	ctx, cancel := context.WithTimeout(ctx, gitclocks.Status.Budget)
	defer cancel()

	dirs := gitrepo.List(ctx, root)
	read := map[string]bool{}
	for _, dir := range gitrepo.ReadSet(root, dirs) {
		read[dir] = true
	}
	repos := make([]RepoStatus, len(dirs))
	slots := make(chan struct{}, gitStatusReaders)
	var wg sync.WaitGroup
	for i, dir := range dirs {
		if !read[dir] {
			repos[i] = RepoStatus{Path: gitrepo.RepoPath(root, dir), Files: []gitFileStatus{}, NotRead: true}
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			repos[i] = cardStatus(ctx, root, dir)
		}()
	}
	wg.Wait()

	// Root repo first, then nested repos alphabetically — stable ordering so the
	// card doesn't reshuffle between polls.
	sort.SliceStable(repos, func(i, j int) bool {
		return repos[i].Path < repos[j].Path
	})
	return repos
}

// cardStatus is one repository's line in Status: its summary, or Unread.
func cardStatus(ctx context.Context, root, dir string) RepoStatus {
	path := gitrepo.RepoPath(root, dir)
	status, err := repoStatus(ctx, dir, repoStatusOptions{maxFiles: gitStatusMaxFile, perCmd: gitclocks.Status.PerCmd})
	if err != nil {
		return RepoStatus{Path: path, Files: []gitFileStatus{}, Unread: true}
	}
	// Line counts are a nicety on a card and the whole point of a review, so
	// this is the one caller that can shrug at losing them.
	_ = repoDiffstats(ctx, dir, gitclocks.Status.PerCmd, &status)
	status.Path = path
	return status
}

// repoStatusOptions is how much of a repository's state the caller is asking
// for. The card wants a summary; a review wants the files themselves.
type repoStatusOptions struct {
	maxFiles int // files listed one by one before the list is cut

	// perCmd is one git command's clock, and every caller has to name one: the
	// same read is worth waiting different lengths of time for, so there is no
	// default here that would be right for both a card polled every twenty
	// seconds, which would rather be wrong than slow, and a review the user is
	// sitting in front of, which would rather be slow than wrong. Leaving it
	// unset is a budget of nothing, and reads that fail immediately.
	perCmd time.Duration

	// allUntracked names every untracked file instead of letting git collapse a
	// whole new directory into a single entry. It costs a full walk of every
	// untracked directory, and it is the difference between "somebody added
	// src/generated/" and a list of what is in it.
	allUntracked bool
}

// repoStatus runs git in dir and summarises the working tree. The error carries
// git's own complaint, because a caller that reports a repository it could not
// read has to say why. Path is left for the caller to fill in.
func repoStatus(ctx context.Context, dir string, opts repoStatusOptions) (RepoStatus, error) {
	// Porcelain v2 with --branch reports the branch, its upstream, ahead/behind
	// and per-file detail in one invocation. --show-stash adds the stash count to
	// that same header block. -z writes every path as its bytes, unquoted, and
	// ends each record with a NUL.
	args := []string{"status", "--porcelain=v2", "--branch", "--show-stash", "-z"}
	if opts.allUntracked {
		args = append(args, "--untracked-files=all")
	}
	out, err := gitRead(ctx, dir, opts.perCmd, gitDiffMaxMeta, args...)
	if err != nil {
		return RepoStatus{}, err
	}

	status := parseGitStatusV2(out.Kept)
	if opts.allUntracked {
		dropDirectoryEntries(&status)
	}
	// Status past the ceiling was never read, so nothing downstream can count it
	// either: the summary is short by an unknown amount and says so.
	if out.Truncated {
		status.Truncated = true
	}
	truncateGitFiles(&status, opts.maxFiles)
	return status, nil
}

// dropDirectoryEntries removes entries that name a directory rather than a file.
//
// Once git has been asked for every untracked file by name, the only thing it
// still reports as a directory is a repository it will not walk into — a nested
// checkout or a submodule. That repository is reviewed in its own right, so
// leaving the entry here lists the same tree twice, the second time under a path
// with no diff to show for it.
func dropDirectoryEntries(status *RepoStatus) {
	kept := status.Files[:0]
	for _, file := range status.Files {
		if file.Worktree == "?" && strings.HasSuffix(file.Path, "/") {
			status.Total--
			status.Changed--
			continue
		}
		kept = append(kept, file)
	}
	status.Files = kept
}

// repoDiffstats attaches line counts to a repository's files and totals them.
//
// One combined diff against the baseline answers what the checked-out files
// amount to, rather than separately reporting the index and worktree versions of
// a file — the same comparison a single file's diff is taken from, so a count
// here and a patch there can never disagree. Untracked and binary files have no
// honest line count and simply carry none.
func repoDiffstats(ctx context.Context, dir string, perCmd time.Duration, status *RepoStatus) error {
	base, err := gitDiffBase(ctx, dir, perCmd)
	if err != nil {
		return err
	}
	out, err := gitRead(ctx, dir, perCmd, gitDiffMaxMeta,
		worktreeAgainst(base).diffArgs("--find-renames", "--numstat", "-z")...)
	if err != nil {
		return err
	}
	applyGitDiffstats(status, parseGitNumstat(out.Kept))
	return nil
}

// truncateGitFiles bounds the files a summary lists one by one. The counts are
// left alone: "200 of 4000 files" is a useful thing to be able to say, and it
// needs the 4000. A ceiling of zero lists none of them, which is what is left
// for a repository reached after a shared budget was spent.
func truncateGitFiles(status *RepoStatus, maxFiles int) {
	if len(status.Files) <= maxFiles {
		return
	}
	if maxFiles < 0 {
		maxFiles = 0
	}
	status.Files = status.Files[:maxFiles]
	status.Truncated = true
}

// parseGitStatusV2 reads `git status --porcelain=v2 --branch -z` output: a
// NUL after every record, and every path as it is on disk, unquoted. A rename
// or copy is the one entry that takes two records, its original path the second.
//
// Header records carry the branch and its divergence. Entries are keyed by
// their first field: "1" ordinary changes, "2" renames/copies, "u" unmerged, "?"
// untracked. Each carries an XY status pair where X is the index state, Y the
// working-tree state, and "." means that side is unmodified — so the counts are
// the v1 counts, spelled with "." where v1 spelled a space.
//
// A record git did not write in a shape this understands is skipped rather than
// failing the repo: a summary that omits one file is worth more than no summary.
func parseGitStatusV2(out []byte) RepoStatus {
	status := RepoStatus{Files: []gitFileStatus{}}

	records := bytes.Split(out, []byte{0})
	for i := 0; i < len(records); i++ {
		line := string(records[i])
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "# ") {
			parseGitBranchHeader(line[2:], &status)
			continue
		}

		kind, rest, found := strings.Cut(line, " ")
		if !found {
			continue
		}

		var index, worktree, path, oldPath, sub string
		switch kind {
		case "?":
			// Untracked. v1 wrote "??": unmodified in the index, present in the
			// working tree, which is why it counts as changed and not as staged.
			index, worktree, path = ".", "?", rest
		case "1", "2", "u":
			xy, tail, ok := strings.Cut(rest, " ")
			if !ok || len(xy) != 2 {
				continue
			}
			index, worktree = string(xy[0]), string(xy[1])
			path = gitEntryPath(kind, tail)
			if kind == "2" {
				if i+1 >= len(records) {
					continue // a pass cut short between a rename and its original path
				}
				i++
				oldPath = string(records[i])
			}
			// The first field is the submodule state: "N..." for an ordinary
			// file, "S<c><m><u>" for a submodule — "C" its commit changed,
			// "M" it holds modified tracked files, "U" untracked ones, "." not.
			if state, _, _ := strings.Cut(tail, " "); len(state) == 4 && state[0] == 'S' {
				sub = state
			}
		default:
			continue
		}
		if path == "" {
			continue
		}

		status.Total++
		if kind == "u" {
			status.Conflicted++
		}
		if index != "." {
			status.Staged++
		}
		if worktree != "." {
			status.Changed++
		}
		status.Files = append(status.Files, gitFileStatus{
			Path:               path,
			OldPath:            oldPath,
			Index:              index,
			Worktree:           worktree,
			Conflicted:         kind == "u",
			Submodule:          sub != "",
			SubmoduleCommit:    sub != "" && sub[1] == 'C',
			SubmoduleModified:  sub != "" && sub[2] == 'M',
			SubmoduleUntracked: sub != "" && sub[3] == 'U',
		})
	}

	return status
}

// parseGitBranchHeader applies one "# branch.*" header to status. Anything else
// git puts in the header block is ignored.
func parseGitBranchHeader(header string, status *RepoStatus) {
	key, value, ok := strings.Cut(header, " ")
	if !ok {
		return
	}
	switch key {
	case "branch.oid":
		if value == "(initial)" {
			status.Initial = true
			return
		}
		status.Head = value
	case "branch.head":
		// A detached head is reported as the literal "(detached)", which is a
		// state rather than a name — so say so, and leave the name empty.
		if value == "(detached)" {
			status.Detached = true
			return
		}
		status.Branch = value
	case "branch.upstream":
		status.Upstream = value
	case "branch.ab":
		ahead, behind, cut := strings.Cut(value, " ")
		if !cut {
			return
		}
		status.Ahead = gitCount(ahead)
		status.Behind = gitCount(behind)
	case "stash":
		status.Stashes, _ = strconv.Atoi(value)
	}
}

// parseGitNumstat reads the NUL-delimited form of `git diff --numstat -z`.
// Rename records put an empty path after the two counts, followed by old and new
// path records. A binary file writes "-" for both counts and has no line stat.
func parseGitNumstat(out []byte) map[string]gitDiffstat {
	stats := make(map[string]gitDiffstat)
	records := bytes.Split(out, []byte{0})
	for i := 0; i < len(records); i++ {
		record := string(records[i])
		if record == "" {
			continue
		}
		fields := strings.SplitN(record, "\t", 3)
		if len(fields) != 3 {
			continue
		}
		added, addErr := strconv.Atoi(fields[0])
		removed, removeErr := strconv.Atoi(fields[1])
		if addErr != nil || removeErr != nil {
			if fields[2] == "" {
				// A binary file renamed: its two paths follow, and are paths
				// rather than records, whatever they hold.
				i += 2
			}
			continue
		}
		path := fields[2]
		if path == "" {
			// The old name is the next record and the current name the one after.
			if i+2 >= len(records) {
				continue
			}
			i += 2
			path = string(records[i])
		}
		if path != "" {
			stats[path] = gitDiffstat{Added: added, Removed: removed}
		}
	}
	return stats
}

// applyGitDiffstats attaches known line counts to listed files and totals them
// for the repository. Files omitted by the status bound still count in the
// repository total; untracked and binary files remain unknown rather than zero.
func applyGitDiffstats(status *RepoStatus, stats map[string]gitDiffstat) {
	for _, stat := range stats {
		status.Added += stat.Added
		status.Removed += stat.Removed
	}
	for i := range status.Files {
		stat, ok := stats[status.Files[i].Path]
		if !ok {
			continue
		}
		added, removed := stat.Added, stat.Removed
		status.Files[i].Added = &added
		status.Files[i].Removed = &removed
	}
}

// gitCount reads a signed "+3"/"-0" divergence count as a plain magnitude.
func gitCount(field string) int {
	n, err := strconv.Atoi(strings.TrimPrefix(field, "+"))
	if err != nil {
		return 0
	}
	if n < 0 {
		return -n
	}
	return n
}

// gitEntryPath pulls the path out of an entry record's tail: what follows its
// fixed-width fields, which hold no spaces, so the path is everything after
// the last of them. A rename or copy ("2") has one field more, and its
// original path in the record after.
func gitEntryPath(kind, tail string) string {
	fields := 6 // 1: <sub> <mH> <mI> <mW> <hH> <hI>
	switch kind {
	case "2":
		fields = 7 // plus <X><score>
	case "u":
		fields = 8 // <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3>
	}
	for i := 0; i < fields; i++ {
		_, rest, ok := strings.Cut(tail, " ")
		if !ok {
			return ""
		}
		tail = rest
	}
	return tail
}
