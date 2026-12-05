//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"juggler/internal/atomicio"
)

// When the app restarts itself (quitIntoOnce), each window comes back on the
// macOS Space it was on. A launch the user makes opens its windows on the Space
// they are in, so the Spaces are no part of a window's saved frame: they are
// handed from one launch to the next in a file, which the next launch deletes
// as it reads it. (--after can't mark that launch: the updater's has none.)

// savedSpacesLife is how long after a restart began its Spaces still apply. It
// keeps a restart that never came back from placing the windows of a launch the
// user makes later, and a board its window did not reopen from opening out of
// sight when the user next asks for it.
const savedSpacesLife = 5 * time.Minute

// savedSpace is the Space of one window, known by its role and what it views.
// Space is AppKit's name for it, which is empty for the first desktop.
type savedSpace struct {
	Role  string         `json:"role"`
	View  workspaceEntry `json:"view"`
	Space string         `json:"space"`
}

// savedSpaces is the JSON document one launch leaves the next.
type savedSpaces struct {
	Saved   time.Time    `json:"saved"`
	Windows []savedSpace `json:"windows"`
}

func writeSavedSpaces(path string, s savedSpaces) {
	data, err := json.Marshal(s)
	if err == nil {
		err = os.MkdirAll(filepath.Dir(path), 0o755)
	}
	if err == nil {
		err = atomicio.WriteFile(path, data, 0o644)
	}
	if err != nil {
		logf("window spaces: write failed: %v", err)
	}
}

// takeSavedSpaces reads the document at path and deletes it. Without one that
// can be read, windows open on the current Space.
func takeSavedSpaces(path string) savedSpaces {
	data, err := atomicio.RobustReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return savedSpaces{}
	}
	var s savedSpaces
	if err == nil {
		err = json.Unmarshal(data, &s)
	}
	if err != nil {
		logf("window spaces: read failed: %v", err)
		s = savedSpaces{}
	}
	if err := os.Remove(path); err != nil {
		logf("window spaces: delete failed: %v", err)
	}
	return s
}

// take returns the Space a window of role onto view was on, once for each such
// window there was.
func (s *savedSpaces) take(role string, view workspaceEntry, now time.Time) (string, bool) {
	if now.Sub(s.Saved) > savedSpacesLife {
		return "", false
	}
	for i, w := range s.Windows {
		if w.Role == role && w.View == view {
			s.Windows = append(s.Windows[:i], s.Windows[i+1:]...)
			return w.Space, true
		}
	}
	return "", false
}

// saveWindowSpaces leaves the next launch the Space of every open window. Not
// on the main thread, which it waits for.
func (a *appState) saveWindowSpaces() {
	if a.spacesPath == "" {
		return
	}
	s := savedSpaces{Saved: time.Now()}
	var wins []*winEntry
	a.reg(func(st *regState) {
		for _, e := range st.windows {
			wins = append(wins, e)
			s.Windows = append(s.Windows, savedSpace{Role: e.role, View: e.view.spec.entry()})
		}
	})
	known := s.Windows[:0]
	for i, w := range s.Windows {
		if space, ok := windowSpace(wins[i].win); ok {
			w.Space = space
			known = append(known, w)
		}
	}
	s.Windows = known
	if len(known) > 0 {
		writeSavedSpaces(a.spacesPath, s)
	}
}

// showOnSavedSpace shows e on the Space it was on before a restart, reporting
// whether it had one to go to. A stand-in has none: it wants an answer, perhaps
// before any other window opens, so it opens where the user is. Main thread
// only, which owns a.spaces.
func (a *appState) showOnSavedSpace(e *winEntry) bool {
	if len(a.spaces.Windows) == 0 {
		return false
	}
	var view workspaceEntry
	var standIn bool
	a.reg(func(*regState) { view, standIn = e.view.spec.entry(), e.view.standIn != nil })
	if standIn {
		return false
	}
	space, ok := a.spaces.take(e.role, view, time.Now())
	return ok && showWindowOnSpace(e.win, space)
}
