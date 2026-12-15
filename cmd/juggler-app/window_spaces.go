//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/internal/windowstate"
)

// A window a launch restores comes back on the macOS Space it was left on. The
// Space is kept with the window's frame (windowstate.Space), captured with it on
// every geometry write and at quit, so a quit and a later launch restore it as
// a relaunch or an update restart does.
//
// Only a launch that restores the windows of the last one does it — one with
// neither --url nor --project — and only for the windows it restores. Any other
// window opens on the Space the user is on: one sent to a Space they are not
// looking at would seem never to have opened.
//
// And only onto the same displays. The Space is returned to only while the
// displays attached are the ones attached when it was saved, in the same
// arrangement; while the Space is still a desktop; and while it is on the
// display the window's frame put it on. Anything else, and the window opens on
// the current Space of the display its frame is on, as it would have anyway.

// spaceFacts is what returning a window to a saved Space depends on, read as it
// is shown (spaceFactsFor).
type spaceFacts struct {
	// displays describes the displays attached now, as windowstate.Space's
	// Displays does; "" when they cannot be described.
	displays string
	// spaceFound is whether the saved Space is still a desktop, and spaceDisplay
	// the display it is on.
	spaceFound   bool
	spaceDisplay string
	// windowDisplay is the display the window is on, "" when there is none.
	windowDisplay string
}

// sharedSpacesDisplay is the display the window server files every Space under
// when displays do not have separate Spaces: each of them is on every display.
const sharedSpacesDisplay = "Main"

// whyNotSpace says why a window is not to be returned to the Space saved, or ""
// when it is.
func whyNotSpace(saved windowstate.Space, f spaceFacts) string {
	switch {
	case f.displays == "" || f.displays != saved.Displays:
		return "the displays have changed"
	case !f.spaceFound:
		return "that desktop is gone"
	case f.spaceDisplay != sharedSpacesDisplay && !strings.EqualFold(f.spaceDisplay, f.windowDisplay):
		return "that desktop is on another display than the window"
	}
	return ""
}

// launchSpace is the Space a window being built goes back to when shown, or
// nil: the one saved with its frame, when the window is one the launch
// restores. That is a main window the launch reopens from the workspace
// (opts.restoring), or a board one of those reopens (openerRestored) — a board
// detached afresh has no frame saved, so it has no Space either. A stand-in
// opens where the user is: it wants an answer, perhaps before any other window
// opens.
func launchSpace(saved core.WindowState, hasSaved bool, opts windowOpts, openerRestored, standIn bool) *windowstate.Space {
	if !hasSaved || saved.Space == nil || standIn {
		return nil
	}
	if opts.isPinboard() {
		if !openerRestored {
			return nil
		}
	} else if !opts.restoring {
		return nil
	}
	space := *saved.Space
	return &space
}

// showOnSavedSpace shows e on the Space it goes back to (launchSpace), when it
// still can, reporting whether it did. Main thread only, which owns
// e.restoreSpace: a window goes back once, as it first opens.
func (a *appState) showOnSavedSpace(e *winEntry) bool {
	space := e.restoreSpace
	e.restoreSpace = nil
	if space == nil {
		return false
	}
	if why := whyNotSpace(*space, spaceFactsFor(e.win, space.ID)); why != "" {
		logf("window %s: opening on the current Space, not the one it was left on: %s", e.id, why)
		return false
	}
	return showWindowOnSpace(e.win, space.ID)
}
