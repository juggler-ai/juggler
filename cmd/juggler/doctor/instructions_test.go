//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDoctorInstructionFindings(t *testing.T) {
	dir := t.TempDir()
	big := strings.Repeat("é", largeStandingChars+1) // over in characters, not just bytes
	small := strings.Repeat("a", largeStandingChars)
	writeFile(t, filepath.Join(dir, "AGENTS.md"), big)
	if err := os.Symlink(filepath.Join(dir, "AGENTS.md"), filepath.Join(dir, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "MEMORY.md"), small)

	got := instructionFindings(context.Background(), []string{
		filepath.Join(dir, "AGENTS.md"),
		filepath.Join(dir, "CLAUDE.md"),
		filepath.Join(dir, "MEMORY.md"),
		filepath.Join(dir, "missing.md"),
	})
	if len(got) != 1 || got[0].Path != filepath.Join(dir, "AGENTS.md") {
		t.Fatalf("want one finding for AGENTS.md (its link read once, the small file passed), got %+v", got)
	}
}
