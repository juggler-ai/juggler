//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"context"
	"errors"
	"sort"
	"strings"

	"juggler/cmd/juggler/gitcmd"
	"juggler/cmd/juggler/gitrepo"
	"juggler/cmd/juggler/msg"

	"juggler/cmd/juggler/internal/gitclocks"
)

// Review bounds. A review is asked for rather than polled, so it can afford a
// search the card cannot (gitrepo.ScanForReview): nothing is skipped for being
// expensive, and whatever it still fails to reach is reported instead of
// dropped. Its clocks are gitclocks.Review.
const (
	// gitReviewMaxFiles is the most files the response lists, spent across every
	// repository in it. A ceiling on each repository separately would bound
	// nothing: the number of repositories is itself a ceiling and not a one. Far
	// past what anybody reviews in a sitting, which is what makes it a guard on
	// the size of the response rather than an opinion about the work.
	gitReviewMaxFiles = 5000
)

// gitReviewRepo is one repository in the manifest: everything the card reports
// about it, plus whether this is the whole story and what went wrong when it is
// not. A repository git could not read is still listed — the user is owed the
// knowledge that it is there and unreviewed.
//
// Base and Target are the object ids the scope resolved to here, for any scope
// but the default: the old side, and the new side when it is a commit rather
// than the working tree or the index. BaseName is the branch @branch settled on.
type gitReviewRepo struct {
	RepoStatus
	Complete bool   `json:"complete"`
	Error    string `json:"error,omitempty"`
	Base     string `json:"base,omitempty"`
	Target   string `json:"target,omitempty"`
	BaseName string `json:"baseName,omitempty"`
}

// Manifest is the file manifest a deliberate review works from.
//
// Complete is the claim the whole review exists to make honestly. Ceilings and
// failures are unavoidable; presenting what they left behind as the complete
// working tree is not, so each one names itself in Warnings and Complete goes
// false. Partial results stay in the answer — they are worth reading, they are
// just not everything. Scope says what was compared.
//
// Warnings are English; WarningMessages are the same warnings, in the same
// order, as messages for the client to show translated. What git said and the
// names of repositories are data inside them, shown as they came.
//
// GitMissing is set when repositories were found but this machine has no git
// to read them with (gitcmd.Available): the one failure that is every
// repository's at once, and the one the user fixes outside the app, so it is
// said once, with what to install, rather than once per repository in git's
// absent words.
//
// Without lists the repositories left out because they do not have a revision
// the scope names (see Review), by path, sorted.
type Manifest struct {
	Complete        bool            `json:"complete"`
	Warnings        []string        `json:"warnings"`
	WarningMessages []msg.Message   `json:"warningMessages,omitempty"`
	GitMissing      *msg.Message    `json:"gitMissing,omitempty"`
	Scope           ScopeInfo       `json:"scope"`
	Repos           []gitReviewRepo `json:"repos"`
	Without         []string        `json:"without,omitempty"`
}

// warn records something the review could not reach, once. A warning and an
// incomplete review are the same statement made twice, so they are made in one
// place: there is no way to add the first without the second.
func (resp *Manifest) warn(m msg.Message) {
	text := m.English()
	for _, existing := range resp.Warnings {
		if existing == text {
			return
		}
	}
	resp.Warnings = append(resp.Warnings, text)
	resp.WarningMessages = append(resp.WarningMessages, m)
	resp.Complete = false
}

