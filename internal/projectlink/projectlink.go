//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package projectlink names a project's link on the machine server, /p/<key>/:
// the address its session is served at. Both sides need it — the machine
// server routes the link, and a session child it spawned addresses things
// under its own link before any request has told it where it is mounted.
//
// The key is the folder's name, for a person to read, and a hash of its whole
// path, which tells two folders of one name apart and is the same on every
// start. The path itself stays out of the URL — out of browser history, out of
// a link pasted elsewhere — and so does every folder above the project. It
// hashes the path as the machine server resolves it (the string a child is
// given as --project), so a key matches exactly the projects the server counts
// as one.
package projectlink

import (
	"crypto/sha256"
	"encoding/hex"
	"path/filepath"
	"strings"
)

// SlugMax caps the readable half of a key.
const SlugMax = 40

// HashBytes is how much of the path's hash a key carries, as hex.
const HashBytes = 4

// Key is project's key: <slug of its folder's name>-<8 hex digits>.
func Key(project string) string {
	sum := sha256.Sum256([]byte(project))
	return Slug(filepath.Base(project)) + "-" + hex.EncodeToString(sum[:HashBytes])
}

// Prefix is the path project's link mounts its session under, /p/<key>,
// without a trailing slash: what a session child is addressed below.
func Prefix(project string) string {
	return "/p/" + Key(project)
}

// Slug is name as lowercase ASCII letters and digits, every other run of
// characters one dash, with no dash at either end, at most SlugMax long;
// "project" when nothing of name survives.
func Slug(name string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			if dash && b.Len() > 0 {
				b.WriteByte('-')
			}
			dash = false
			b.WriteRune(r)
			if b.Len() >= SlugMax {
				break
			}
			continue
		}
		dash = true
	}
	if b.Len() == 0 {
		return "project"
	}
	return b.String()
}
