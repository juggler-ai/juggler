//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"context"
	"strconv"
	"strings"

	"juggler/cmd/juggler/gitrepo"
	"juggler/cmd/juggler/msg"

	"juggler/cmd/juggler/internal/gitclocks"
)

// Diff bounds. A diff is read to be looked at, so the ceilings are the size of a
// thing a person can scroll rather than the size of a thing git can produce: a
// generated file rewritten wholesale is the common way to meet them, and it is
// better answered with the first few thousand lines and a note than with a
// megabyte nobody reads.
const (
	gitDiffContext  = 3       // lines of context git is asked for when none is asked of us
	gitDiffMaxLines = 20000   // diff lines returned before the rest is dropped
	gitDiffMaxMeta  = 8 << 20 // bytes kept from git's metadata passes
	gitDiffSniff    = 8000    // bytes of an untracked file read to judge it binary
)

// gitDiffMaxContext is the widest context a request may ask for, and what "the
// whole file" is asked for as.
//
// It does not need to be the length of the longest file anyone has: the two
// ceilings above already bound what comes back, so a whole-file request for
// something enormous returns the first several thousand lines and says it was cut
// short — the same answer, and the same notice, as an ordinary diff that big.
// What this bounds is the argument handed to git, so that a number arriving from
// a query string cannot become one.
const gitDiffMaxContext = 1 << 20

// gitDiffMaxBytes is the patch bytes kept before the rest is dropped.
//
// A var rather than a const so a test can lower it. Crossing eight megabytes
// honestly costs git a quarter of a million lines to produce and parse, which
// on a loaded runner takes longer than the diff's own per-command clock allows
// — the test then fails on the clock rather than on the truncation it is about.
// The code either side of the ceiling does not know what the ceiling is, so a
// small one exercises it exactly.
var gitDiffMaxBytes = 8 << 20

// gitAbsentMode is the mode git writes for the side of a change a file does not
// exist on, and gitSymlinkMode the mode it writes for a symbolic link.
const (
	gitAbsentMode  = "000000"
	gitSymlinkMode = "120000"
)

// gitDiffLine is one line of a hunk. Old and New are the line's number on each
// side, and are 0 on the side the line does not exist — an added line has no
// number in the old file. Text carries no leading +/-/space: which side a line
// is on is Kind's job, not the text's.
type gitDiffLine struct {
	Kind string `json:"kind"` // "context", "add" or "remove"
	Old  int    `json:"oldLine,omitempty"`
	New  int    `json:"newLine,omitempty"`
	Text string `json:"text"`
}

// gitDiffHunk is one run of changed lines and the context around it, with the
// range it covers on each side. Heading is the section git names in the `@@`
// line — usually the enclosing function — and is often empty.
type gitDiffHunk struct {
	OldStart int           `json:"oldStart"`
	OldLines int           `json:"oldLines"`
	NewStart int           `json:"newStart"`
	NewLines int           `json:"newLines"`
	Heading  string        `json:"heading,omitempty"`
	Lines    []gitDiffLine `json:"lines"`
}

// FileDiff is the JSON response shape for GET /api/git/diff: one file's change
// within the scope asked for, the working tree against HEAD by default. Status is what happened to the file rather than a
// porcelain letter, because a reader is being told a story about the file and
// not asked to decode one.
// Status is one of modified, added, deleted, renamed, copied, typechange,
// conflicted, untracked or unchanged.
//
// Revision fingerprints the change this response describes — every byte git
// produced for it, or every byte of an untracked file's content, including the
// bytes past a ceiling that were never returned. A comment is anchored to it, so
// it answers the only question an anchor has: is this still the same file I
// commented on. HEAD cannot answer that, because almost every edit under review
// happens without HEAD moving at all.
//
// Context is how many unchanged lines the patch carries around each change —
// what the request asked for, clamped, or the default when it asked for nothing.
// It is reported rather than assumed because a client can narrow a patch it
// already holds but cannot widen one, and telling the two apart needs this.
//
// OldMode and NewMode are git's six-digit modes, carried whenever they differ: a
// file can change without a line of it changing, and an empty patch with no
// modes reads as nothing having happened. An untracked symbolic link carries a
// NewMode alone, which is the only thing separating the path it holds from an
// ordinary new file whose one line happens to be a path.
type FileDiff struct {
	Repo       string        `json:"repo"`
	Path       string        `json:"path"`
	OldPath    string        `json:"oldPath,omitempty"`
	Status     string        `json:"status"`
	Binary     bool          `json:"binary"`
	Conflicted bool          `json:"conflicted,omitempty"`
	Truncated  bool          `json:"truncated"`
	Added      int           `json:"added"`
	Removed    int           `json:"removed"`
	Revision   string        `json:"revision"`
	Context    int           `json:"context"`
	OldMode    string        `json:"oldMode,omitempty"`
	NewMode    string        `json:"newMode,omitempty"`
	Hunks      []gitDiffHunk `json:"hunks"`
}

