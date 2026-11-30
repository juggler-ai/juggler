//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"strings"
	"time"

	"juggler/cmd/juggler/gitcmd"
)

// boundedOutput is what a bounded read of git kept; see gitcmd.Output.
type boundedOutput = gitcmd.Output

// readBounded reads a stream of lines under a ceiling, fingerprinting all of
// it; see gitcmd.ReadBounded.
func readBounded(ctx context.Context, r io.Reader, limit int) (boundedOutput, error) {
	return gitcmd.ReadBounded(ctx, r, limit, '\n')
}

// gitDeadlineError says which clock ran out; see gitcmd.DeadlineError.
var gitDeadlineError = gitcmd.DeadlineError

// gitCommand builds one read of git (see gitcmd.Command). Every command here is
// a Read: looking at a project must never take a lock its owner's git client
// may be waiting on.
func gitCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	return gitcmd.Command(ctx, dir, gitcmd.Read, args...)
}

// gitRead runs one read under its clock and a ceiling on what it keeps; see
// gitcmd.Capture.
func gitRead(ctx context.Context, dir string, budget time.Duration, limit int, args ...string) (boundedOutput, error) {
	return gitcmd.Capture(ctx, dir, budget, limit, args...)
}

// gitDiffBase names what the working tree is compared against: HEAD, or — in a
// repository whose first commit has not been made — the empty tree, against
// which everything already staged reads as the addition it is. The empty tree's
// id is asked of git rather than written down here, because it is the hash of
// nothing under whichever algorithm the repository was created with.
func gitDiffBase(ctx context.Context, dir string, budget time.Duration) (string, error) {
	hasHead, err := revExists(ctx, dir, budget, "HEAD")
	switch {
	case err != nil:
		return "", err
	case hasHead:
		return "HEAD", nil
	}
	return emptyTree(ctx, dir, budget)
}

// revExists says whether rev names a commit in the repository at dir.
func revExists(ctx context.Context, dir string, budget time.Duration, rev string) (bool, error) {
	_, ok, err := revParse(ctx, dir, rev, budget)
	return ok, err
}

// emptyTree is the id of the tree with nothing in it in the repository at dir,
// asked of git because it depends on the repository's hash algorithm.
func emptyTree(ctx context.Context, dir string, budget time.Duration) (string, error) {
	out, err := gitRead(ctx, dir, budget, 1024, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return "", err
	}
	empty := strings.TrimSpace(string(out.Kept))
	if empty == "" {
		return "", errors.New("git named no empty tree")
	}
	return empty, nil
}

// Ceilings on reads whose output is a handful of lines or a line a file. Met,
// each is an error rather than an answer that quietly stops partway. A
// check-attr answer is a path, the attribute and its value for each file it
// was handed, and those files were listed under ceilings of their own, so its
// ceiling is met only by attribute values hundreds of bytes long.
const (
	resolveReadMax   = 1 << 20
	checkAttrReadMax = 64 << 20
)

var (
	// errCheckAttrTooLong is a check-attr answer past checkAttrReadMax.
	errCheckAttrTooLong = errors.New("git check-attr answered with more than expected")
	// errResolveTooLong is an answer naming commits past resolveReadMax.
	errResolveTooLong = errors.New("git answered with more than expected")
)
