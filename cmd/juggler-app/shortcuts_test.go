//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"encoding/json"
	"reflect"
	"runtime"
	"testing"

	"juggler/cmd/juggler/core"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// TestShortcutAcceleratorsAreWhatWailsLooksUp: Wails stores an app-wide key
// binding under exactly the string it is given and looks a pressed key up by
// its canonical form, so a binding added under any other spelling never fires.
// The canonical form here must be the one Wails makes of the same accelerator.
func TestShortcutAcceleratorsAreWhatWailsLooksUp(t *testing.T) {
	keys := []shortcutKey{
		{Mod: true, Shift: boolPtr(false), Key: "1"},
		{Ctrl: true, Key: "Tab"},
		{Mod: true, Alt: true, Key: "g"},
		{Mod: true, Shift: boolPtr(true), Key: "e"},
		{Ctrl: true, Key: "`"},
		{Alt: true, Shift: boolPtr(false), Key: "ArrowUp"},
		{Mod: true, Key: "PageDown"},
		{Shift: boolPtr(true), Key: "F5"},
		{Mod: true, Key: "=", DisplayKey: "+"},
		{Mod: true, Key: "-"},
		{Mod: true, Key: " "},
	}
	if runtime.GOOS == "darwin" {
		keys = append(keys, shortcutKey{Mod: true, Ctrl: true, Key: "k"})
	}
	for _, k := range keys {
		for _, reverse := range []bool{false, true} {
			spec, ok := acceleratorFor(k, reverse, runtime.GOOS)
			if !ok {
				t.Errorf("%+v: no accelerator", k)
				continue
			}
			want := application.NewMenuItemSeparator().SetAccelerator(spec).GetAccelerator()
			if got, _ := canonicalAccelerator(k, reverse, runtime.GOOS); got != want {
				t.Errorf("%+v (reverse %v): canonical %q, Wails says %q for %q", k, reverse, got, want, spec)
			}
		}
	}
}

// TestShortcutKeysWailsCannotBindAreLeftToThePage: a key Wails has no name for
// cannot be bound natively; it is skipped rather than registered under a
// string that never matches.
func TestShortcutKeysWailsCannotBindAreLeftToThePage(t *testing.T) {
	for _, k := range []shortcutKey{{Mod: true, Key: "Insert"}, {Mod: true, Key: "é"}, {Mod: true, Key: ""}} {
		if spec, ok := acceleratorFor(k, false, "darwin"); ok {
			t.Errorf("%+v became %q", k, spec)
		}
	}
}

// TestNativeShortcutsFollowTheTable: the keys the app binds itself are the
// table's — ⌘1–9 raise windows and ⌃Tab (with Shift, backwards) the recent
// conversation — so moving one in Settings moves it here, and freeing ⌘1
// leaves it to the page.
func TestNativeShortcutsFollowTheTable(t *testing.T) {
	goos := runtime.GOOS
	canon := func(k shortcutKey, reverse bool) string {
		c, ok := canonicalAccelerator(k, reverse, goos)
		if !ok {
			t.Fatalf("%+v: no canonical form", k)
		}
		return c
	}
	modOne := shortcutKey{Mod: true, Shift: boolPtr(false), Key: "1"}
	recent := shortcutKey{Ctrl: true, Key: "Tab"}

	got := nativeKeyActions(defaultNativeShortcuts())
	if a := got[canon(modOne, false)]; a != (nativeAction{id: "switch-window-1"}) {
		t.Errorf("⌘1 does %+v", a)
	}
	if a := got[canon(recent, false)]; a != (nativeAction{id: "recent-tab"}) {
		t.Errorf("⌃Tab does %+v", a)
	}
	if a := got[canon(recent, true)]; a != (nativeAction{id: "recent-tab", reverse: true}) {
		t.Errorf("⌃⇧Tab does %+v", a)
	}
	if len(got) != 11 {
		t.Errorf("%d keys bound by default, want 11 (nine windows, ⌃Tab both ways)", len(got))
	}

	moved := shortcutKey{Mod: true, Alt: true, Shift: boolPtr(false), Key: "3"}
	table := mergeNativeShortcuts(defaultNativeShortcuts(), map[string][]shortcutKey{
		"switch-window-1":   {},
		"switch-window-3":   {moved},
		"jump-to-attention": {modOne}, // a page command: never the app's
	})
	got = nativeKeyActions(table)
	if _, bound := got[canon(modOne, false)]; bound {
		t.Error("⌘1 is still the app's after window 1 let go of it")
	}
	if a := got[canon(moved, false)]; a != (nativeAction{id: "switch-window-3"}) {
		t.Errorf("the moved key does %+v", a)
	}
	if a := got[canon(recent, false)]; a.id != "recent-tab" {
		t.Error("a command the report did not name lost its key")
	}
}

// TestShortcutActionsKeepAnotherComputersPagesOut: a window showing another
// computer's server reads this computer's shortcuts, but never rewrites them
// or the keys the app binds.
func TestShortcutActionsKeepAnotherComputersPagesOut(t *testing.T) {
	if windowActions["shortcuts"].remote == nil {
		t.Error("a remote window cannot read the shortcuts")
	}
	for _, action := range []string{"save-shortcuts", "native-shortcuts"} {
		act, ok := windowActions[action]
		if !ok {
			t.Errorf("no %s action", action)
		} else if act.remote != nil {
			t.Errorf("a remote window may %s", action)
		}
	}
}

// TestSavedShortcutsAreTheMachinePreference: the app keeps the shortcuts where
// a browser on this computer's server starts from (the Machine preference in
// settings.json), drops a set with nothing in it, and refuses what is not one.
func TestSavedShortcutsAreTheMachinePreference(t *testing.T) {
	t.Setenv("JUGGLER_CONFIG_DIR", t.TempDir())
	set := `{"mac":{},"other":{"undo":[{"mod":true,"key":"y"}]}}`
	if _, err := saveShortcutOverrides([]byte(`{"overrides":` + set + `}`)); err != nil {
		t.Fatalf("save: %v", err)
	}
	gs, err := core.LoadGlobalSettings()
	if err != nil {
		t.Fatal(err)
	}
	var stored, want any
	if err := json.Unmarshal(gs.UI[shortcutsPref], &stored); err != nil {
		t.Fatalf("stored %s: %v", gs.UI[shortcutsPref], err)
	}
	_ = json.Unmarshal([]byte(set), &want)
	if !reflect.DeepEqual(stored, want) {
		t.Errorf("stored %s, want %s", gs.UI[shortcutsPref], set)
	}
	if read := readShortcutOverrides(); string(read) != string(gs.UI[shortcutsPref]) {
		t.Errorf("read back %s", read)
	}

	if _, err := saveShortcutOverrides([]byte(`{"overrides":{"mac":{},"other":{}}}`)); err != nil {
		t.Fatalf("save empty: %v", err)
	}
	if gs, _ := core.LoadGlobalSettings(); gs.UI[shortcutsPref] != nil {
		t.Errorf("an empty set was stored: %s", gs.UI[shortcutsPref])
	}
	for _, bad := range []string{`not json`, `{"overrides":[1]}`, `{"overrides":"x"}`} {
		if _, err := saveShortcutOverrides([]byte(bad)); err == nil {
			t.Errorf("%s was saved", bad)
		}
	}
}
