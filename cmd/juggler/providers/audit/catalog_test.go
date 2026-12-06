//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package audit

import (
	"sort"
	"testing"

	"juggler/cmd/juggler/providers/builtin"
	"juggler/cmd/juggler/providers/provider"
)

// registerCatalogProviders registers every built-in provider that ships a
// static model catalog (builtin.Provider.Catalog) — not the CLI- and
// protocol-backed ones, whose models come from a subprocess, nor
// customprovider, whose catalog is whatever endpoints the user configured.
//
// Registration is idempotent per process — the registry replaces a name — so
// tests in this package may call it freely.
func registerCatalogProviders() {
	for _, p := range builtin.All {
		if p.Catalog {
			p.Register()
		}
	}
}

// TestCatalogInvariants checks every catalogued model of every provider against
// the rules a limit pair must satisfy to be usable, without touching the
// network. These are the failures no amount of live discovery can rescue,
// because they are wrong before a request is ever built:
//
//   - A window of zero or less is not a limit. Admission fails closed on an
//     unknown window, which is the right answer for a model nobody catalogued —
//     but an entry that exists and says nothing is just a broken entry.
//   - An output cap at or above the window leaves no room for input at all. The
//     provider answers such a request with a 400, so the model is unusable for
//     as long as the entry stands. (The server's normalizeOutputLimit catches
//     this at runtime and substitutes a derived reserve, which is a safety net,
//     not a licence to ship the number.)
//   - A resolver and a map that disagree about the same model would make the
//     window depend on which of the two a caller happened to ask.
func TestCatalogInvariants(t *testing.T) {
	registerCatalogProviders()

	checked := 0
	for _, info := range provider.ListProviderInfos() {
		ids := make([]string, 0, len(info.ModelContextWindows))
		for id := range info.ModelContextWindows {
			ids = append(ids, id)
		}
		sort.Strings(ids)

		for _, id := range ids {
			checked++
			window := info.ModelContextWindows[id]
			if window <= 0 {
				t.Errorf("%s/%s: catalogued with a context window of %d", info.Name, id, window)
				continue
			}
			if info.ResolveModelCapabilities == nil {
				continue
			}
			caps, ok := info.ResolveModelCapabilities(id)
			if !ok {
				t.Errorf("%s/%s: listed in ModelContextWindows but resolves no static capabilities, so admission cannot size it", info.Name, id)
				continue
			}
			if caps.ContextWindowTokens != int64(window) {
				t.Errorf("%s/%s: resolver says the window is %d, the catalog map says %d", info.Name, id, caps.ContextWindowTokens, window)
			}
			// A zero output cap is not a fault: several providers deliberately
			// leave it to the server's derived safety reserve. A positive one
			// has to fit.
			if caps.MaxOutputTokens > 0 && caps.MaxOutputTokens >= int64(window) {
				t.Errorf("%s/%s: output cap %d is at or above the %d window, leaving no room for input — the provider 400s every request",
					info.Name, id, caps.MaxOutputTokens, window)
			}
		}
	}

	if checked == 0 {
		t.Fatal("no catalogued models were checked — the provider registration list is not doing anything")
	}
	t.Logf("checked %d catalogued models", checked)
}
