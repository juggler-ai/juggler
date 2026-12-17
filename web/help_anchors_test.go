//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package web

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// Every anchor the help guide's spotlight knows (HELP_ANCHORS in
// js/services/spotlight.js) is put on a real control: index.html, or a
// component's markup or setAttribute call. A name with no control behind it
// rings nothing, and the guide tells the reader "not on screen" for ever. The
// browser suite's help-links test holds the guide's links to the same list.
func TestHelpAnchorsOnMarkup(t *testing.T) {
	src, err := os.ReadFile("js/services/spotlight.js")
	if err != nil {
		t.Fatal(err)
	}
	block := regexp.MustCompile(`(?s)export const HELP_ANCHORS = Object\.freeze\(\{(.*?)\}\);`).FindSubmatch(src)
	if block == nil {
		t.Fatal("HELP_ANCHORS not found in js/services/spotlight.js")
	}
	var known []string
	for _, m := range regexp.MustCompile(`'([a-z0-9-]+)':`).FindAllSubmatch(block[1], -1) {
		known = append(known, string(m[1]))
	}
	if len(known) == 0 {
		t.Fatal("HELP_ANCHORS lists no anchors")
	}

	placed := map[string]bool{}
	// An attribute in markup or a setAttribute call; not a selector looking one
	// up ([data-help-anchor="…"]), which finds a control and places none.
	put := regexp.MustCompile(`(?:^|[^\[])data-help-anchor(?:="|', ')([a-z0-9-]+)`)
	scan := func(path string) {
		body, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range put.FindAllSubmatch(body, -1) {
			placed[string(m[1])] = true
		}
	}
	scan("index.html")
	err = filepath.WalkDir("js/components", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".js") {
			return err
		}
		scan(path)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	var missing []string
	for _, name := range known {
		if !placed[name] {
			missing = append(missing, name)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("anchors on no control's markup: %s", strings.Join(missing, ", "))
	}
}
