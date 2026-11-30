//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"juggler/cmd/juggler/internal/gitclocks"
)

// gitIsUntracked reports whether git has never been told about this path. A
// missing file is not untracked — it is nothing — so a path git does not know
// and disk does not hold is reported as tracked-and-unchanged, which is what an
// empty diff already said. Only git answering no (a non-zero exit) is
// untracked: a git that could not start, or was cancelled, said nothing about
// the file, and is an error.
func gitIsUntracked(ctx context.Context, dir, fileRel string) (bool, error) {
	if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(fileRel))); err != nil {
		return false, nil
	}
	_, err := gitRead(ctx, dir, gitclocks.Diff.PerCmd, 64*1024, "ls-files", "--error-unmatch", "--", fileRel)
	if err == nil {
		return false, nil
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return true, nil
	}
	return false, err
}

// untrackedDiff fills resp with a file that is entirely new: one hunk holding
// every line, added. A binary file says so and shows nothing, exactly as git
// would have. The content is read the same way a patch is — under a ceiling,
// fingerprinted whole — because this is the one file git is not reading for us.
func untrackedDiff(ctx context.Context, abs string, resp *FileDiff) {
	// Lstat rather than Stat: a symlink is a pointer, and the bytes on the other
	// end of it may be anywhere on disk. The link is never opened — what is shown
	// is the link's own content, which is the path it holds, and that is what git
	// would have stored for it.
	info, err := os.Lstat(abs)
	if err != nil {
		return
	}
	switch {
	case info.Mode()&os.ModeSymlink != 0:
		untrackedSymlinkDiff(abs, resp)
		return
	case !info.Mode().IsRegular():
		// A socket, a device or a fifo has no content to show and no mode git has
		// a name for. It is reported as present and left at that.
		resp.Status = "untracked"
		return
	}

	f, err := os.Open(abs) //nolint:gosec // path is validated and symlinks are refused above
	if err != nil {
		return
	}
	defer f.Close() //nolint:errcheck // read-only

	out, err := readBounded(ctx, f, gitDiffMaxBytes)
	if err != nil {
		return
	}
	resp.Status = "untracked"
	resp.Revision = out.Revision

	sniff := out.Kept
	if len(sniff) > gitDiffSniff {
		sniff = sniff[:gitDiffSniff]
	}
	if bytes.IndexByte(sniff, 0) >= 0 {
		resp.Binary = true
		return
	}
	if out.Truncated {
		resp.Truncated = true
	}
	// The count is every line the file adds, not every line shown: a truncated
	// response still tells the truth about the size of the change.
	resp.Added = out.Lines

	text := strings.TrimSuffix(string(out.Kept), "\n")
	if text == "" && len(out.Kept) == 0 {
		return
	}
	lines := strings.Split(text, "\n")
	hunk := gitDiffHunk{NewStart: 1, NewLines: len(lines), Lines: make([]gitDiffLine, 0, min(len(lines), gitDiffMaxLines))}
	for i, line := range lines {
		if len(hunk.Lines) >= gitDiffMaxLines {
			resp.Truncated = true
			break
		}
		hunk.Lines = append(hunk.Lines, gitDiffLine{Kind: "add", New: i + 1, Text: strings.TrimSuffix(line, "\r")})
	}
	resp.Hunks = append(resp.Hunks, hunk)
}

// untrackedSymlinkDiff fills resp with a link that git has not been told about:
// one added line holding the path the link names, and the mode that says the
// line is a link and not the first line of a file.
//
// A link's content is its text, so it is read with Readlink and never opened.
// The path it names may be anywhere, including outside the project — that is a
// fact about the link, which is worth showing, and not permission to read what
// is at the end of it.
func untrackedSymlinkDiff(abs string, resp *FileDiff) {
	target, err := os.Readlink(abs)
	if err != nil {
		return
	}
	digest := sha256.Sum256([]byte(target))

	resp.Status = "untracked"
	resp.NewMode = gitSymlinkMode
	resp.Revision = hex.EncodeToString(digest[:])
	resp.Added = 1
	resp.Hunks = append(resp.Hunks, gitDiffHunk{
		NewStart: 1,
		NewLines: 1,
		Lines:    []gitDiffLine{{Kind: "add", New: 1, Text: target}},
	})
}