// Review reads every repository under root and every file in each of them,
// freshly.
//
// This is the card's question asked in earnest. The card is a number in the
// corner of a window, polled every twenty seconds, and it can afford to skip a
// repository that was slow or a directory that is usually enormous. A review is
// what the user reads before telling the agent what to fix, and a file missing
// from it is a change that never gets reviewed — so nothing is quietly left out
// here, and what cannot be included says so. That is also why it returns no
// error: a failure is part of the manifest, named in its Warnings.
//
// The scope is resolved in each repository separately. The zero Scope is the
// working tree against HEAD. A revision the scope names — a commit id above
// all — usually lives in one repository of many, and a repository without it
// has nothing in that comparison rather than failing to show it: so while any
// repository has it, those without are left out and named in Without. Only
// when none has it is it a failure, said once per revision.
func Review(ctx context.Context, root string, scope Scope) Manifest {
	ctx, cancel := context.WithTimeout(ctx, gitclocks.Review.Budget)
	defer cancel()

	resp := Manifest{Complete: true, Warnings: []string{}, Scope: scope.Info(), Repos: []gitReviewRepo{}}

	scan := gitrepo.ScanForReview(ctx, root)
	for _, reason := range scan.Cut {
		resp.warn(reason)
	}
	if err := gitcmd.Available(); err != nil && len(scan.Repos) > 0 {
		// Each repository is still listed, unread, so a manifest never says
		// there is nothing here when there is something it cannot read.
		missing := gitcmd.MissingMessage()
		resp.GitMissing = &missing
		resp.Complete = false
		for _, dir := range scan.Repos {
			rel := gitrepo.RepoPath(root, dir)
			resp.Repos = append(resp.Repos, gitReviewRepo{RepoStatus: RepoStatus{Path: rel, Files: []gitFileStatus{}}, Error: err.Error()})
		}
		sort.SliceStable(resp.Repos, func(i, j int) bool { return resp.Repos[i].Path < resp.Repos[j].Path })
		return resp
	}
	budget := gitReviewMaxFiles
	missing := map[string]string{}
	for _, dir := range scan.Repos {
		repo, rev := reviewRepo(ctx, root, dir, scope, budget, &resp)
		budget -= len(repo.Files)
		resp.Repos = append(resp.Repos, repo)
		if rev != "" {
			missing[repo.Path] = rev
		}
	}
	resp.settleMissing(missing)

	// Root repository first, then nested ones alphabetically. A manifest is
	// scrolled and returned to, so the order it lists things in has to be a
	// property of the project rather than of the order a walk happened to find
	// them in.
	sort.SliceStable(resp.Repos, func(i, j int) bool {
		return resp.Repos[i].Path < resp.Repos[j].Path
	})
	return resp
}

// ReviewRepo is Review of the one repository at repoRel under root ("" the
// root's own): what a comparison of commits browsed in that repository asks,
// which no other repository has any part in. Naming no repository is its
// error, a *gitrepo.RequestError; a failure to read it is, as in Review, part
// of the manifest.
func ReviewRepo(ctx context.Context, root, repoRel string, scope Scope) (Manifest, error) {
	ctx, cancel := context.WithTimeout(ctx, gitclocks.Review.Budget)
	defer cancel()

	resp := Manifest{Complete: true, Warnings: []string{}, Scope: scope.Info(), Repos: []gitReviewRepo{}}
	dir, err := gitrepo.ResolveRepo(ctx, root, repoRel)
	if err != nil {
		return resp, err
	}
	if err := gitcmd.Available(); err != nil {
		missing := gitcmd.MissingMessage()
		resp.GitMissing = &missing
		resp.Complete = false
		resp.Repos = append(resp.Repos, gitReviewRepo{RepoStatus: RepoStatus{Path: gitrepo.RepoPath(root, dir), Files: []gitFileStatus{}}, Error: err.Error()})
		return resp, nil
	}
	repo, rev := reviewRepo(ctx, root, dir, scope, gitReviewMaxFiles, &resp)
	resp.Repos = append(resp.Repos, repo)
	if rev != "" {
		resp.settleMissing(map[string]string{repo.Path: rev})
	}
	return resp, nil
}

// settleMissing decides what the repositories without a revision the scope
// names (path → the revision) come to: left out and listed in Without while
// any other repository was compared, else each missing revision one warning,
// with the repositories still listed, each saying so.
func (resp *Manifest) settleMissing(missing map[string]string) {
	if len(missing) == 0 {
		return
	}
	if len(missing) < len(resp.Repos) {
		kept := resp.Repos[:0]
		for _, repo := range resp.Repos {
			if _, out := missing[repo.Path]; out {
				resp.Without = append(resp.Without, repo.Path)
				continue
			}
			kept = append(kept, repo)
		}
		resp.Repos = kept
		sort.Strings(resp.Without)
		return
	}
	revs := make([]string, 0, len(missing))
	for _, rev := range missing {
		revs = append(revs, rev)
	}
	sort.Strings(revs)
	for _, rev := range revs {
		resp.warn(msg.New("Unknown revision {revision}", "revision", rev))
	}
}

