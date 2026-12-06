//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package audit

import (
	"encoding/json"
	"os"
	"slices"
	"sort"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// thinkingLevelDisagreements records the catalogued models whose reasoning
// levels differ from models.dev's on purpose, keyed "provider/model", each with
// the reason ours are right. Anything not listed here that offers a level
// models.dev does not list fails TestThinkingLevelsAgainstModelsDev.
var thinkingLevelDisagreements = map[string]string{}

// reasoningOption is one entry of a models.dev model's reasoning_options: an
// "effort" list of accepted values, a "toggle" (reasoning can be switched off),
// or a "budget_tokens" range.
type reasoningOption struct {
	Type   string   `json:"type"`
	Values []string `json:"values"`
}

// TestThinkingLevelsAgainstModelsDev compares the reasoning levels each
// provider offers its catalogued models offline (ProviderInfo.ThinkingLevels —
// the hand-kept per-model sets, since no listing of OpenAI's or Google's says
// which levels a model takes) with the effort values models.dev records for
// the same model.
//
// A level we offer that models.dev does not list fails: sent, it is a level
// the model may reject with a 400. "none" (and "off") is matched by models.dev
// listing it or listing a toggle. Levels models.dev lists that we do not offer
// are logged, not failed — offering fewer is the safe direction, and our sets
// are kept to the vendor's own documentation, which models.dev, written by hand
// by its contributors, can run ahead of. A model models.dev records no effort
// values for is skipped.
//
// thinkingLevelDisagreements records the differences that are decisions. Opt-in,
// like TestModelsDevDrift: it reads the catalogue named by JUGGLER_MODELSDEV_API,
// and `make models-sync` writes no snapshot until it passes.
func TestThinkingLevelsAgainstModelsDev(t *testing.T) {
	path := os.Getenv("JUGGLER_MODELSDEV_API")
	if path == "" {
		t.Skip("set JUGGLER_MODELSDEV_API to a models.dev api.json (`make models-sync` does) to audit the thinking levels against it")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var upstream map[string]struct {
		Models map[string]struct {
			ReasoningOptions []reasoningOption `json:"reasoning_options"`
		} `json:"models"`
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
	checked := 0
	for _, name := range names {
		devID := modelsDevIDs[name]
		t.Run(name, func(t *testing.T) {
			info, ok := infos[name]
			if !ok {
				t.Fatalf("no built-in provider %q is registered; update modelsDevIDs", name)
			}
			if info.ThinkingLevels == nil {
				t.Skipf("%s keeps no offline level sets", name)
			}
			dev, ok := upstream[devID]
			if !ok {
				t.Fatalf("models.dev has no provider %q any more; update modelsDevIDs", devID)
			}
			folded := make(map[string]string, len(dev.Models))
			for id := range dev.Models {
				folded[strings.ToLower(id)] = id
			}
			ids := make([]string, 0, len(info.ModelContextWindows))
			for id := range info.ModelContextWindows {
				ids = append(ids, id)
			}
			sort.Strings(ids)

			for _, id := range ids {
				ours := info.ThinkingLevels(id)
				devModelID, listed := folded[strings.ToLower(id)]
				if len(ours) == 0 || !listed {
					continue
				}
				efforts, toggle, hasEffort := effortValues(dev.Models[devModelID].ReasoningOptions)
				if !hasEffort {
					continue
				}
				checked++
				key := name + "/" + id
				if reason, decided := thinkingLevelDisagreements[key]; decided {
					t.Logf("%s: differs from models.dev on purpose: %s", key, reason)
					continue
				}
				var unlisted, unoffered []string
				for _, level := range ours {
					if slices.Contains(efforts, level) || ((level == "none" || level == "off") && toggle) {
						continue
					}
					unlisted = append(unlisted, level)
				}
				for _, level := range efforts {
					if !slices.Contains(ours, level) {
						unoffered = append(unoffered, level)
					}
				}
				if len(unlisted) > 0 {
					t.Errorf("%s offers %v, but models.dev lists %v for it — a level the model does not take is a 400; check the vendor's docs and fix the set, or record why ours is right in thinkingLevelDisagreements",
						key, unlisted, efforts)
				}
				if len(unoffered) > 0 {
					t.Logf("%s: models.dev also lists %v, which we do not offer", key, unoffered)
				}
			}
		})
	}
	if checked == 0 {
		t.Fatal("no thinking levels were checked — either no provider keeps a level set, or none of their models carry effort values on models.dev")
	}
	t.Logf("checked the levels of %d catalogued models", checked)
}

// effortValues reads a models.dev reasoning_options list: the effort values it
// accepts, whether reasoning can be switched off, and whether it lists effort
// values at all.
func effortValues(options []reasoningOption) (efforts []string, toggle, hasEffort bool) {
	for _, o := range options {
		switch o.Type {
		case "effort":
			efforts = append(efforts, o.Values...)
			hasEffort = true
		case "toggle":
			toggle = true
		}
	}
	if slices.Contains(efforts, "none") {
		toggle = true
	}
	return efforts, toggle, hasEffort
}
