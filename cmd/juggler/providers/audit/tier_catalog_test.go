//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package audit

import (
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// tierPickNotNewest records the catalogued models newer than a tier's pick
// that the pick passes over on purpose, keyed "provider/newer-id", each with
// the reason. Anything not listed here that looseNewerThan finds fails
// TestTierHintsPickNewestCatalogued.
var tierPickNotNewest = map[string]string{}

// tierLists names the hint lists a model is derived through on a user's
// behalf.
var tierLists = []struct {
	name  string
	hints func(provider.ProviderInfo) []string
}{
	{"cheap", func(info provider.ProviderInfo) []string { return info.CheapModels }},
	{"default", func(info provider.ProviderInfo) []string { return info.DefaultModels }},
	{"standard", stepDownStandards},
}

// stepDownStandards is every everyday line a provider's StepDowns step a
// premium model down to, in rule order.
func stepDownStandards(info provider.ProviderInfo) []string {
	var hints []string
	for _, rule := range info.StepDowns {
		hints = append(hints, rule.Standard...)
	}
	return hints
}

// TestTierHintsPickNewestCatalogued checks the hint lists of every provider
// with a catalog (tierLists) against that catalog, without the network: each
// list must resolve to a catalogued model, and to the newest of its line.
//
// A list that has fallen behind has no symptom. A tab is named, a new
// conversation starts, or delegated work runs, on last generation's model,
// which works, so nobody notices. This is what turns a vendor shipping a newer
// model into a failure at the moment the catalog learns of it.
//
// A provider with one vendor's step-down rule must also list a model of each
// premium line it names: a line renamed under the rule stops stepping down,
// which is just as silent.
//
// "Newest of its line" is judged by looseNewerThan, which is deliberately more
// generous than the resolver: it reads any version after the vendor stem and
// asks only that the newer id carries the pick's words. A rule that skips a
// newer model because it was spelt differently is caught, not trusted.
func TestTierHintsPickNewestCatalogued(t *testing.T) {
	registerCatalogProviders()

	checked := 0
	for _, info := range provider.ListProviderInfos() {
		if len(info.ModelContextWindows) == 0 {
			continue
		}
		ids := make([]string, 0, len(info.ModelContextWindows))
		for id := range info.ModelContextWindows {
			ids = append(ids, id)
		}
		sort.Strings(ids)

		checked += checkTierHints(t, info, ids)
	}

	if checked == 0 {
		t.Fatal("no tier hints were checked — either every provider lost its hints, or registration is not doing anything")
	}
	t.Logf("checked %d tier hint lists", checked)
}

// checkTierHints resolves info's hint lists (tierLists) against ids — its
// catalog, or the list it serves right now — and fails a tier that resolves to
// nothing, or to anything but the newest of its line. It returns how many tier
// hint lists it checked.
func checkTierHints(t *testing.T, info provider.ProviderInfo, ids []string) int {
	t.Helper()
	checked := 0
	for _, tier := range tierLists {
		hints := tier.hints(info)
		if len(hints) == 0 {
			continue
		}
		checked++
		pick := provider.ResolveModelHints(hints, ids)
		if pick == "" {
			t.Errorf("%s: no %s-tier hint (%v) names any of its models — the tier resolves to nothing here",
				info.Name, tier.name, hints)
			continue
		}
		checkPickIsNewest(t, info.Name, tier.name, pick, ids)
		// Each family rule is a line of its own on an aggregator, which serves
		// several vendors' lines side by side, so each one that resolves must
		// pick the newest of its own line too.
		for _, hint := range hints {
			if !provider.IsModelFamily(hint) {
				continue
			}
			if own := provider.ResolveModelHints([]string{hint}, ids); own != "" && own != pick {
				checkPickIsNewest(t, info.Name, tier.name+" "+hint, own, ids)
			}
		}
	}
	// An aggregator need not serve every vendor's premium lines, so only a
	// single vendor's rule is held to naming models it lists.
	if len(info.StepDowns) == 1 {
		for _, hint := range info.StepDowns[0].Above {
			if !slices.ContainsFunc(ids, func(id string) bool { return provider.MatchesModelHint(hint, id) }) {
				t.Errorf("%s: the step-down rule's premium line %q names none of its models — renamed or retired? A conversation on its successor would no longer step down",
					info.Name, hint)
			}
		}
	}
	return checked
}

func checkPickIsNewest(t *testing.T, providerName, tier, pick string, ids []string) {
	t.Helper()
	for _, newer := range looseNewerThan(pick, ids) {
		if reason, decided := tierPickNotNewest[providerName+"/"+newer]; decided {
			t.Logf("%s: %s tier passes over %s on purpose: %s", providerName, tier, newer, reason)
			continue
		}
		t.Errorf("%s: the %s tier picks %s, but the newer %s of the same line is listed beside it — update the hint, or record why in tierPickNotNewest",
			providerName, tier, pick, newer)
	}
}

// looseNewerThan returns the ids that read as a newer version of pick's line:
// the same vendor stem, every word pick carries, and a higher version. It
// returns nothing for a pick whose version it cannot read (an alias).
func looseNewerThan(pick string, ids []string) []string {
	stem, version, words, ok := looseLine(pick)
	if !ok {
		return nil
	}
	var newer []string
	for _, id := range ids {
		s, v, w, ok := looseLine(id)
		if !ok || s != stem || compareLooseVersions(v, version) <= 0 {
			continue
		}
		carriesAll := true
		for _, word := range words {
			if !slices.Contains(w, word) {
				carriesAll = false
				break
			}
		}
		if carriesAll {
			newer = append(newer, id)
		}
	}
	return newer
}

// looseLine splits a model id into its vendor stem, its version and the other
// words in it. The version is the first token after the stem that is a number,
// dotted or not and optionally after one letter ("k3", "v4.1"), together with
// any one- or two-digit tokens straight after it ("4-5"). Tokens of four or
// more digits are dates and are dropped. ok is false when no version is found.
func looseLine(id string) (stem string, version []int, words []string, ok bool) {
	id = strings.ToLower(id)
	id = id[strings.LastIndex(id, "/")+1:]
	id, _, _ = strings.Cut(strings.TrimPrefix(id, "~"), ":")
	tokens := strings.Split(id, "-")
	stem = tokens[0]
	inVersion := false
	for _, tok := range tokens[1:] {
		if inVersion && len(tok) <= 2 && isDigits(tok) {
			n, _ := strconv.Atoi(tok)
			version = append(version, n)
			continue
		}
		inVersion = false
		if version == nil {
			body := tok
			if len(body) > 1 && body[0] >= 'a' && body[0] <= 'z' {
				body = body[1:]
			}
			if parts, ok := dottedNumber(body); ok && len(parts[0]) <= 2 {
				for _, p := range parts {
					n, _ := strconv.Atoi(p)
					version = append(version, n)
				}
				inVersion = true
				continue
			}
		}
		if len(tok) >= 4 && isDigits(tok) {
			continue
		}
		words = append(words, tok)
	}
	return stem, version, words, version != nil
}

func dottedNumber(s string) ([]string, bool) {
	parts := strings.Split(s, ".")
	for _, p := range parts {
		if !isDigits(p) {
			return nil, false
		}
	}
	return parts, true
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// compareLooseVersions orders two versions part by part, a missing part
// reading as 0 ("5" == "5.0").
func compareLooseVersions(a, b []int) int {
	for i := 0; i < max(len(a), len(b)); i++ {
		var x, y int
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}
