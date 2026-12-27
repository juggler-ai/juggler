//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// editRoles are the Wails roles whose accelerators are the webview's own
// editing keys (Ctrl+Z/Y/X/C/V/A, Backspace).
var editRoles = map[application.Role]bool{
	application.EditMenu: true, application.Undo: true, application.Redo: true,
	application.Cut: true, application.Copy: true, application.Paste: true,
	application.PasteAndMatchStyle: true, application.Delete: true,
	application.SelectAll: true,
}

func findEditRole(nodes []menuNode) (application.Role, bool) {
	for _, n := range nodes {
		if editRoles[n.role] {
			return n.role, true
		}
		if r, ok := findEditRole(n.children); ok {
			return r, true
		}
	}
	return application.NoRole, false
}

// TestWindowsMenuLeavesEditingKeysToTheWebview: on Windows a menu accelerator
// becomes a global key binding that runs alongside WebView2's own handling of
// the key, so an Edit role there pastes, deletes or undoes twice.
func TestWindowsMenuLeavesEditingKeysToTheWebview(t *testing.T) {
	a := &appState{}
	for _, dev := range []bool{false, true} {
		if r, ok := findEditRole(menuSpec(a, dev, "windows")); ok {
			t.Errorf("dev=%v: the Windows menu has edit role %v", dev, r)
		}
	}
	if _, ok := findEditRole(menuSpec(a, false, "darwin")); !ok {
		t.Error("the macOS menu has no Edit menu")
	}
}

// TestMenuEventsBubbleFromTheDocument: a surface that takes a menu command over
// (a terminal's Zoom In, the session switcher's Open…) stops it in the window's
// capture phase. Dispatched at the window itself, WebView2 runs the page's own
// listener, added at boot, first; only an event dispatched below the window and
// bubbling up to it reaches every capture listener there first. The browser
// suites (unit:terminal-pin, unit:image-lightbox) dispatch the same way.
func TestMenuEventsBubbleFromTheDocument(t *testing.T) {
	got := menuEventJS("juggler:zoom-in")
	want := "document.dispatchEvent(new CustomEvent('juggler:zoom-in',{bubbles:true}))"
	if got != want {
		t.Errorf("menuEventJS = %s, want %s", got, want)
	}
}

// pageChords are the menu accelerators whose keys the page binds itself
// (key-shortcut-manager.js: new-conversation, new-window, zoom-in, zoom-out,
// open-session).
var pageChords = map[string]bool{
	"CmdOrCtrl+n": true, "CmdOrCtrl+Shift+n": true, "CmdOrCtrl+plus": true, "CmdOrCtrl+-": true,
	"CmdOrCtrl+o": true,
}

func menuAccels(nodes []menuNode, into map[string]bool) map[string]bool {
	for _, n := range nodes {
		if n.accel != "" {
			into[n.accel] = true
		}
		menuAccels(n.children, into)
	}
	return into
}

// TestWindowsMenuLeavesPageChordsToThePage: for the same reason, a Windows
// menu item carrying a chord the page also binds acts twice — Ctrl+Shift+N
// opened two windows. macOS keeps them: its menu accelerator preempts the
// webview's keydown, and is the only way ⌘N reaches the app at all.
func TestWindowsMenuLeavesPageChordsToThePage(t *testing.T) {
	a := &appState{}
	win := menuAccels(menuSpec(a, false, "windows"), map[string]bool{})
	mac := menuAccels(menuSpec(a, false, "darwin"), map[string]bool{})
	for chord := range pageChords {
		if win[chord] {
			t.Errorf("the Windows menu binds %s, which the page handles too", chord)
		}
		if !mac[chord] {
			t.Errorf("the macOS menu lost %s", chord)
		}
	}
}

// TestMacMenuFollowsTheShortcutTable: a macOS menu item carries the key the
// user gave its command, or none when they unbound it, from the first frame
// of a launch; one the table does not name keeps its own. The Windows menu
// carries none of them whatever the table says.
func TestMacMenuFollowsTheShortcutTable(t *testing.T) {
	no := false
	a := &appState{startupShortcuts: map[string][]shortcutKey{
		"new-conversation": {{Mod: true, Shift: &no, Key: "g"}},
		"zoom-in":          {},
	}}
	mac := menuAccels(menuSpec(a, false, "darwin"), map[string]bool{})
	if !mac["CmdOrCtrl+g"] || mac["CmdOrCtrl+n"] {
		t.Errorf("New Conversation did not move to ⌘G: %v", mac)
	}
	if mac["CmdOrCtrl+plus"] {
		t.Error("Zoom In kept ⌘+ after it was unbound")
	}
	if !mac["CmdOrCtrl+Shift+n"] || !mac["CmdOrCtrl+o"] {
		t.Errorf("items the table does not name lost their keys: %v", mac)
	}
	if win := menuAccels(menuSpec(a, false, "windows"), map[string]bool{}); win["CmdOrCtrl+g"] {
		t.Error("the Windows menu took the custom key, which the page handles")
	}
}
