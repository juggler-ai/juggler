//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"crypto/sha256"
	"os"
	"path/filepath"
	"unicode/utf8"

	"juggler/cmd/juggler/msg"
	"juggler/internal/instructionfiles"
)

// largeStandingChars is the size past which a file every conversation starts
// with is worth trimming: about 10k tokens, sent before the user has typed
// anything. It matches the threshold Claude Code warns at.
const largeStandingChars = 40_000

func init() {
	Register(Check{ID: "instructions", Run: checkInstructions})
}

// checkInstructions reports the instruction files, and the project memory,
// that are large enough to crowd every conversation's context. Copies of one
// file under two names (CLAUDE.md linked to AGENTS.md) are reported once, as
// the seeder reads them once.
//
// Whether a file's content is stale, duplicated in substance or derivable
// from the code is a judgement, which /doctor asks the agent to make.
func checkInstructions(ctx context.Context, env Env) []Finding {
	var paths []string
	for _, dir := range instructionfiles.Dirs() {
		for _, name := range instructionfiles.Names {
			paths = append(paths, filepath.Join(dir, name))
		}
	}
	if env.Project != "" {
		for _, name := range instructionfiles.Names {
			paths = append(paths, filepath.Join(env.Project, name))
		}
	}
	if env.ProjectState != "" {
		paths = append(paths, filepath.Join(env.ProjectState, "MEMORY.md"))
	}
	return instructionFindings(ctx, paths)
}

// instructionFindings is checkInstructions over an explicit list of paths.
func instructionFindings(ctx context.Context, paths []string) []Finding {
	var out []Finding
	seen := map[[32]byte]bool{}
	for _, p := range paths {
		if ctx.Err() != nil {
			break
		}
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		sum := sha256.Sum256(data)
		if seen[sum] {
			continue
		}
		seen[sum] = true
		chars := utf8.RuneCount(data)
		if chars <= largeStandingChars {
			continue
		}
		out = append(out, Finding{
			ID:       "instructions.large:" + p,
			Severity: SeverityWarn,
			Title: msg.New("{file} is {chars} characters, and every conversation starts with all of it",
				"file", filepath.Base(p), "chars", chars),
			Path: p,
			Fix: &FixHint{Kind: "edit-file",
				Description: msg.New("Cut what the agent can learn from the code, and move guidance only some tasks need into a skill")},
		})
	}
	return out
}