// reviewRepo reads one repository, listing at most budget of its files and
// recording against the manifest whatever it could not establish — except a
// revision the scope names that the repository does not have, which it
// returns for the caller to settle (settleMissing), since what that means
// depends on the other repositories.
func reviewRepo(ctx context.Context, root, dir string, scope Scope, budget int, resp *Manifest) (gitReviewRepo, string) {
	rel := gitrepo.RepoPath(root, dir)
	repo := gitReviewRepo{
		RepoStatus: RepoStatus{Path: rel, Files: []gitFileStatus{}},
		Complete:   true,
	}

	// Status is read whatever the scope: it is where the branch, its upstream
	// and the untracked files come from. Only the default scope's file list is
	// status's own, so any other reads all of it before choosing.
	listed := budget
	if !scope.IsDefault() {
		listed = gitReviewMaxFiles
	}
	status, err := repoStatus(ctx, dir, repoStatusOptions{maxFiles: listed, allUntracked: true, perCmd: gitclocks.Review.PerCmd})
	if err != nil {
		repo.Complete = false
		repo.Error = gitReviewFailure(err)
		resp.warn(msg.New("Couldn't read {where, select, root {the project repository} other {{repo}}}: {detail}",
			append(repoParams(rel), "detail", repo.Error)...))
		return repo, ""
	}
	status.Path = rel
	repo.RepoStatus = status

	if !scope.IsDefault() {
		return repo, reviewScopedRepo(ctx, dir, scope, budget, &repo, resp)
	}

	if status.Truncated {
		repo.Complete = false
		switch {
		case status.Total > len(status.Files):
			resp.warn(filesListedWarning(rel, len(status.Files), status.Total))
		default:
			resp.warn(msg.New("{where, select, root {the project repository} other {{repo}}}: more changes than could be read in one pass",
				repoParams(rel)...))
		}
	}

	// A repository whose lines could not be counted is not a repository that did
	// not change, and zero is what both look like. Only the warning separates
	// them, so the count failing has to produce one.
	if err := repoDiffstats(ctx, dir, gitclocks.Review.PerCmd, &repo.RepoStatus); err != nil {
		repo.Complete = false
		resp.warn(countFailedWarning(rel, err))
	}

	// One order for the files, whoever listed them and however many refreshes
	// later: a comment is attached to a row the user found by looking, and the
	// row has to still be where they left it.
	sort.SliceStable(repo.Files, func(i, j int) bool {
		return repo.Files[i].Path < repo.Files[j].Path
	})
	return repo, ""
}

