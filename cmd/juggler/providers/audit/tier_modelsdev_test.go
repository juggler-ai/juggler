//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package audit

import (
	"encoding/json"
	"os"
	"sort"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// tierModelsDevIDs maps each provider whose tier hints are audited against
// models.dev to the models.dev provider listing the same models: every table
// modelsDevIDs maps, plus the gateways whose models come only from a live list,
// which models.dev lists too.
var tierModelsDevIDs = func() map[string]string {
	ids := map[string]string{"openrouter": "openrouter", "copilot": "github-copilot"}
	for name, devID := range modelsDevIDs {
		ids[name] = devID
	}
	return ids
}()

// tierAuditExceptions records the tier findings against models.dev that are
// decisions rather than drift, keyed "provider/tier", each with the reason.
var tierAuditExceptions = map[string]string{}

// modelsDevModel is the part of a models.dev model entry the tier audit reads.
type modelsDevModel struct {
	Family      string `json:"family"`
	ReleaseDate string `json:"release_date"`
	ToolCall    bool   `json:"tool_call"`
	Type        string `json:"type"`
	Status      string `json:"status"`
	Modalities  struct {
		Output []string `json:"output"`
	} `json:"modalities"`
	Cost struct {
		Input  float64 `json:"input"`
		Output float64 `json:"output"`
	} `json:"cost"`
}

// TestModelTiersAgainstModelsDev resolves every provider's hint lists
// (tierLists) against the models models.dev lists for that provider —
// the current, non-deprecated chat models — and fails where a hint has fallen
// behind the vendor. It is the half of `make models-sync` that keeps the tier
// rules honest, and the snapshot is written only when it passes, so a release
// cannot ship tier rules nobody checked against the vendors' current lines.
//
// It fails when:
//
//   - a tier of a single-vendor provider resolves to nothing at all, or a hint
//     naming one model outright names nothing (it was retired or renamed);
//   - a family hint's pick is not the newest of its line by models.dev's own
//     `family` field: a member released later, at another version, means the
//     vendor shipped a newer model the rule does not read (a new spelling, a
//     new suffix);
//   - a hint naming one model outright ("gemini-4-hydrogen") has a later major
//     version of its vendor listed beside it, which it will never move to.
//
// tierAuditExceptions records the findings that are decisions. Opt-in, like
// TestModelsDevDrift: it reads the catalogue named by JUGGLER_MODELSDEV_API.
func TestModelTiersAgainstModelsDev(t *testing.T) {
	path := os.Getenv("JUGGLER_MODELSDEV_API")
	if path == "" {
		t.Skip("set JUGGLER_MODELSDEV_API to a models.dev api.json (`make models-sync` does) to audit the tier hints against it")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var upstream map[string]struct {
		Models map[string]modelsDevModel `json:"models"`
	}
	if err := json.Unmarshal(raw, &upstream); err != nil {
		t.Fatalf("decoding %s: %v", path, err)
	}

	registerCatalogProviders()
	infos := map[string]provider.ProviderInfo{}
	for _, info := range provider.ListProviderInfos() {
		infos[info.Name] = info
	}

	names := make([]string, 0, len(tierModelsDevIDs))
	for name := range tierModelsDevIDs {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		devID := tierModelsDevIDs[name]
		t.Run(name, func(t *testing.T) {
			info, ok := infos[name]
			if !ok {
				t.Fatalf("no built-in provider %q is registered; update tierModelsDevIDs", name)
			}
			dev, ok := upstream[devID]
			if !ok {
				t.Fatalf("models.dev has no provider %q any more; update tierModelsDevIDs", devID)
			}
			current := map[string]modelsDevModel{}
			for id, m := range dev.Models {
				if isChatModel(m.ToolCall, m.Type, m.Status, m.Modalities.Output) {
					current[id] = m
				}
			}
			ids := make([]string, 0, len(current))
			for id := range current {
				ids = append(ids, id)
			}
			sort.Strings(ids)

			for _, tier := range tierLists {
				hints := tier.hints(info)
				if len(hints) == 0 {
					continue
				}
				key := name + "/" + tier.name
				if reason, decided := tierAuditExceptions[key]; decided {
					t.Logf("%s: not audited, on purpose: %s", key, reason)
					continue
				}
				auditTierAgainstModelsDev(t, key, hints, ids, current)
			}
			auditCheapIsCheaper(t, name, info, ids, current)
		})
	}
}

// auditCheapIsCheaper fails when a provider's cheap tier resolves to a model
// models.dev prices above its standard tier's pick per input or per output
// token, or the same on both. (Ministral 8B and Mistral Small share an input
// price; the cheap one is a quarter of the price per output token.) The cheap
// rule names the line a vendor sells as its small one
// rather than any price, so this is what catches a vendor repricing that line,
// or a rule landing on the wrong model, before the cheap tier quietly costs
// more than the everyday one. A price of zero (a plan that bills no tokens) is
// no evidence either way.
func auditCheapIsCheaper(t *testing.T, name string, info provider.ProviderInfo, ids []string, current map[string]modelsDevModel) {
	t.Helper()
	if len(info.CheapModels) == 0 || len(info.StandardTierModels()) == 0 {
		return
	}
	key := name + "/cheap-price"
	if reason, decided := tierAuditExceptions[key]; decided {
		t.Logf("%s: not audited, on purpose: %s", key, reason)
		return
	}
	cheap := provider.ResolveModelHints(info.CheapModels, ids)
	standard := provider.ResolveModelHints(info.StandardTierModels(), ids, provider.ModelStem(cheap))
	if cheap == "" || standard == "" {
		return
	}
	c, s := current[cheap].Cost, current[standard].Cost
	if c.Input <= 0 || c.Output <= 0 || s.Input <= 0 || s.Output <= 0 {
		return
	}
	if c.Input > s.Input || c.Output > s.Output || (c.Input == s.Input && c.Output == s.Output) {
		t.Errorf("%s: the cheap tier picks %s ($%g/$%g per 1M), no cheaper than the standard tier's %s ($%g/$%g) — fix the cheap rule, or record why in tierAuditExceptions",
			key, cheap, c.Input, c.Output, standard, s.Input, s.Output)
		return
	}
	t.Logf("%s: cheap %s ($%g/$%g) is below standard %s ($%g/$%g)", key, cheap, c.Input, c.Output, standard, s.Input, s.Output)
}

func auditTierAgainstModelsDev(t *testing.T, key string, hints, ids []string, current map[string]modelsDevModel) {
	t.Helper()
	singleVendor := true
	for _, hint := range hints {
		if provider.ModelStem(hint) != provider.ModelStem(hints[0]) {
			singleVendor = false
		}
	}

	pick := provider.ResolveModelHints(hints, ids)
	switch {
	case pick != "":
		t.Logf("%s resolves to %s", key, pick)
	case singleVendor:
		t.Errorf("%s: no hint (%v) resolves to anything models.dev lists as current — the tier names a retired line", key, hints)
		return
	}

	for _, hint := range hints {
		own := provider.ResolveModelHints([]string{hint}, ids)
		if own == "" {
			if singleVendor && !provider.IsModelFamily(hint) {
				t.Errorf("%s: %q names nothing models.dev lists as current — retired or renamed?", key, hint)
			}
			continue
		}
		if !provider.IsModelFamily(hint) {
			for _, later := range laterMajors(own, ids) {
				t.Errorf("%s: %q is named outright, and models.dev lists %s, a later generation it will never move to — update the hint",
					key, hint, later)
			}
			continue
		}
		for _, newer := range newerInFamily(own, ids, current) {
			t.Errorf("%s: %q picks %s, but models.dev lists the later %s in the same %q family — the rule does not read it",
				key, hint, own, newer, current[own].Family)
		}
	}
}

// newerInFamily returns the ids models.dev puts in pick's family that were
// released after it at a higher version, or at one looseLine cannot read —
// leaving out "-latest" aliases, which point at a member, and variants of
// pick's own version or an older one, which a vendor may well ship later
// (gpt-6.1-sol-healthcare after gpt-6.2-sol).
func newerInFamily(pick string, ids []string, current map[string]modelsDevModel) []string {
	own := current[pick]
	if own.Family == "" {
		return nil
	}
	_, pickVersion, _, pickHasVersion := looseLine(pick)
	var newer []string
	for _, id := range ids {
		m := current[id]
		if id == pick || m.Family != own.Family || m.ReleaseDate <= own.ReleaseDate || strings.HasSuffix(id, "-latest") {
			continue
		}
		if _, v, _, ok := looseLine(id); ok && pickHasVersion && compareLooseVersions(v, pickVersion) <= 0 {
			continue
		}
		newer = append(newer, id)
	}
	return newer
}

// laterMajors returns the ids of pick's vendor stem whose major version is
// above pick's.
func laterMajors(pick string, ids []string) []string {
	stem, version, _, ok := looseLine(pick)
	if !ok {
		return nil
	}
	var later []string
	for _, id := range ids {
		s, v, _, ok := looseLine(id)
		if ok && s == stem && v[0] > version[0] {
			later = append(later, id)
		}
	}
	return later
}
