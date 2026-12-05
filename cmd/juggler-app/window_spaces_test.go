//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"path/filepath"
	"testing"
	"time"
)

// TestSavedSpacesServeOneRelaunch: the launch after a restart gives each window
// its own Space once, and neither a later launch nor a window opened long
// afterwards gets any.
func TestSavedSpacesServeOneRelaunch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cache", "window-spaces.json")
	now := time.Now()
	a, b := workspaceEntry{Project: "/a"}, workspaceEntry{Project: "/b"}
	writeSavedSpaces(path, savedSpaces{Saved: now, Windows: []savedSpace{
		{Role: roleMain, View: a, Space: "one"},
		{Role: roleMain, View: a, Space: "two"},
		{Role: rolePinboardFor("x"), View: a, Space: "board"},
		// The first desktop's Space is named by the empty string.
		{Role: roleMain, View: b, Space: ""},
	}})

	s := takeSavedSpaces(path)
	for _, tc := range []struct {
		role  string
		view  workspaceEntry
		space string
		ok    bool
	}{
		{roleMain, a, "one", true},
		{rolePinboardFor("x"), a, "board", true},
		{roleMain, a, "two", true},
		{roleMain, a, "", false},
		{roleMain, b, "", true},
		{roleMain, b, "", false},
	} {
		if space, ok := s.take(tc.role, tc.view, now); space != tc.space || ok != tc.ok {
			t.Errorf("take(%s, %+v) = %q, %v; want %q, %v", tc.role, tc.view, space, ok, tc.space, tc.ok)
		}
	}

	if again := takeSavedSpaces(path); len(again.Windows) != 0 {
		t.Errorf("a second launch was given %+v", again.Windows)
	}

	writeSavedSpaces(path, savedSpaces{Saved: now, Windows: []savedSpace{{Role: roleMain, View: a, Space: "one"}}})
	s = takeSavedSpaces(path)
	if space, ok := s.take(roleMain, a, now.Add(savedSpacesLife+time.Second)); ok {
		t.Errorf("a window opened long after the restart was sent to Space %q", space)
	}
}
