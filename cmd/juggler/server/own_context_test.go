//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"testing"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
)

// The context meter attributes what a provider reports beyond Juggler's own
// request to that provider only when its model entry says it adds context of
// its own. Both ways a model gets published must carry it: dropped from one,
// the gap is silently spread over Juggler's parts instead.
func TestPublishedModelsCarryOwnContextBy(t *testing.T) {
	info := provider.ProviderInfo{Name: "p", OwnContextBy: "Some CLI", ModelContextWindows: map[string]int{"m": 1000}}
	listed := publishedModels(info, []provider.ModelInfo{{ID: "m"}}, core.GlobalSettings{})
	fallback := modelContextFallbacks(info, core.GlobalSettings{})
	for name, models := range map[string][]ModelWithContext{"listed": listed, "fallback": fallback} {
		if len(models) != 1 || models[0].OwnContextBy != "Some CLI" {
			t.Errorf("%s models %+v, want OwnContextBy %q", name, models, "Some CLI")
		}
	}
	if got := publishedModels(provider.ProviderInfo{Name: "q"}, []provider.ModelInfo{{ID: "m"}}, core.GlobalSettings{}); got[0].OwnContextBy != "" {
		t.Errorf("a provider adding nothing published OwnContextBy %q", got[0].OwnContextBy)
	}
}

// The footer tells the user once that a model's agent runs tools of its own,
// whose work never reaches diffs or checkpoints, only when its model entry
// says so. Both ways a model gets published must carry it, or the warning is
// silently never given.
func TestPublishedModelsCarryRunsOwnTools(t *testing.T) {
	info := provider.ProviderInfo{Name: "p", RunsOwnTools: true, ModelContextWindows: map[string]int{"m": 1000}}
	listed := publishedModels(info, []provider.ModelInfo{{ID: "m"}}, core.GlobalSettings{})
	fallback := modelContextFallbacks(info, core.GlobalSettings{})
	for name, models := range map[string][]ModelWithContext{"listed": listed, "fallback": fallback} {
		if len(models) != 1 || !models[0].RunsOwnTools {
			t.Errorf("%s models %+v, want RunsOwnTools", name, models)
		}
	}
}