// DiffRequest names one file's diff as the viewer asks for it: the raw query
// values, validated here rather than by whoever relayed them, because where a
// diff may be pointed is the whole of its security and has to be decided next to
// the files.
//
// Repo locates the repository within the root ("" for the root repo) and Path
// locates the file within that repository. Both are relative and are refused if
// they climb out of where they belong. Context is how many unchanged lines to
// carry around each change, "-1" for the whole file, and the shipped default
// when it is absent or unusable. Scope is what to compare, as ParseScope reads
// it; "" is the working tree against HEAD. Conv is the conversation a
// conversation's own scope (@turn) is about.
type DiffRequest struct {
	Repo    string
	Path    string
	Context string
	Scope   string
	Conv    string
}

// Diff answers with one file's change within the request's scope. By default
// that is the whole working-tree change relative to HEAD — index and worktree
// together, the same comparison the status card's line counts are taken from, so
// a file's diffstat there and its diff here can never disagree. Any other scope
// is the same comparison the review's file list was read from for it. The answer
// reports the context width it was produced at.
//
// A refusal of the request itself is a *gitrepo.RequestError; any other error
// is a diff that could not be read, cancellation and running out of time
// included.
func Diff(ctx context.Context, root string, req DiffRequest) (FileDiff, error) {
	p, err := ReadPatch(ctx, root, req)
	return p.FileDiff, err
}

// Patch is one file's diff as Diff answers it, with what a writer needs to act
// on exactly that diff: the repository's directory and the patch text git
// wrote, byte for byte — carriage returns and "\ No newline at end of file"
// included, which the parsed hunks leave out. Raw is empty for an untracked
// file, whose diff git did not write, and cut short where the diff was.
// Revision fingerprints Raw (or an untracked file's content) whole, so a
// client's revision says whether this is the diff it was looking at.
type Patch struct {
	FileDiff
	Dir string
	Raw []byte
}

