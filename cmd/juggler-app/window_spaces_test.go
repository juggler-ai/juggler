//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"encoding/json"
	"testing"

	"juggler/cmd/juggler/core"
	"juggler/internal/windowstate"
)

// TestSavedSpaceNeedsTheSameDisplays: a window goes back to its Space only onto
// the displays it was saved on, while that desktop still exists, and on the
// display the window opens on.
func TestSavedSpaceNeedsTheSameDisplays(t *testing.T) {
	saved := windowstate.Space{ID: "S2", Displays: "A@0,0,3840x2160 B@3840,542,1800x1169"}
	same := spaceFacts{displays: saved.Displays, spaceFound: true, spaceDisplay: "B", windowDisplay: "B"}
	for _, tc := range []struct {
		name string
		edit func(*spaceFacts)
		ok   bool
	}{
		{"as it was left", func(*spaceFacts) {}, true},
		{"display ids spelled in another case", func(f *spaceFacts) { f.windowDisplay = "b" }, true},
		{"displays sharing their Spaces", func(f *spaceFacts) { f.spaceDisplay, f.windowDisplay = sharedSpacesDisplay, "A" }, true},
		{"a display unplugged", func(f *spaceFacts) { f.displays = "A@0,0,3840x2160" }, false},
		{"displays rearranged", func(f *spaceFacts) { f.displays = "A@0,0,3840x2160 B@-1800,0,1800x1169" }, false},
		{"displays that cannot be described", func(f *spaceFacts) { f.displays = "" }, false},
		{"the desktop removed", func(f *spaceFacts) { f.spaceFound, f.spaceDisplay = false, "" }, false},
		{"the desktop moved to another display", func(f *spaceFacts) { f.spaceDisplay = "A" }, false},
		{"the window opening on another display", func(f *spaceFacts) { f.windowDisplay = "A" }, false},
		{"the window on no display", func(f *spaceFacts) { f.windowDisplay = "" }, false},
	} {
		f := same
		tc.edit(&f)
		if why := whyNotSpace(saved, f); (why == "") != tc.ok {
			t.Errorf("%s: whyNotSpace = %q, want ok=%v", tc.name, why, tc.ok)
		}
	}
}

// TestOnlyRestoredWindowsGoBackToTheirSpaces: a window goes back to the Space
// saved with its frame only when the launch is restoring it — a main window
// from the workspace, or a board one of those reopens. Any other window, which
// the user has just asked for, opens where they are.
func TestOnlyRestoredWindowsGoBackToTheirSpaces(t *testing.T) {
	space := &windowstate.Space{ID: "", Displays: "A@0,0,1x1"} // the first desktop is named ""
	saved := core.WindowState{Width: 800, Height: 600, Space: space}
	main := windowOpts{}
	board := windowOpts{view: viewPinboard, board: "b1", openedBy: "w1"}
	restoringMain := windowOpts{restoring: true}
	for _, tc := range []struct {
		name           string
		saved          core.WindowState
		hasSaved       bool
		opts           windowOpts
		openerRestored bool
		standIn        bool
		want           bool
	}{
		{"a restored main window", saved, true, restoringMain, false, false, true},
		{"a main window opened later", saved, true, main, false, false, false},
		{"a restored window's stand-in", saved, true, restoringMain, false, true, false},
		{"a restored window with no frame saved", core.WindowState{}, false, restoringMain, false, false, false},
		{"a restored window whose frame has no Space", core.WindowState{Width: 800, Height: 600}, true, restoringMain, false, false, false},
		{"a board a restored window reopens", saved, true, board, true, false, true},
		{"a board reopened by a window opened later", saved, true, board, false, false, false},
	} {
		got := launchSpace(tc.saved, tc.hasSaved, tc.opts, tc.openerRestored, tc.standIn)
		if (got != nil) != tc.want {
			t.Errorf("%s: launchSpace = %+v, want a Space: %v", tc.name, got, tc.want)
		}
		if got != nil && (*got != *space || got == space) {
			t.Errorf("%s: launchSpace = %+v, want a copy of %+v", tc.name, got, space)
		}
	}
}

// TestSpaceIsPartOfTheFrame: a window moved to another Space has a new frame to
// write (remoteFrames.put skips a write of the same one), and the Space survives
// the trip through the session's JSON.
func TestSpaceIsPartOfTheFrame(t *testing.T) {
	a := core.WindowState{X: 10, Y: 20, Width: 800, Height: 600, HasPos: true, Space: &windowstate.Space{ID: "S1", Displays: "A"}}
	b := a
	b.Space = &windowstate.Space{ID: "S2", Displays: "A"}
	none := a
	none.Space = nil
	if a.SameFrame(b) || a.SameFrame(none) || !none.SameFrame(none) {
		t.Errorf("SameFrame ignores the Space: %+v vs %+v vs %+v", a, b, none)
	}
	data, err := json.Marshal(a)
	if err != nil {
		t.Fatal(err)
	}
	var back core.WindowState
	if err := json.Unmarshal(data, &back); err != nil || !back.SameFrame(a) {
		t.Errorf("round trip of %s = %+v (%v), want %+v", data, back, err, a)
	}
}
