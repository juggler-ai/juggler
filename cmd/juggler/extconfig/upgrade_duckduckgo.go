//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package extconfig

import (
	"slices"

	"juggler/cmd/juggler/core"
	"juggler/internal/jlog"
)

// Where the Web search order names DuckDuckGo: as @juggler/core's backend in
// builds up to 0.8.7, and as one of the Web Search Services' since.
const (
	duckDuckGoKeyBefore = "@juggler/core/duckduckgo"
	duckDuckGoKeyAfter  = "@juggler/search-backends/duckduckgo"
)

// UpgradeDuckDuckGoKey renames DuckDuckGo in a stored Web search order to
// the key of the extension that provides it, in the same place, so a user who
// chose an order keeps searching with DuckDuckGo where they put it. An order
// that names it under both keys keeps the new one; an order not naming the old
// key, or none stored, is left alone.
//
// Every project's server runs it at start; it is idempotent, so two starting
// together agree.
func UpgradeDuckDuckGoKey() {
	if _, err := core.UpdateGlobalSettings(func(gs *core.GlobalSettings) bool {
		if gs.WebSearch.Order == nil || !slices.Contains(*gs.WebSearch.Order, duckDuckGoKeyBefore) {
			return false
		}
		order := slices.Clone(*gs.WebSearch.Order)
		if slices.Contains(order, duckDuckGoKeyAfter) {
			order = slices.DeleteFunc(order, func(key string) bool { return key == duckDuckGoKeyBefore })
		} else {
			order[slices.Index(order, duckDuckGoKeyBefore)] = duckDuckGoKeyAfter
		}
		gs.WebSearch.Order = &order
		return true
	}); err != nil {
		jlog.Error("extconfig: renaming DuckDuckGo in the Web search order: %v", err)
		return
	}
}
