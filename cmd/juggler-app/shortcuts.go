//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"juggler/cmd/juggler/core"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// The app keeps this computer's keyboard shortcuts (window protocol 3).
//
// The shortcut table is the page's (web/js/services/key-shortcut-manager.js):
// every command, its shipped keys, and the user's changes to them. The app
// keeps two things for it:
//
//   - The user's changes, as the Machine preference shortcutsPref in this
//     computer's settings.json — where a browser viewing this computer's
//     server starts from too. Every window the app hosts reads them from here
//     (controlShortcuts) and is told when they change (saveShortcuts), so a key
//     means the same thing in every window, whichever server it shows.
//   - The keys in force for the commands the app dispatches itself: ⌘1–9 and
//     ⌃Tab, which reach every window whatever has focus in it, and the macOS
//     menu items' accelerators. A page on this computer's server reports them
//     whole (controlNativeShortcuts), so the app holds no copy of the shipped
//     keys beyond the first-launch fallback (defaultNativeShortcuts); the last
//     table reported is kept in workspace.json, so the next launch binds the
//     user's keys before any page has loaded.

// shortcutsPref is the settings.json `ui` key the user's changes are kept
// under: services/shortcut-store.js SHORTCUTS_PREF.
const shortcutsPref = "juggler-shortcuts"

// shortcutKey is one key as the page's shortcut table writes it (KeyBinding in
// key-shortcut-manager.js). Mod is ⌘ on macOS and Ctrl elsewhere; Ctrl is the
// Control key on every platform; a nil Shift accepts either. Fields the table
// adds for its own listings (platform, browserClaims) are ignored.
type shortcutKey struct {
	Mod        bool   `json:"mod,omitempty"`
	Ctrl       bool   `json:"ctrl,omitempty"`
	Alt        bool   `json:"alt,omitempty"`
	Shift      *bool  `json:"shift,omitempty"`
	Key        string `json:"key"`
	DisplayKey string `json:"displayKey,omitempty"`
}

// namedShortcutKeys maps the KeyboardEvent.key names the table uses to the
// key names a Wails accelerator takes.
var namedShortcutKeys = map[string]string{
	"ArrowUp": "up", "ArrowDown": "down", "ArrowLeft": "left", "ArrowRight": "right",
	"PageUp": "page up", "PageDown": "page down", "Home": "home", "End": "end",
	"Tab": "tab", "Enter": "enter", "Escape": "escape", "Backspace": "backspace",
	"Delete": "delete", " ": "space", "+": "plus",
}

// functionKey matches F1–F35, which Wails names as such.
var functionKey = regexp.MustCompile(`^F([1-9]|[12][0-9]|3[0-5])$`)

// wailsKeyName is k's key as a Wails accelerator names it, and whether Wails
// has a name for it at all.
func wailsKeyName(k shortcutKey) (string, bool) {
	if name, ok := namedShortcutKeys[k.Key]; ok {
		return name, true
	}
	// Zoom In's '=' is shown as '+' and has always been the menu's "plus".
	if k.Key == "=" && k.DisplayKey == "+" {
		return "plus", true
	}
	if functionKey.MatchString(k.Key) {
		return strings.ToLower(k.Key), true
	}
	if len(k.Key) == 1 && k.Key[0] > ' ' && k.Key[0] < 0x7f {
		return strings.ToLower(k.Key), true
	}
	return "", false
}

// acceleratorFor is k as a Wails accelerator for goos ("CmdOrCtrl+Shift+g"),
// with Shift added when reverse is set; false when Wails cannot bind its key.
func acceleratorFor(k shortcutKey, reverse bool, goos string) (string, bool) {
	key, ok := wailsKeyName(k)
	if !ok {
		return "", false
	}
	var parts []string
	if k.Mod {
		parts = append(parts, "CmdOrCtrl")
	}
	// Off macOS the Control key is the command key: named once.
	if k.Ctrl && (goos == "darwin" || !k.Mod) {
		parts = append(parts, "Ctrl")
	}
	if k.Alt {
		parts = append(parts, "OptionOrAlt")
	}
	if reverse || (k.Shift != nil && *k.Shift) {
		parts = append(parts, "Shift")
	}
	return strings.Join(append(parts, key), "+"), true
}

// shortcutModifierNames is how Wails spells each modifier in the canonical
// form of an accelerator on each platform (application/keys.go).
var shortcutModifierNames = map[string]map[string]string{
	"darwin":  {"CmdOrCtrl": "Cmd", "Ctrl": "Ctrl", "OptionOrAlt": "Option", "Shift": "Shift"},
	"windows": {"CmdOrCtrl": "Ctrl", "Ctrl": "Ctrl", "OptionOrAlt": "Alt", "Shift": "Shift"},
	"linux":   {"CmdOrCtrl": "Ctrl", "Ctrl": "Ctrl", "OptionOrAlt": "Alt", "Shift": "Shift"},
}

