//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"testing"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
)

// policyRegistry is a registry lookup over a fixed table, so the policy is
// judged without registering anything process-wide.
func policyRegistry(infos ...provider.ProviderInfo) providerInfoLookup {
	byName := map[string]provider.ProviderInfo{}
	for _, info := range infos {
		byName[info.Name] = info
	}
	return func(name string) (provider.ProviderInfo, bool) {
		info, ok := byName[name]
		return info, ok
	}
}

// TestModelPolicyCheapModelOrder pins cheapModelFor's resolution order, each
// rung against the one below it, from a fixed snapshot: the order is the whole
// of the policy, and a rung moving silently changes which account a micro-task
// bills.
func TestModelPolicyCheapModelOrder(t *testing.T) {
	infoOf := policyRegistry(
		provider.ProviderInfo{Name: "tiered", CheapModel: "mini"},
		provider.ProviderInfo{Name: "plain"},
		provider.ProviderInfo{Name: "other", CheapModel: "small"},
		provider.ProviderInfo{Name: "local", FreeToRun: true},
	)
	providers := []ProviderStatus{
		{Name: "tiered", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "mini-20250101", ThinkingLevels: []string{"low", "high"}},
			{ID: "big"},
		}},
		{Name: "plain", Available: true, ModelsWithContext: []ModelWithContext{{ID: "p1"}}},
		{Name: "other", Available: true, ModelsWithContext: []ModelWithContext{{ID: "small", Hidden: true}}},
		{Name: "local", Available: true, ModelsWithContext: []ModelWithContext{{ID: "llama"}}},
		{Name: "gone", Available: false, ModelsWithContext: []ModelWithContext{{ID: "g"}}},
	}
	pin := func(p, m string) core.CheapModelSetting {
		return core.CheapModelSetting{ModelRef: core.ModelRef{Provider: p, Model: m}}
	}
	defaultAt := func(p string) func() core.ModelRef {
		return func() core.ModelRef { return core.ModelRef{Provider: p, Model: "d"} }
	}
	noDefault := func() core.ModelRef { return core.ModelRef{} }

	cases := []struct {
		name    string
		stored  core.CheapModelSetting
		primary core.ModelRef
		def     func() core.ModelRef
		want    core.ModelRef
		ok      bool
	}{
		{"off outranks a valid pin", core.CheapModelSetting{ModelRef: core.ModelRef{Provider: "plain", Model: "p1"}, Disabled: true},
			core.ModelRef{Provider: "tiered", Model: "big"}, noDefault, core.ModelRef{}, false},
		{"an available pin is used as-is", pin("plain", "p1"),
			core.ModelRef{Provider: "tiered", Model: "big"}, noDefault, core.ModelRef{Provider: "plain", Model: "p1"}, true},
		{"a pin on an unavailable provider falls through to the primary's tier", pin("gone", "g"),
			core.ModelRef{Provider: "tiered", Model: "big"}, noDefault, core.ModelRef{Provider: "tiered", Model: "mini-20250101", Thinking: "low"}, true},
		{"no primary resolves nothing", core.CheapModelSetting{}, core.ModelRef{}, defaultAt("tiered"), core.ModelRef{}, false},
		{"a tier is borrowed from the default's provider", core.CheapModelSetting{},
			core.ModelRef{Provider: "plain", Model: "p1"}, defaultAt("tiered"), core.ModelRef{Provider: "tiered", Model: "mini-20250101", Thinking: "low"}, true},
		{"a hidden tier is never borrowed", core.CheapModelSetting{},
			core.ModelRef{Provider: "plain", Model: "p1"}, defaultAt("other"), core.ModelRef{}, false},
		{"a free-to-run primary runs its own model without dials", core.CheapModelSetting{},
			core.ModelRef{Provider: "local", Model: "llama", Thinking: "high", ServiceTier: "priority"}, noDefault, core.ModelRef{Provider: "local", Model: "llama"}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := cheapModelFor(providers, infoOf, tc.stored, tc.primary, tc.def)
			if got != tc.want || ok != tc.ok {
				t.Fatalf("cheapModelFor = %+v, %v; want %+v, %v", got, ok, tc.want, tc.ok)
			}
		})
	}
}

// TestModelPolicyDecisionModel: a decision choice serves only from a provider
// that offers decisions and still lists the model visibly, matched to its dated
// id the way the cheap tier is.
func TestModelPolicyDecisionModel(t *testing.T) {
	infoOf := policyRegistry(
		provider.ProviderInfo{Name: "judge", Decisions: true},
		provider.ProviderInfo{Name: "chat"},
	)
	providers := []ProviderStatus{
		{Name: "judge", Available: true, ModelsWithContext: []ModelWithContext{{ID: "jev-1-2025"}, {ID: "jev-off", Hidden: true}}},
		{Name: "chat", Available: true, ModelsWithContext: []ModelWithContext{{ID: "m"}}},
	}
	if got, ok := decisionModelFor(providers, infoOf, core.ModelRef{Provider: "judge", Model: "jev-1"}); !ok || got.Model != "jev-1-2025" {
		t.Fatalf("decision choice = %+v, %v; want the dated jev-1-2025", got, ok)
	}
	if _, ok := decisionModelFor(providers, infoOf, core.ModelRef{Provider: "judge", Model: "jev-off"}); ok {
		t.Fatal("resolved a decision model the user hid")
	}
	if _, ok := decisionModelFor(providers, infoOf, core.ModelRef{Provider: "chat", Model: "m"}); ok {
		t.Fatal("resolved a provider that offers no decisions")
	}
}
