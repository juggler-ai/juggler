//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestDoctorInstallFindings(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links and the executable bit are the unix case")
	}
	root := t.TempDir()
	dirs := map[string]string{}
	for _, d := range []string{"brew", "app", "link", "none"} {
		dirs[d] = filepath.Join(root, d)
		if err := os.MkdirAll(dirs[d], 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, d := range []string{"brew", "app"} {
		if err := os.WriteFile(filepath.Join(dirs[d], "juggler"), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(dirs["app"], "juggler"), filepath.Join(dirs["link"], "juggler")); err != nil {
		t.Fatal(err)
	}
	join := func(ds ...string) string {
		var out []string
		for _, d := range ds {
			out = append(out, dirs[d])
		}
		return strings.Join(out, string(os.PathListSeparator))
	}

	if got := installFindings(join("app", "link", "none"), runtime.GOOS); len(got) != 0 {
		t.Errorf("a link to the one copy is not a second copy, got %+v", got)
	}
	got := installFindings(join("brew", "link", "app"), runtime.GOOS)
	if len(got) != 1 || got[0].ID != "install.duplicate" || got[0].Path != filepath.Join(dirs["brew"], "juggler") {
		t.Fatalf("want one duplicate finding naming the first copy, got %+v", got)
	}
	if title := got[0].Title.English(); !strings.Contains(title, "2 copies") {
		t.Errorf("title %q", title)
	}
}
