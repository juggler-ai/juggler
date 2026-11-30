//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"bytes"
	"context"
	"strings"

	"juggler/cmd/juggler/internal/gitclocks"
)

// gitFileMeta is what one repository-wide pass establishes about a single file:
// what happened to it, where it came from if it arrived from somewhere, and its
// mode on each side of the change. Letter is git's own status letter for it, and
// NewID the new side's object id — all zeros when that side is the working tree
// and git has not read it.
type gitFileMeta struct {
	Status  string
	Letter  string
	OldPath string
	OldMode string
	NewMode string
	NewID   string
}

// gitDiffMetadata reads one raw diff for the whole repository within a scope,
// keyed by each file's current path. Rename and copy detection compares every path that
// changed against every other, so it is asked for once, here, rather than being
// expected from a pathspec holding a single file.
//
// A metadata pass past its ceiling simply stops describing the files past the
// cut; their patches still carry their own headers, which is less than this
// knows but more than nothing.
//
// Between two commits the pass is the same for every file of them, so it is
// run once and kept (see historyCache); the map it returns is then shared, and
// is only ever read.
func gitDiffMetadata(ctx context.Context, dir string, scope resolvedScope) (map[string]gitFileMeta, error) {
	key, cacheable := immutableScope(dir, scope, cacheDiffMeta, gitDiffMaxMeta)
	if cacheable {
		if v, ok := historyCache.get(key); ok {
			return v.(map[string]gitFileMeta), nil
		}
	}
	out, err := gitRead(ctx, dir, gitclocks.Diff.PerCmd, gitDiffMaxMeta, scope.diffArgs(
		"--find-renames", "--find-copies", "--raw", "--abbrev", "-z")...)
	if err != nil {
		return nil, err
	}
	meta := parseGitRawDiff(out.Kept)
	if cacheable {
		historyCache.put(key, meta, metaSize(meta))
	}
	return meta, nil
}

// parseGitRawDiff reads `git diff --raw -z`: a record of colon-prefixed fields,
// ":<oldMode> <newMode> <oldBlob> <newBlob> <status>", then the path it
// describes — or the old path and then the new one when a file was renamed or
// copied, which are the only statuses that name two.
func parseGitRawDiff(out []byte) map[string]gitFileMeta {
	meta := make(map[string]gitFileMeta)
	records := bytes.Split(out, []byte{0})

	for i := 0; i < len(records); i++ {
		record := string(records[i])
		if !strings.HasPrefix(record, ":") {
			continue
		}
		fields := strings.Fields(record[1:])
		if len(fields) < 5 {
			continue
		}
		letter := fields[4]
		file := gitFileMeta{
			OldMode: fields[0],
			NewMode: fields[1],
			NewID:   fields[3],
			Letter:  letter[:1],
			Status:  gitRawStatus(letter),
		}

		paths := 1
		if letter[0] == 'R' || letter[0] == 'C' {
			paths = 2
		}
		if i+paths >= len(records) {
			break // a truncated pass can stop between a record and the path it is about
		}
		if paths == 2 {
			file.OldPath = string(records[i+1])
		}
		i += paths
		if path := string(records[i]); path != "" {
			meta[path] = file
		}
	}
	return meta
}

// gitRawStatus turns a raw diff's status letter into what happened to the file.
// An unmerged or unknown letter is left unnamed: the conflict check and the
// patch itself both say more about those than a letter does.
func gitRawStatus(letter string) string {
	switch letter[0] {
	case 'A':
		return "added"
	case 'D':
		return "deleted"
	case 'M':
		return "modified"
	case 'R':
		return "renamed"
	case 'C':
		return "copied"
	case 'T':
		return "typechange"
	default:
		return ""
	}
}

// gitFileConflicted reports whether the index holds unmerged stages for a path,
// which is where a conflict lives: the diff of a conflicted file against HEAD is
// an ordinary-looking patch whose added lines include the markers.
func gitFileConflicted(ctx context.Context, dir, fileRel string) bool {
	out, err := gitRead(ctx, dir, gitclocks.Diff.PerCmd, 64*1024, "ls-files", "-u", "-z", "--", fileRel)
	return err == nil && len(out.Kept) > 0
}

// gitNumstatCounts asks git for one file's line tally, for when the patch was
// cut short and can no longer be counted from.
func gitNumstatCounts(ctx context.Context, dir string, scope resolvedScope, paths []string) (gitDiffstat, bool) {
	args := append(scope.diffArgs(
		"--find-renames", "--find-copies", "--numstat", "-z",
	), paths...)
	out, err := gitRead(ctx, dir, gitclocks.Diff.PerCmd, gitDiffMaxMeta, args...)
	if err != nil {
		return gitDiffstat{}, false
	}
	// A rename's record is keyed by the path the file now has, which is the path
	// the patch was asked for under.
	stat, ok := parseGitNumstat(out.Kept)[paths[0]]
	return stat, ok
}
