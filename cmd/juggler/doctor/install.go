//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"juggler/cmd/juggler/msg"
)

func init() {
	Register(Check{ID: "install", Run: func(context.Context, Env) []Finding {
		return installFindings(os.Getenv("PATH"), runtime.GOOS)
	}})
}

// installFindings reports more than one juggler command on the PATH: the
// first answers every `juggler` typed in a terminal, so a second copy is
// usually an older install — a package manager's beside a downloaded app —
// that runs a different version from the one the user updates. Links to one
// file are one copy.
func installFindings(pathList, goos string) []Finding {
	name := "juggler"
	if goos == "windows" {
		name = "juggler.exe"
	}
	var copies []string
	seen := map[string]bool{}
	for _, dir := range filepath.SplitList(pathList) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() || (goos != "windows" && info.Mode().Perm()&0o111 == 0) {
			continue
		}
		real, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			real = candidate
		}
		if seen[real] {
			continue
		}
		seen[real] = true
		copies = append(copies, candidate)
	}
	if len(copies) < 2 {
		return nil
	}
	return []Finding{{
		ID:       "install.duplicate",
		Severity: SeverityWarn,
		Title:    msg.New("{count, plural, one {# copy of juggler is on your PATH} other {# copies of juggler are on your PATH}}", "count", len(copies)),
		Detail: msg.New("A terminal runs the first, {first}; the others are probably older installs: {others}.",
			"first", copies[0], "others", strings.Join(copies[1:], ", ")),
		Path: copies[0],
		Fix:  &FixHint{Kind: "advice", Description: msg.New("Uninstall the copies you don't use, the way each was installed")},
	}}
}
