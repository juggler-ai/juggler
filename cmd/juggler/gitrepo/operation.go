//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitrepo

import (
	"os"
	"path/filepath"
	"strings"
)

// The operation in progress in a tree — a merge, rebase, cherry-pick or revert
// that stopped for the user — as the files git keeps for it in the tree's own
// git directory say it, so each worktree has its own. Reading them runs no git.

// SetAsideFile is the file in a tree's git directory naming the stash a write
// set the tree's changes aside in before it stopped on conflicts: the stash
// that finishing or abandoning the operation puts back.
const SetAsideFile = "JUGGLER_SET_ASIDE"

// OperationIn names the operation in progress in a tree, from the files git
// keeps in the tree's own git directory while one is: "merge", "rebase",
// "cherry-pick", "revert", or "" for none.
//
// It is in progress exactly when git says so, since that is when git refuses
// to switch branch: a multi-commit pick or revert is in progress for as long as
// its sequencer's todo list names one, between commits too — after the commit
// it stopped on was committed by hand, say, which clears CHERRY_PICK_HEAD and
// leaves the rest of the sequence waiting. A sequencer directory with no todo
// list is not one.
func OperationIn(gitDir string) string {
	switch {
	case exists(gitDir, "rebase-merge"), exists(gitDir, "rebase-apply"):
		return "rebase"
	case exists(gitDir, "MERGE_HEAD"):
		return "merge"
	case exists(gitDir, "CHERRY_PICK_HEAD"):
		return "cherry-pick"
	case exists(gitDir, "REVERT_HEAD"):
		return "revert"
	}
	kind, _ := Sequence(gitDir)
	return kind
}

// Sequence reads the todo list of a multi-commit pick or revert: its kind, by
// its first command as git reads it, and how many commands it lists, the one it
// stopped on first. "" and 0 when there is none.
func Sequence(gitDir string) (kind string, commands int) {
	todo := StateFile(gitDir, "sequencer", "todo")
	for _, line := range strings.Split(todo, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		commands++
		if commands > 1 {
			continue
		}
		switch word, _, _ := strings.Cut(line, " "); word {
		case "pick", "p":
			kind = "cherry-pick"
		case "revert", "r":
			kind = "revert"
		default:
			return "", 0
		}
	}
	return kind, commands
}

// RebaseDir is the directory in gitDir a rebase keeps its state in:
// "rebase-apply" for one that applies patches, "rebase-merge" otherwise.
func RebaseDir(gitDir string) string {
	if exists(gitDir, "rebase-apply") {
		return "rebase-apply"
	}
	return "rebase-merge"
}

func exists(dir, name string) bool {
	_, err := os.Stat(filepath.Join(dir, name))
	return err == nil
}

// StateFile is one of git's files for an operation, trimmed; "" when it is
// not there.
func StateFile(gitDir string, parts ...string) string {
	b, err := os.ReadFile(filepath.Join(append([]string{gitDir}, parts...)...)) //nolint:gosec // a file of the tree's own git directory
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}