// ReadPatch reads one file's diff as Diff does, keeping the patch text.
func ReadPatch(ctx context.Context, root string, req DiffRequest) (Patch, error) {
	repoRel, ok := gitrepo.CleanRelative(req.Repo)
	if !ok {
		return Patch{}, gitrepo.Refuse(msg.NewError("Not a path inside the project: repo"))
	}
	fileRel, ok := gitrepo.CleanRelative(req.Path)
	if !ok || fileRel == "" {
		return Patch{}, gitrepo.Refuse(msg.NewError("Not a path inside the repository: path"))
	}
	asked, err := ParseScope(req.Scope)
	if err != nil {
		return Patch{}, err
	}
	asked = asked.WithConversation(req.Conv)

	ctx, cancel := context.WithTimeout(ctx, gitclocks.Diff.Budget)
	defer cancel()

	dir, err := gitrepo.ResolveRepo(ctx, root, repoRel)
	if err != nil {
		return Patch{}, err
	}
	abs, err := gitrepo.FileInRepo(dir, fileRel)
	if err != nil {
		return Patch{}, err
	}

	unified := diffContextFrom(req.Context)
	resp := FileDiff{
		Repo: repoRel, Path: fileRel, Status: "unchanged",
		Context: unified, Hunks: []gitDiffHunk{},
	}

	scope, err := resolveScope(ctx, dir, asked, gitclocks.Diff.PerCmd)
	if err != nil {
		return Patch{}, err
	}

	// What happened to a file is settled before the file's own patch is asked
	// for, because some of it cannot be seen from there: a rename is a statement
	// about two paths, and a pathspec naming one of them is a file that appeared
	// from nowhere. The metadata is keyed by the file's current path, which is
	// the path the review lists a renamed file under.
	meta, err := gitDiffMetadata(ctx, dir, scope)
	if err != nil {
		return Patch{}, err
	}
	file, changed := meta[fileRel]

	// Both sides of a rename go into the pathspec, so that git pairs them again
	// rather than reporting the deletion and the creation it would otherwise see.
	paths := []string{fileRel}
	if file.OldPath != "" {
		paths = append(paths, file.OldPath)
	}

	patch, err := gitFilePatch(ctx, dir, scope, paths, unified)
	if err != nil {
		return Patch{}, err
	}
	resp.Revision, resp.Truncated = patch.Revision, patch.Truncated
	if len(patch.Kept) > 0 {
		parseGitPatch(patch.Kept, &resp)
	}

	switch {
	case changed:
		applyGitFileMeta(&resp, file)
		// The working tree of a conflicted file holds both sides and the markers
		// between them. Shown as an ordinary diff, that reads as text the user
		// wrote, so the state is reported rather than left to be inferred. A
		// conflict lives in the index, so two commits never have one.
		if scope.Kind() != ScopeCommits && gitFileConflicted(ctx, dir, fileRel) {
			resp.Status, resp.Conflicted = "conflicted", true
		}
		// A patch cut short took the rest of its own tally with it. git still has
		// the whole one, and a truncated diff that understated the change would be
		// truncation nobody could see.
		if resp.Truncated {
			if stat, ok := gitNumstatCounts(ctx, dir, scope, paths); ok {
				resp.Added, resp.Removed = stat.Added, stat.Removed
			}
		}
	case len(patch.Kept) == 0 && scope.touchesWorktree():
		// Nothing from `git diff` is either an unchanged file or one git has never
		// been told about, and only the second has anything to show. An untracked
		// file is diffed here rather than by `--no-index` against the null device,
		// which is spelled differently on each platform for a file we have to read
		// anyway to know whether it is text. Only a scope whose new side is the
		// working tree can hold one.
		if untracked, uerr := gitIsUntracked(ctx, dir, fileRel); uerr == nil && untracked {
			untrackedDiff(ctx, abs, &resp)
		}
	}
	return Patch{FileDiff: resp, Dir: dir, Raw: patch.Kept}, nil
}

// applyGitFileMeta overlays what the repository-wide pass established onto what
// the file's own patch said. The patch is read for its hunks; the metadata is
// what the status and the paths are taken from, since a patch for one pathspec
// cannot see past itself.
func applyGitFileMeta(resp *FileDiff, file gitFileMeta) {
	if file.Status != "" {
		resp.Status = file.Status
	}
	if file.OldPath != "" {
		resp.OldPath = file.OldPath
	}
	// Modes are worth reporting when a file lived on both sides of the change and
	// its mode moved: that is a change with no lines in it, and without the modes
	// the response is an empty patch that reads as nothing having happened. On an
	// added or deleted file the absent side's mode says nothing the status has not.
	if file.OldMode != file.NewMode && file.OldMode != gitAbsentMode && file.NewMode != gitAbsentMode {
		resp.OldMode, resp.NewMode = file.OldMode, file.NewMode
	}
}

// diffContextFrom reads the context width a request asked for.
//
// Anything it cannot use — absent, blank, not a whole number, negative for any
// reason other than meaning "all of it" — yields the shipped default rather than
// an error. The width decides how much of the file around a change is shown and
// nothing else, so refusing the request over it would cost the reader the patch
// they asked for on account of a query string they never typed. -1 means the
// whole file; anything larger than the ceiling is the whole file too, since at
// that point it is asking for more lines than the response may carry.
func diffContextFrom(raw string) int {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	switch {
	case err != nil:
		return gitDiffContext
	case n == -1 || n > gitDiffMaxContext:
		return gitDiffMaxContext
	case n < 0:
		return gitDiffContext
	default:
		return n
	}
}