// reviewScopedRepo replaces the file list status gave with the one the scope
// describes, and counts its lines the same way. repo holds status's answer on
// the way in. A revision the scope names that this repository does not have is
// returned, unwarned, for reviewRepo's caller to settle.
func reviewScopedRepo(ctx context.Context, dir string, scope Scope, budget int, repo *gitReviewRepo, resp *Manifest) string {
	rel := repo.Path
	status := repo.RepoStatus
	repo.Files, repo.Total, repo.Changed, repo.Staged, repo.Conflicted = []gitFileStatus{}, 0, 0, 0, 0
	repo.Truncated = false

	resolved, err := resolveScope(ctx, dir, scope, gitclocks.Review.PerCmd)
	if err != nil {
		repo.Complete = false
		repo.Error = gitReviewFailure(err)
		var absent *missingRevision
		if errors.As(err, &absent) {
			return absent.rev
		}
		resp.warn(msg.New("Couldn't compare {where, select, root {the project repository} other {{repo}}}: {detail}",
			append(repoParams(rel), "detail", repo.Error)...))
		return ""
	}
	repo.Base, repo.Target, repo.BaseName = resolved.base, resolved.target, resolved.baseName
	if resolved.base == "HEAD" {
		repo.Base = status.Head
	}

	files, err := scopedFiles(ctx, dir, resolved, status)
	if err != nil {
		repo.Complete = false
		repo.Error = gitReviewFailure(err)
		resp.warn(msg.New("Couldn't read {where, select, root {the project repository} other {{repo}}}: {detail}",
			append(repoParams(rel), "detail", repo.Error)...))
		return ""
	}
	for _, file := range files {
		repo.Total++
		if file.Index != "." {
			repo.Staged++
		}
		if file.Worktree != "." {
			repo.Changed++
		}
		if file.Conflicted {
			repo.Conflicted++
		}
	}
	sort.SliceStable(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	repo.Files = files
	truncateGitFiles(&repo.RepoStatus, budget)
	if repo.Truncated {
		repo.Complete = false
		resp.warn(filesListedWarning(rel, len(repo.Files), repo.Total))
	}

	out, err := gitRead(ctx, dir, gitclocks.Review.PerCmd, gitDiffMaxMeta,
		resolved.diffArgs("--find-renames", "--numstat", "-z")...)
	if err != nil {
		repo.Complete = false
		resp.warn(countFailedWarning(rel, err))
		return ""
	}
	applyGitDiffstats(&repo.RepoStatus, parseGitNumstat(out.Kept))
	return ""
}

// scopedFiles lists the files a scope compares, lettered the way status letters
// them: a change between the index and a commit on the index side, any other on
// the working-tree side — which is where a reader of the two-letter code looks
// for "this changed".
//
// The working tree against the index is read off status, which has refreshed
// what it knows of each file on the way; asked of diff-files instead, a file
// merely touched since the index last looked at it reads as modified. Every
// other scope is a raw diff, plus — when the new side is the working tree — the
// files git has never been told about.
func scopedFiles(ctx context.Context, dir string, scope resolvedScope, status RepoStatus) ([]gitFileStatus, error) {
	if scope.Kind() == ScopeUnstaged {
		files := []gitFileStatus{}
		for _, file := range status.Files {
			if file.Worktree == "." {
				continue
			}
			file.Index = "."
			files = append(files, file)
		}
		return files, nil
	}

	out, err := gitRead(ctx, dir, gitclocks.Review.PerCmd, gitDiffMaxMeta, scope.diffArgs(
		"--find-renames", "--raw", "--abbrev", "-z")...)
	if err != nil {
		return nil, err
	}
	return scopedFilesFrom(ctx, dir, scope, status, parseGitRawDiff(out.Kept))
}

// scopedFilesFrom is scopedFiles given the raw diff of the scope, which it may
// change. Only a scope against the working tree runs git here.
func scopedFilesFrom(ctx context.Context, dir string, scope resolvedScope, status RepoStatus, meta map[string]gitFileMeta) ([]gitFileStatus, error) {
	inStatus := make(map[string]gitFileStatus, len(status.Files))
	for _, file := range status.Files {
		inStatus[file.Path] = file
	}
	// Against the working tree, git reports a file whose cached stat no longer
	// matches as changed without reading it. Status has read it: a file status
	// calls clean is the commit's, so it differs from the base only if the
	// commits between them changed it.
	var committed map[string]gitFileMeta
	if scope.Kind() == ScopeWorktree {
		for path, file := range meta {
			if _, listed := inStatus[path]; listed || strings.Trim(file.NewID, "0") != "" {
				continue
			}
			if committed == nil {
				head, ok, err := revParse(ctx, dir, "HEAD", gitclocks.Review.PerCmd)
				if err != nil {
					return nil, err
				}
				committed = map[string]gitFileMeta{}
				if ok {
					raw, err := gitRead(ctx, dir, gitclocks.Review.PerCmd, gitDiffMaxMeta,
						between(scope.base, head).diffArgs("--find-renames", "--raw", "-z")...)
					if err != nil {
						return nil, err
					}
					committed = parseGitRawDiff(raw.Kept)
				}
			}
			if _, changed := committed[path]; !changed {
				delete(meta, path)
			}
		}
	}

	files := make([]gitFileStatus, 0, len(meta))
	for path, file := range meta {
		entry := gitFileStatus{Path: path, OldPath: file.OldPath, Index: ".", Worktree: file.Letter}
		if scope.Kind() == ScopeIndex {
			entry.Index, entry.Worktree = file.Letter, "."
		}
		if scope.Kind() != ScopeCommits && (inStatus[path].Conflicted || file.Letter == "U") {
			entry.Conflicted = true
		}
		files = append(files, entry)
	}
	if scope.touchesWorktree() {
		for _, file := range status.Files {
			if file.Worktree == "?" {
				files = append(files, file)
			}
		}
	}
	return files, nil
}

// repoParams name a repository to a warning: {repo} its path, and {where}
// "root" for the root repository, which has no path to be called by — "" in
// the middle of a warning names nothing — so the warning words it instead.
func repoParams(rel string) []any {
	where := "nested"
	if rel == "" {
		where = "root"
	}
	return []any{"where", where, "repo", rel}
}

// filesListedWarning says a repository had more changed files than were listed.
func filesListedWarning(rel string, listed, total int) msg.Message {
	return msg.New("{where, select, root {the project repository} other {{repo}}}: {listed} of {total} changed files listed",
		append(repoParams(rel), "listed", listed, "total", total)...)
}

// countFailedWarning says a repository's changed lines could not be counted.
func countFailedWarning(rel string, err error) msg.Message {
	return msg.New("Couldn't count the changed lines in {where, select, root {the project repository} other {{repo}}}: {detail}",
		append(repoParams(rel), "detail", gitReviewFailure(err))...)
}

// gitReviewFailure says what went wrong in terms of the review rather than of
// the Go that ran it: git's own complaint, or the clock.
func gitReviewFailure(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "the review ran out of time"
	case errors.Is(err, context.Canceled):
		return "the review was cancelled"
	}
	return err.Error()
}
