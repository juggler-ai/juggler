//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"bufio"
	"bytes"
	"context"
	"strconv"
	"strings"

	"juggler/cmd/juggler/internal/gitclocks"
)

// gitFilePatch runs the diff for one file and returns its patch text, empty when
// the file is unchanged or untracked. Both sides of a rename are passed as the
// pathspec so that git pairs them; --no-color keeps the output parseable.
func gitFilePatch(ctx context.Context, dir string, scope resolvedScope, paths []string, unified int) (boundedOutput, error) {
	args := append(scope.diffArgs(
		"--no-color", "--find-renames",
		"--patch", "--unified="+strconv.Itoa(unified),
	), paths...)
	return gitRead(ctx, dir, gitclocks.Diff.PerCmd, gitDiffMaxBytes, args...)
}

// parseGitPatch reads a unified patch for a single file into resp.
//
// The header block before the first `@@` says what happened to the file; the
// hunks say what happened inside it. A line git wrote in a shape this does not
// understand is skipped rather than failing the diff, on the same grounds as the
// status parser: a diff missing one line is worth more than no diff.
func parseGitPatch(patch []byte, resp *FileDiff) {
	resp.Status = "modified"

	var hunk *gitDiffHunk
	oldLine, newLine := 0, 0
	emitted := 0

	// add records one parsed line, keeping it only while the response is still
	// under its ceiling — which is a ceiling on the whole diff and not on each
	// hunk, or a file of ten thousand small hunks would never meet it. Counting
	// carries on past the ceiling, so Added and Removed describe the whole change
	// even once the lines shown stop doing so.
	add := func(l gitDiffLine) {
		if emitted >= gitDiffMaxLines {
			resp.Truncated = true
			return
		}
		hunk.Lines = append(hunk.Lines, l)
		emitted++
	}

	sc := bufio.NewScanner(bytes.NewReader(patch))
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()

		if strings.HasPrefix(line, "@@") {
			if hunk != nil {
				resp.Hunks = append(resp.Hunks, *hunk)
			}
			next, ok := parseHunkHeader(line)
			if !ok {
				hunk = nil
				continue
			}
			hunk = &next
			oldLine, newLine = next.OldStart, next.NewStart
			continue
		}

		if hunk == nil {
			parseGitPatchHeader(line, resp)
			continue
		}

		// "\ No newline at end of file" annotates the line above rather than
		// being one, and the trailing "--" of a mail-formatted patch is not a
		// removal. Neither belongs in the hunk.
		if strings.HasPrefix(line, `\`) {
			continue
		}
		switch {
		case strings.HasPrefix(line, "+"):
			add(gitDiffLine{Kind: "add", New: newLine, Text: line[1:]})
			newLine++
			resp.Added++
		case strings.HasPrefix(line, "-"):
			add(gitDiffLine{Kind: "remove", Old: oldLine, Text: line[1:]})
			oldLine++
			resp.Removed++
		case strings.HasPrefix(line, " ") || line == "":
			// An all-whitespace context line reaches us stripped of its single
			// leading space by whatever wrote the patch; an empty one is an empty
			// context line, not a hunk boundary.
			text := ""
			if line != "" {
				text = line[1:]
			}
			add(gitDiffLine{Kind: "context", Old: oldLine, New: newLine, Text: text})
			oldLine++
			newLine++
		default:
			// A header for the next file in a multi-file patch — which this is
			// not asked for — ends the hunk rather than joining it.
			resp.Hunks = append(resp.Hunks, *hunk)
			hunk = nil
			parseGitPatchHeader(line, resp)
		}
	}
	// A scan that stopped early — a line longer than the buffer is the way it
	// happens — leaves the rest of the patch unread. Unsaid, that reaches the
	// reader as a whole diff of a file with fewer hunks than it really has.
	if sc.Err() != nil {
		resp.Truncated = true
	}
	if hunk != nil {
		resp.Hunks = append(resp.Hunks, *hunk)
	}
}

// parseGitPatchHeader applies one line of a patch's header block to resp.
func parseGitPatchHeader(line string, resp *FileDiff) {
	switch {
	case strings.HasPrefix(line, "new file mode"):
		resp.Status = "added"
	case strings.HasPrefix(line, "deleted file mode"):
		resp.Status = "deleted"
	case strings.HasPrefix(line, "rename from "):
		resp.Status = "renamed"
		resp.OldPath = strings.TrimPrefix(line, "rename from ")
	case strings.HasPrefix(line, "Binary files ") || strings.HasPrefix(line, "GIT binary patch"):
		resp.Binary = true
	}
}

// parseHunkHeader reads `@@ -oldStart,oldLines +newStart,newLines @@ heading`.
// A one-line range omits its count, which is what the missing comma means.
func parseHunkHeader(line string) (gitDiffHunk, bool) {
	body := strings.TrimPrefix(line, "@@")
	ranges, heading, found := strings.Cut(body, "@@")
	if !found {
		return gitDiffHunk{}, false
	}

	var hunk gitDiffHunk
	seen := 0
	for _, field := range strings.Fields(ranges) {
		start, count, ok := parseHunkRange(field)
		if !ok {
			continue
		}
		if strings.HasPrefix(field, "-") {
			hunk.OldStart, hunk.OldLines = start, count
		} else {
			hunk.NewStart, hunk.NewLines = start, count
		}
		seen++
	}
	if seen != 2 {
		return gitDiffHunk{}, false
	}

	hunk.Heading = strings.TrimSpace(heading)
	hunk.Lines = []gitDiffLine{}
	return hunk, true
}

// parseHunkRange reads one "-58,6" or "+60" side of a hunk header.
func parseHunkRange(field string) (int, int, bool) {
	if len(field) < 2 || (field[0] != '-' && field[0] != '+') {
		return 0, 0, false
	}
	startText, countText, hasCount := strings.Cut(field[1:], ",")
	start, err := strconv.Atoi(startText)
	if err != nil {
		return 0, 0, false
	}
	count := 1
	if hasCount {
		count, err = strconv.Atoi(countText)
		if err != nil {
			return 0, 0, false
		}
	}
	return start, count, true
}
