//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !windows

package term

import (
	"bufio"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// detectProfiles is the user's login shell, then every other shell
// /etc/shells lists that is installed, one per name. Each runs as a login
// shell, so that it reads the profile that sets PATH: an app started from the
// Dock has only the system's.
func detectProfiles() []Profile {
	var list []Profile
	seen := map[string]bool{}
	add := func(path string, isDefault bool) {
		if path == "" || seen[filepath.Base(path)] || !isExecutable(path) {
			return
		}
		seen[filepath.Base(path)] = true
		list = append(list, Profile{
			ID: path, Label: filepath.Base(path), Default: isDefault,
			path: path, args: []string{"-l"},
		})
	}
	add(loginShell(), true)
	for _, p := range etcShells() {
		add(p, len(list) == 0)
	}
	for _, p := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
		add(p, len(list) == 0)
	}
	return list
}

// loginShell is the user's shell, as $SHELL names it.
func loginShell() string {
	if s := os.Getenv("SHELL"); s != "" && filepath.IsAbs(s) {
		return s
	}
	if runtime.GOOS == "darwin" {
		return "/bin/zsh"
	}
	return "/bin/bash"
}

// etcShells is the shells /etc/shells lists.
func etcShells() []string {
	f, err := os.Open("/etc/shells")
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") || !filepath.IsAbs(line) {
			continue
		}
		out = append(out, line)
	}
	return out
}

func isExecutable(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir() && st.Mode()&0o111 != 0
}
