//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// contextOf renders a match's before/after lines as "N:text" for comparison.
func contextOf(m map[string]any, key string) []string {
	var out []string
	lines, _ := m[key].([]map[string]any)
	for _, l := range lines {
		out = append(out, fmt.Sprintf("%v:%v", l["line"], l["content"]))
	}
	return out
}

// TestGrepContextLines: contextBefore/contextAfter return the lines around
// each match, clipped at the file's ends, and a match that fills maxResults
// still gets the lines after it.
func TestGrepContextLines(t *testing.T) {
	dir := t.TempDir()
	var body strings.Builder
	for i := 1; i <= 10; i++ {
		fmt.Fprintf(&body, "l%d\n", i)
	}
	writeFile(t, filepath.Join(dir, "f.txt"), []byte(body.String()))
	ops := NewSearchOperations(NewPathScope(dir, nil))
	grep := func(params map[string]any) []map[string]any {
		t.Helper()
		res, err := ops.grep(context.Background(), params)
		if err != nil {
			t.Fatalf("grep %v: %v", params, err)
		}
		return res.(map[string]any)["matches"].([]map[string]any)
	}

	m := grep(map[string]any{"pattern": "^l5$", "contextBefore": 2.0, "contextAfter": 1.0})
	if len(m) != 1 {
		t.Fatalf("matches = %v, want one", m)
	}
	if got, want := contextOf(m[0], "before"), []string{"3:l3", "4:l4"}; !slices.Equal(got, want) {
		t.Errorf("before = %v, want %v", got, want)
	}
	if got, want := contextOf(m[0], "after"), []string{"6:l6"}; !slices.Equal(got, want) {
		t.Errorf("after = %v, want %v", got, want)
	}

	m = grep(map[string]any{"pattern": "^l1$", "contextBefore": 3.0, "contextAfter": 0.0})
	if len(m) != 1 || len(contextOf(m[0], "before")) != 0 || len(contextOf(m[0], "after")) != 0 {
		t.Errorf("match on line 1 = %v, want no context before the file's start and none asked after", m)
	}

	m = grep(map[string]any{"pattern": "^l[0-9]$", "maxResults": 1.0, "contextAfter": 2.0})
	if len(m) != 1 || !slices.Equal(contextOf(m[0], "after"), []string{"2:l2", "3:l3"}) {
		t.Errorf("first match with maxResults 1 = %v, want its 2 lines after even though the result is full", m)
	}

	m = grep(map[string]any{"pattern": "^l10$", "contextAfter": 5.0})
	if len(m) != 1 || len(contextOf(m[0], "after")) != 0 {
		t.Errorf("match on the last line = %v, want no context after the file's end", m)
	}
}

// TestGrepNegatedInclude: an include starting with "!" excludes what it
// matches (ripgrep's -g '!…'), in both its name-only and its path form, and
// an include that is not a valid glob is an error, not an empty result.
func TestGrepNegatedInclude(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"a.go", "a_test.go", "sub/b.go", "sub/b_test.go"} {
		writeFile(t, filepath.Join(dir, filepath.FromSlash(f)), []byte("needle\n"))
	}
	ops := NewSearchOperations(NewPathScope(dir, nil))
	for _, include := range []string{"!**/*_test.go", "!*_test.go"} {
		files := grepFiles(t, ops, map[string]any{"pattern": "needle", "include": include})
		slices.Sort(files)
		if want := []string{"a.go", "sub/b.go"}; !slices.Equal(files, want) {
			t.Errorf("include %q matched %v, want %v", include, files, want)
		}
	}

	if _, err := ops.grep(context.Background(), map[string]any{"pattern": "needle", "include": "*.{go"}); err == nil ||
		!strings.Contains(err.Error(), "invalid glob") {
		t.Errorf("include %q: err = %v, want an invalid glob error", "*.{go", err)
	}
}
