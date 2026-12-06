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
//   - a tier resolves to nothing at all, or a hint naming one model outright
//     names nothing (it was retired or renamed);
//   - a family hint's pick is not the newest of its line by models.dev's own
//     `family` field: a member released later, at another version, means the
//     vendor shipped a newer model the rule does not read (a new spelling, a
//     new suffix);
//   - a hint naming one model outright ("gemini-4-carbon") has a later major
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

	names := make([]string, 0, len(modelsDevIDs))
	for name := range modelsDevIDs {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		devID := modelsDevIDs[name]
		t.Run(name, func(t *testing.T) {
			info, ok := infos[name]
			if !ok {
				t.Fatalf("no built-in provider %q is registered; update modelsDevIDs", name)
			}
			dev, ok := upstream[devID]
			if !ok {
				t.Fatalf("models.dev has no provider %q any more; update modelsDevIDs", devID)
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
			auditStepDownsPriced(t, name, info, ids, current)
		})
	}
}

// auditCheapIsCheaper fails when a provider's cheap tier resolves to a model
// models.dev prices above the median of the provider's current chat models per
// input or per output token, or at the median on both. (Ministral 8B sits at
// Mistral's median input price; its output is under half the median.) The cheap rule names the line a vendor
// sells as its small one rather than any price, so this is what catches a
// vendor repricing that line, or a rule landing on the wrong model, before the
// cheap tier quietly costs as much as the models it is meant to undercut. A
// price of zero (a plan that bills no tokens) is no evidence either way.
func auditCheapIsCheaper(t *testing.T, name string, info provider.ProviderInfo, ids []string, current map[string]modelsDevModel) {
	t.Helper()
	if len(info.CheapModels) == 0 {
		return
	}
	key := name + "/cheap-price"
	if reason, decided := tierAuditExceptions[key]; decided {
		t.Logf("%s: not audited, on purpose: %s", key, reason)
		return
	}
	cheap := provider.ResolveModelHints(info.CheapModels, ids)
	if cheap == "" {
		return
	}
	c := current[cheap].Cost
	if c.Input <= 0 || c.Output <= 0 {
		return
	}
	var inputs, outputs []float64
	for _, id := range ids {
		if m := current[id].Cost; m.Input > 0 && m.Output > 0 {
			inputs = append(inputs, m.Input)
			outputs = append(outputs, m.Output)
		}
	}
	if len(inputs) < 3 {
		return
	}
	in, out := median(inputs), median(outputs)
	if c.Input > in || c.Output > out || (c.Input == in && c.Output == out) {
		t.Errorf("%s: the cheap tier picks %s ($%g/$%g per 1M), no cheaper than the median of the provider's models ($%g/$%g) — fix the cheap rule, or record why in tierAuditExceptions",
			key, cheap, c.Input, c.Output, in, out)
		return
	}
	t.Logf("%s: cheap %s ($%g/$%g) is below the provider's median ($%g/$%g)", key, cheap, c.Input, c.Output, in, out)
}

// auditStepDownsPriced fails when a step-down rule's premium line is not
// priced above the everyday line it steps down to — dearer per input or per
// output token, and cheaper on neither — by models.dev's prices for the newest
// model of each. The rule is written as the vendor's line names, not prices,
// so this is what keeps a step-down from moving delegated work to a model
// that costs as much or more. A line models.dev does not list, or a price of
// zero, is no evidence either way (TestTierHintsPickNewestCatalogued checks
// the names).
func auditStepDownsPriced(t *testing.T, name string, info provider.ProviderInfo, ids []string, current map[string]modelsDevModel) {
	t.Helper()
	for _, rule := range info.StepDowns {
		standard := provider.ResolveModelHints(rule.Standard, ids)
		if standard == "" {
			continue
		}
		s := current[standard].Cost
		if s.Input <= 0 || s.Output <= 0 {
			continue
		}
		for _, hint := range rule.Above {
			above := provider.ResolveModelHints([]string{hint}, ids)
			if above == "" {
				continue
			}
			key := name + "/step-down " + hint
			if reason, decided := tierAuditExceptions[key]; decided {
				t.Logf("%s: not audited, on purpose: %s", key, reason)
				continue
			}
			a := current[above].Cost
			if a.Input <= 0 || a.Output <= 0 {
				continue
			}
			if a.Input < s.Input || a.Output < s.Output || (a.Input == s.Input && a.Output == s.Output) {
				t.Errorf("%s: %s ($%g/$%g per 1M) is not priced above %s ($%g/$%g), the everyday model it steps down to — fix the rule (provider.vendorStepDowns), or record why in tierAuditExceptions",
					key, above, a.Input, a.Output, standard, s.Input, s.Output)
				continue
			}
			t.Logf("%s: %s ($%g/$%g) steps down to %s ($%g/$%g)", key, above, a.Input, a.Output, standard, s.Input, s.Output)
		}
	}
}

// median returns the middle value of xs (the mean of the two middle values when
// there is an even number), sorting xs in place.
func median(xs []float64) float64 {
	sort.Float64s(xs)
	mid := len(xs) / 2
	if len(xs)%2 == 0 {
		return (xs[mid-1] + xs[mid]) / 2
	}
	return xs[mid]
}

func auditTierAgainstModelsDev(t *testing.T, key string, hints, ids []string, current map[string]modelsDevModel) {
	t.Helper()
	pick := provider.ResolveModelHints(hints, ids)
	if pick == "" {
		t.Errorf("%s: no hint (%v) resolves to anything models.dev lists as current — the tier names a retired line", key, hints)
		return
	}
	t.Logf("%s resolves to %s", key, pick)

	for _, hint := range hints {
		own := provider.ResolveModelHints([]string{hint}, ids)
		if own == "" {
			if !provider.IsModelFamily(hint) {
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
