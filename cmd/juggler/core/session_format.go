//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"encoding/json"
	"fmt"
	"path/filepath"

	"juggler/internal/atomicio"
	"juggler/internal/projectpaths"
)

// A project's format stamp, kept in session.json, is the one gate between a
// project's files and a build that does not understand them. Everything under
// the project's state folder — conversation documents, transaction records,
// attention and held sends — is reached through the project's session, so a
// build refused here never opens or saves any of it.
//
// Two numbers, on the pattern of the app's window protocol:
//
//   - version is the newest format any build has written into the project. A
//     build never lowers it.
//   - minReader is the oldest format a build may have and still write the
//     project. It goes up only for a change an older build would damage: a key
//     whose meaning changes, data moved out from under a key an older build
//     still writes. An additive change (a new key, a new item type) leaves it
//     alone, so every release that only adds things stays open to every build
//     since the last one that raised it.
//
// writtenBy names the build that last saved the project. Any build allowed to
// save has a format of at least minReader, so it always names a build that can
// open the project — which is what a refusal tells the user to install.
//
// See docs/compatibility.md for the promise this implements.
const (
	// sessionFormat is the manifest format this build writes.
	sessionFormat = 5
	// sessionMinReader is the minReader this build writes: the oldest format
	// that can safely save a project this build has saved. Raise it, and
	// sessionFormat with it, only for a change an older build would damage.
	sessionMinReader = 5
	// oldestReadableFormat is the oldest manifest this build can load. An older
	// one is rebuilt from the conversation folders on disk, which are the
	// source of truth for which conversations exist.
	oldestReadableFormat = 5
)

// WrittenByNewerError reports a project that a newer build has saved in a
// format this one may not write. Nothing has been written when it is returned.
type WrittenByNewerError struct {
	// WrittenBy is the version of the build that last saved the project, or ""
	// for a manifest that does not say.
	WrittenBy string
	// MinReader is the format the project needs, and Format this build's.
	MinReader int
	Format    int
}

func (e *WrittenByNewerError) Error() string {
	by := e.WrittenBy
	if by == "" {
		by = "a newer Juggler"
	}
	return fmt.Sprintf("project was saved by %s in a format this build cannot write (needs format %d, this build has %d)",
		by, e.MinReader, e.Format)
}

// checkWritable refuses a session this build may not write. It runs on a
// freshly parsed manifest before anything can save it. A manifest written
// before the stamp existed has a MinReader of 0, which every build may write.
func (s *Session) checkWritable() error {
	if s.MinReader > sessionFormat {
		return &WrittenByNewerError{WrittenBy: s.WrittenBy, MinReader: s.MinReader, Format: sessionFormat}
	}
	return nil
}

// CheckProjectWritable reports, without creating or writing anything, whether
// this build may open the project at projectPath: a *WrittenByNewerError when a
// newer build saved it in a format this one cannot write, and nil otherwise —
// including a project with no session yet, or one whose manifest cannot be
// read, which opening the project deals with as it always does. The machine
// server asks before it spawns a project's session, so the refusal reaches
// the user as words rather than as a session that exited.
func CheckProjectWritable(projectPath string) error {
	data, err := atomicio.RobustReadFile(filepath.Join(projectpaths.StateDir(projectPath), "session.json"))
	if err != nil {
		return nil
	}
	var s Session
	if json.Unmarshal(data, &s) != nil {
		return nil
	}
	return s.checkWritable()
}

// stampFormat records this build as the session's last writer, raising the
// format numbers to this build's and never lowering them: a newer build's
// numbers, when this one may write its project at all, stay as it left them.
func (s *Session) stampFormat() {
	s.Version = max(s.Version, sessionFormat)
	s.MinReader = max(s.MinReader, sessionMinReader)
	s.WrittenBy = Version
}