// canonicalAccelerator is k's accelerator in the form Wails looks a pressed
// key up by on goos: modifiers named for the platform and sorted, then the key
// upper-cased ("Cmd+Shift+G"). An app-wide binding must be added under exactly
// this string, since Wails stores those as given and never normalises the key
// it is pressed with (TestShortcutAcceleratorsAreWhatWailsLooksUp).
func canonicalAccelerator(k shortcutKey, reverse bool, goos string) (string, bool) {
	spec, ok := acceleratorFor(k, reverse, goos)
	if !ok {
		return "", false
	}
	names := shortcutModifierNames[goos]
	if names == nil {
		names = shortcutModifierNames["linux"]
	}
	parts := strings.Split(spec, "+")
	key := parts[len(parts)-1]
	if key == "plus" {
		key = "+"
	}
	var mods []string
	for _, m := range parts[:len(parts)-1] {
		if name := names[m]; !slices.Contains(mods, name) {
			mods = append(mods, name)
		}
	}
	slices.Sort(mods)
	return strings.Join(append(mods, strings.ToUpper(key)), "+"), true
}

// boolPtr is a pointer to b, for shortcutKey.Shift.
func boolPtr(b bool) *bool { return &b }

// defaultNativeShortcuts is the first launch's table, before any page has
// reported one: the keys key-shortcut-manager.js ships for the commands the
// app dispatches itself. The menu items keep the accelerators menuSpec gives
// them until a page reports theirs.
func defaultNativeShortcuts() map[string][]shortcutKey {
	table := map[string][]shortcutKey{"recent-tab": {{Ctrl: true, Key: "Tab"}}}
	for n := 1; n <= 9; n++ {
		table["switch-window-"+strconv.Itoa(n)] = []shortcutKey{{Mod: true, Shift: boolPtr(false), Key: strconv.Itoa(n)}}
	}
	return table
}

// mergeNativeShortcuts is cur with each command reported replacing its keys
// there. A command the report leaves out keeps the keys it had, so a page that
// knows fewer commands than the app cannot unbind the rest.
func mergeNativeShortcuts(cur, reported map[string][]shortcutKey) map[string][]shortcutKey {
	next := make(map[string][]shortcutKey, len(cur)+len(reported))
	for id, keys := range cur {
		next[id] = keys
	}
	for id, keys := range reported {
		next[id] = keys
	}
	return next
}

// nativeAction is what a key the app binds itself does: the command, and
// whether it runs that command backwards (recent-tab with Shift).
type nativeAction struct {
	id      string
	reverse bool
}

// windowNumber is the n of switch-window-n, or 0 for any other command.
func windowNumber(id string) int {
	if s, ok := strings.CutPrefix(id, "switch-window-"); ok {
		if n, err := strconv.Atoi(s); err == nil && n >= 1 && n <= 9 {
			return n
		}
	}
	return 0
}

// nativeKeyActions is every key the app binds itself under table, by its
// canonical accelerator on this platform. Only the commands the app dispatches
// appear: a page command given a key in the table is the page's to dispatch.
func nativeKeyActions(table map[string][]shortcutKey) map[string]nativeAction {
	actions := map[string]nativeAction{}
	for id, keys := range table {
		if id != "recent-tab" && windowNumber(id) == 0 {
			continue
		}
		for _, k := range keys {
			if c, ok := canonicalAccelerator(k, false, runtime.GOOS); ok {
				actions[c] = nativeAction{id: id}
			}
			if id != "recent-tab" {
				continue
			}
			if c, ok := canonicalAccelerator(k, true, runtime.GOOS); ok {
				actions[c] = nativeAction{id: id, reverse: true}
			}
		}
	}
	return actions
}

// runNativeAction does what a key the app binds itself does, in window w.
func (a *appState) runNativeAction(act nativeAction, w application.Window) {
	if n := windowNumber(act.id); n > 0 {
		go a.raiseWindowNumber(n)
		return
	}
	// recent-tab: the switcher in this window (recent-tab-switcher.js). Only the
	// Tab press is claimed: the Control key's own keydown and keyup still reach
	// the page, which is how the switcher knows when the hold ends.
	direction := "next"
	if act.reverse {
		direction = "prev"
	}
	w.ExecJS("window.dispatchEvent(new CustomEvent('juggler:recent-tab',{detail:{direction:'" + direction + "'}}))")
}

// applyNativeShortcuts puts table in force: the app-wide key bindings it
// names, replacing the last table's, and on macOS the accelerators of the menu
// items it names. Bound app-wide rather than per window so a key moves in
// every window at once, including ones opened later.
func (a *appState) applyNativeShortcuts(table map[string][]shortcutKey) {
	actions := nativeKeyActions(table)
	a.reg(func(st *regState) {
		for c := range st.nativeKeys {
			if _, keep := actions[c]; !keep {
				a.app.KeyBinding.Remove(c)
			}
		}
		for c, act := range actions {
			a.app.KeyBinding.Add(c, func(w application.Window) { a.runNativeAction(act, w) })
		}
		st.nativeKeys = actions
		st.nativeTable = table
	})
	if runtime.GOOS != "darwin" || len(a.menuShortcuts) == 0 || !a.launched.Load() {
		return
	}
	application.InvokeAsync(func() {
		for id, item := range a.menuShortcuts {
			keys, named := table[id]
			if !named {
				continue
			}
			if accel, ok := menuAccelerator(keys, "darwin"); ok {
				item.SetAccelerator(accel)
			} else {
				item.RemoveAccelerator()
			}
		}
	})
}

