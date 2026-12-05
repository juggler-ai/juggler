//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"juggler/internal/projectpaths"
)

// A project's import records are read from disk, open and binned
// conversations alike, each with the conversation it is and when it was
// written; a conversation no import made has none.
func TestProjectImportRecordsReadsOpenAndBinned(t *testing.T) {
	project := t.TempDir()
	stateDir := projectpaths.StateDir(project)
	write := func(dir, name, id string, src *ImportSource) {
		t.Helper()
		folder := filepath.Join(dir, BuildDirName(name, id))
		if err := os.MkdirAll(folder, 0o755); err != nil {
			t.Fatal(err)
		}
		if src == nil {
			if err := os.WriteFile(ConvDocPath(folder), nil, 0o644); err != nil {
				t.Fatal(err)
			}
			return
		}
		if err := WriteImportedConversation(folder, nil, *src); err != nil {
			t.Fatal(err)
		}
	}
	write(stateDir, "Open", "conv_open", &ImportSource{Kind: "claude-code", ID: "s1", Digest: "d1"})
	write(ConvBinDir(stateDir), "Binned", "conv_binned", &ImportSource{Kind: "codex", ID: "s2", Digest: "d2"})
	write(stateDir, "Mine", "conv_mine", nil)

	recs := ProjectImportRecords(project)
	slices.SortFunc(recs, func(a, b ImportRecord) int { return strings.Compare(a.ConvID, b.ConvID) })
	if len(recs) != 2 {
		t.Fatalf("records = %+v, want the open and the binned import", recs)
	}
	if recs[0].ConvID != "conv_binned" || recs[0].Source.Key() != (ImportSource{Kind: "codex", ID: "s2", Digest: "d2"}).Key() {
		t.Errorf("binned record = %+v", recs[0])
	}
	if recs[1].ConvID != "conv_open" || recs[1].Source.ID != "s1" || recs[1].At.IsZero() {
		t.Errorf("open record = %+v, want s1 with when it was written", recs[1])
	}
	if got := ProjectImportRecords(filepath.Join(project, "missing")); len(got) != 0 {
		t.Errorf("a project with no state folder has records %+v", got)
	}
}
