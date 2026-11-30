//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitrepo

import "path/filepath"

// RealPath is a path with its symbolic links resolved, up to the last part of
// it that exists: two names for one place compare equal, even once the place
// itself has gone. Resolving matters even for paths nobody is trying to abuse:
// macOS hands out temporary directories under /var, which is itself a symlink
// to /private/var, so an unresolved path can fail to match a resolved one that
// names the same place.
//
// A path that does not exist cannot be resolved, and a deleted file still has a
// diff to show, so the deepest ancestor that does exist is resolved instead and
// the rest of the path put back on the end. Comparing the literal path in that
// case would be the bug it looks like a shortcut for: every path below a
// symlinked ancestor would stop matching the directory it is inside.
func RealPath(p string) string {
	p = filepath.Clean(p)
	if real, err := filepath.EvalSymlinks(p); err == nil {
		return filepath.Clean(real)
	}
	rest := ""
	for {
		parent := filepath.Dir(p)
		rest = filepath.Join(filepath.Base(p), rest)
		if parent == p {
			return filepath.Clean(filepath.Join(p, rest))
		}
		p = parent
		if real, err := filepath.EvalSymlinks(p); err == nil {
			return filepath.Clean(filepath.Join(real, rest))
		}
	}
}