// menuAccelerator is the accelerator a menu item takes from its command's
// keys: the first, which is the one the page advertises; false for none.
func menuAccelerator(keys []shortcutKey, goos string) (string, bool) {
	if len(keys) == 0 {
		return "", false
	}
	return acceleratorFor(keys[0], false, goos)
}

// currentNativeShortcuts is the table in force.
func (a *appState) currentNativeShortcuts() map[string][]shortcutKey {
	var table map[string][]shortcutKey
	a.reg(func(st *regState) { table = st.nativeTable })
	return table
}

// maxShortcutsBody bounds what a page may send: the whole table of one
// platform family, with room to spare.
const maxShortcutsBody = 64 << 10

// readShortcutOverrides is the user's changes as stored, or nil for none.
func readShortcutOverrides() json.RawMessage {
	gs, err := core.LoadGlobalSettings()
	if err != nil || gs == nil {
		return nil
	}
	return gs.UI[shortcutsPref]
}

// errNotShortcuts is a body that does not hold a set of shortcuts.
var errNotShortcuts = errors.New("not a set of shortcuts")

// saveShortcutOverrides stores the set in body ({"overrides": …}) as the
// Machine preference, or forgets it when neither platform family has a key in
// it, and returns what is stored (null for none).
func saveShortcutOverrides(body []byte) (json.RawMessage, error) {
	var req struct {
		Overrides map[string]map[string]json.RawMessage `json:"overrides"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		return nil, fmt.Errorf("%w: %v", errNotShortcuts, err)
	}
	empty := true
	for _, half := range req.Overrides {
		if len(half) > 0 {
			empty = false
		}
	}
	value := json.RawMessage("null")
	if !empty {
		raw, err := json.Marshal(req.Overrides)
		if err != nil {
			return nil, err
		}
		value = raw
	}
	var mergeErr error
	if _, err := core.UpdateGlobalSettings(func(gs *core.GlobalSettings) bool {
		next, err := core.MergeUIPrefs(gs.UI, map[string]json.RawMessage{shortcutsPref: value})
		if err != nil {
			mergeErr = err
			return false
		}
		gs.UI = next
		return true
	}); err != nil {
		return nil, err
	}
	if mergeErr != nil {
		return nil, mergeErr
	}
	return value, nil
}

// controlShortcuts answers a page asking for this computer's shortcuts:
// {"overrides": …}, null for none. Any window may ask, including one showing
// another computer's server, whose keys are this computer's.
func (a *appState) controlShortcuts(w http.ResponseWriter, _ *http.Request, _ *winEntry) {
	overrides := readShortcutOverrides()
	if overrides == nil {
		overrides = json.RawMessage("null")
	}
	writeJSON(w, http.StatusOK, map[string]json.RawMessage{"overrides": overrides})
}

// controlSaveShortcuts stores the set a page on this computer's server sends
// and tells every window, whichever server it shows.
func (a *appState) controlSaveShortcuts(w http.ResponseWriter, r *http.Request, e *winEntry) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxShortcutsBody+1))
	if err != nil || len(body) > maxShortcutsBody {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	stored, err := saveShortcutOverrides(body)
	if err != nil {
		logf("shortcuts: window %s: %v", e.id, err)
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	// json.Marshal escapes <, > and & in strings, so the set is safe inside a
	// script.
	a.execJSInAllWindows("window.dispatchEvent(new CustomEvent('juggler:shortcuts-changed',{detail:{overrides:" + string(stored) + "}}))")
	w.WriteHeader(http.StatusNoContent)
}

// controlNativeShortcuts takes a page's report of the keys in force for the
// commands the app dispatches itself ({"table": {id: [key…]}}), puts them in
// force, and keeps them for the next launch.
func (a *appState) controlNativeShortcuts(w http.ResponseWriter, r *http.Request, e *winEntry) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxShortcutsBody+1))
	if err != nil || len(body) > maxShortcutsBody {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	var req struct {
		Table map[string][]shortcutKey `json:"table"`
	}
	if err := json.Unmarshal(body, &req); err != nil || req.Table == nil {
		logf("shortcuts: window %s reported no table: %v", e.id, err)
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	table := mergeNativeShortcuts(a.currentNativeShortcuts(), req.Table)
	a.applyNativeShortcuts(table)
	a.workspace.saveNativeShortcuts(table)
	w.WriteHeader(http.StatusNoContent)
}

// startNativeShortcuts binds the keys of the last table a page reported, or
// the first launch's, before any window opens. initApplication calls it once
// the menu is built.
func (a *appState) startNativeShortcuts() {
	a.applyNativeShortcuts(a.startupShortcuts)
}

// loadStartupShortcuts reads the table menuSpec and startNativeShortcuts
// begin from.
func (a *appState) loadStartupShortcuts() {
	a.startupShortcuts = mergeNativeShortcuts(defaultNativeShortcuts(), a.workspace.loadNativeShortcuts())
}
