//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"strings"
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
		provider.ProviderInfo{Name: "tiered", CheapModels: []string{"mini"}},
		provider.ProviderInfo{Name: "plain"},
		provider.ProviderInfo{Name: "other", CheapModels: []string{"small"}},
		provider.ProviderInfo{Name: "local", FreeToRun: true},
		provider.ProviderInfo{Name: "family", CheapModels: []string{"lite-*"}},
		provider.ProviderInfo{Name: "partlive", CheapModels: []string{"luna-*"}},
	)
	providers := []ProviderStatus{
		{Name: "tiered", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "mini-20250101", ThinkingLevels: []string{"low", "high"}},
			{ID: "big"},
		}},
		{Name: "family", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "lite-2", ThinkingLevels: []string{"low", "high"}},
			{ID: "lite-2.5", ThinkingLevels: []string{"minimal", "low", "high"}},
			{ID: "lite-2.5-tts"},
			{ID: "big"},
		}},
		// A live list with a built-in stand-in row the account was not listed.
		{Name: "partlive", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "luna-6"},
			{ID: "luna-5", FromAPI: true},
			{ID: "sol-6", FromAPI: true},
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
		{"a family picks the newest of its line, at its lowest level", core.CheapModelSetting{},
			core.ModelRef{Provider: "family", Model: "big"}, noDefault, core.ModelRef{Provider: "family", Model: "lite-2.5", Thinking: "minimal"}, true},
		{"a built-in row a live list does not carry is never spent", core.CheapModelSetting{},
			core.ModelRef{Provider: "partlive", Model: "sol-6"}, noDefault, core.ModelRef{Provider: "partlive", Model: "luna-5"}, true},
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

// TestModelPolicyTierModelOrder pins tierModelFor's resolution order, each rung
// against the one below it. Standard: the user's pin, then the caller's own
// provider's hint, then the default model's provider's hint, then the default,
// saying so. Following the caller's provider is the point of the second rung —
// delegated work stays on the account its parent runs on. Advanced is never
// derived: the user's pin, and otherwise the default model they chose, saying
// so, so an agent never spends more than the user picked without their say.
func TestModelPolicyTierModelOrder(t *testing.T) {
	infoOf := policyRegistry(
		provider.ProviderInfo{Name: "alpha", StandardModels: []string{"a-mid"}},
		provider.ProviderInfo{Name: "beta", DefaultModels: []string{"b-mid"}},
		provider.ProviderInfo{Name: "plain"},
		provider.ProviderInfo{Name: "agg", StandardModels: provider.AggregatorStandardModels},
	)
	providers := []ProviderStatus{
		{Name: "alpha", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "a-top-2026"}, {ID: "a-mid"}, {ID: "a-small"},
		}},
		{Name: "beta", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "b-top", Hidden: true}, {ID: "b-mid"},
		}},
		{Name: "plain", Available: true, ModelsWithContext: []ModelWithContext{{ID: "p1"}, {ID: "p-big"}}},
		{Name: "agg", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "claude-sonnet-4.6"}, {ID: "claude-opus-4.8"},
			{ID: "gpt-6.1-sol", ThinkingLevels: []string{"low", "medium", "high"}},
			{ID: "gpt-6.2-astra", ThinkingLevels: []string{"low", "medium", "high", "xhigh", "max"}},
		}},
		{Name: "gone", Available: false, ModelsWithContext: []ModelWithContext{{ID: "g"}}},
	}
	ref := func(p, m string) core.ModelRef { return core.ModelRef{Provider: p, Model: m} }
	got := func(r core.ModelRef) core.ResolvedModel { return core.ResolvedModel{ModelRef: r} }
	fellBack := func(r core.ModelRef, why string) core.ResolvedModel {
		return core.ResolvedModel{ModelRef: r, Fallback: why}
	}
	defaultAt := func(r core.ModelRef) func() core.ModelRef { return func() core.ModelRef { return r } }

	cases := []struct {
		name   string
		tier   core.ModelTier
		stored core.ModelRef
		caller core.ModelRef
		def    core.ModelRef
		want   core.ResolvedModel
		ok     bool
	}{
		{"an available pin is used as-is, dials included", core.ModelTierAdvanced,
			core.ModelRef{Provider: "plain", Model: "p1", Thinking: "high"}, ref("alpha", "a-small"), ref("beta", "b-mid"),
			got(core.ModelRef{Provider: "plain", Model: "p1", Thinking: "high"}), true},
		{"a standard pin is used as-is", core.ModelTierStandard,
			ref("plain", "p1"), ref("alpha", "a-small"), ref("beta", "b-mid"), got(ref("plain", "p1")), true},
		{"the caller's provider beats the default's", core.ModelTierStandard,
			core.ModelRef{}, ref("alpha", "a-small"), ref("beta", "b-mid"), got(ref("alpha", "a-mid")), true},
		{"standard falls back to the provider's DefaultModels", core.ModelTierStandard,
			core.ModelRef{}, ref("beta", "b-top"), ref("alpha", "a-mid"), got(ref("beta", "b-mid")), true},
		{"a caller without a standard tier borrows the default's provider's", core.ModelTierStandard,
			core.ModelRef{}, ref("plain", "p1"), ref("alpha", "a-top-2026"), got(ref("alpha", "a-mid")), true},
		{"an aggregator follows the caller's vendor", core.ModelTierStandard,
			core.ModelRef{}, ref("agg", "gpt-6.2-astra"), ref("agg", "claude-sonnet-4.6"), got(ref("agg", "gpt-6.1-sol")), true},
		{"advanced is the default model the user chose, dials included, and says so", core.ModelTierAdvanced,
			core.ModelRef{}, ref("alpha", "a-small"), core.ModelRef{Provider: "agg", Model: "claude-opus-4.8", Thinking: "max"},
			fellBack(core.ModelRef{Provider: "agg", Model: "claude-opus-4.8", Thinking: "max"},
				"no advanced model is set, using the default agg/claude-opus-4.8"), true},
		{"advanced is never derived from the caller's provider", core.ModelTierAdvanced,
			core.ModelRef{}, ref("agg", "gpt-6.1-sol"), ref("plain", "p1"),
			fellBack(ref("plain", "p1"), "no advanced model is set, using the default plain/p1"), true},
		{"a pin on an unavailable provider falls to the default, naming the pin", core.ModelTierAdvanced,
			ref("gone", "g"), ref("alpha", "a-small"), ref("beta", "b-mid"),
			fellBack(ref("beta", "b-mid"), "the advanced model gone/g is not available, using the default beta/b-mid"), true},
		{"a pin on an unavailable provider with no default stays on the caller, naming the pin", core.ModelTierAdvanced,
			ref("gone", "g"), ref("plain", "p1"), core.ModelRef{},
			fellBack(ref("plain", "p1"), "the advanced model gone/g is not available, staying on plain/p1"), true},
		{"advanced with no default stays on the caller", core.ModelTierAdvanced,
			core.ModelRef{}, core.ModelRef{Provider: "plain", Model: "p-big", Thinking: "max"}, core.ModelRef{},
			fellBack(core.ModelRef{Provider: "plain", Model: "p-big", Thinking: "max"}, "no advanced model is set, staying on plain/p-big"), true},
		{"advanced with its default unavailable stays on the caller", core.ModelTierAdvanced,
			core.ModelRef{}, ref("plain", "p1"), ref("gone", "g"),
			fellBack(ref("plain", "p1"), "no advanced model is set, staying on plain/p1"), true},
		{"standard with nothing to resolve takes the default, and says so", core.ModelTierStandard,
			core.ModelRef{}, ref("plain", "p-big"), ref("plain", "p1"),
			fellBack(ref("plain", "p1"), "no standard model available, using the default plain/p1"), true},
		{"standard with no default resolves nothing", core.ModelTierStandard,
			core.ModelRef{}, ref("plain", "p1"), core.ModelRef{}, core.ResolvedModel{}, false},
		{"a default on an unavailable provider is not used", core.ModelTierStandard,
			core.ModelRef{}, ref("plain", "p1"), ref("gone", "g"), core.ResolvedModel{}, false},
		{"a caller on an unavailable provider is not stayed on", core.ModelTierAdvanced,
			core.ModelRef{}, ref("gone", "g"), core.ModelRef{}, core.ResolvedModel{}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := tierModelFor(tc.tier, providers, infoOf, tc.stored, tc.caller, defaultAt(tc.def))
			if got != tc.want || ok != tc.ok {
				t.Fatalf("tierModelFor = %+v, %v; want %+v, %v", got, ok, tc.want, tc.ok)
			}
		})
	}
}

// TestModelPolicyNamedModel: a model an agent names is matched only among the
// models the user could pick themselves, the caller's provider settles a tie,
// and anything still ambiguous comes back as candidates rather than a guess.
func TestModelPolicyNamedModel(t *testing.T) {
	providers := []ProviderStatus{
		{Name: "alpha", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "shared"}, {ID: "opus-5-5", DisplayName: "Opus 5.5"}, {ID: "opus-5"}, {ID: "secret", Hidden: true},
		}},
		{Name: "beta", Available: true, ModelsWithContext: []ModelWithContext{{ID: "shared"}, {ID: "sonnet-5"}}},
		{Name: "judge", Available: true, DecisionOnly: true, ModelsWithContext: []ModelWithContext{{ID: "verdict"}}},
		{Name: "gone", Available: false, ModelsWithContext: []ModelWithContext{{ID: "ghost"}}},
	}
	ref := func(p, m string) core.ModelRef { return core.ModelRef{Provider: p, Model: m} }
	cases := []struct {
		name       string
		want       string
		caller     core.ModelRef
		got        core.ModelRef
		candidates []string
	}{
		{"an exact id on one provider", "sonnet-5", ref("alpha", "opus-5"), ref("beta", "sonnet-5"), nil},
		{"an exact id is matched without regard to case", "Sonnet-5", ref("alpha", "opus-5"), ref("beta", "sonnet-5"), nil},
		{"the caller's provider settles an id two providers list", "shared", ref("beta", "sonnet-5"), ref("beta", "shared"), nil},
		{"an id two other providers list is ambiguous", "shared", core.ModelRef{}, core.ModelRef{}, []string{"alpha/shared", "beta/shared"}},
		{"provider/id names the provider", "alpha/shared", ref("beta", "sonnet-5"), ref("alpha", "shared"), nil},
		{"an exact id beats a longer one it prefixes", "opus-5", ref("beta", "sonnet-5"), ref("alpha", "opus-5"), nil},
		{"a prefix one model has picks it", "sonn", ref("alpha", "opus-5"), ref("beta", "sonnet-5"), nil},
		{"a prefix two models of one provider share is ambiguous", "opus", ref("beta", "sonnet-5"), core.ModelRef{}, []string{"alpha/opus-5-5", "alpha/opus-5"}},
		{"a display name matches", "opus 5.5", core.ModelRef{}, ref("alpha", "opus-5-5"), nil},
		{"a hidden model is never matched", "secret", core.ModelRef{}, core.ModelRef{}, nil},
		{"an unavailable provider is never matched", "ghost", core.ModelRef{}, core.ModelRef{}, nil},
		{"a decision-only provider is never matched", "verdict", core.ModelRef{}, core.ModelRef{}, nil},
		{"an unknown name offers what contains it", "5-5", core.ModelRef{}, core.ModelRef{}, []string{"alpha/opus-5-5"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, candidates := namedModelFor(providers, tc.want, tc.caller)
			if got != tc.got || strings.Join(candidates, ",") != strings.Join(tc.candidates, ",") {
				t.Fatalf("namedModelFor(%q) = %+v, %v; want %+v, %v", tc.want, got, candidates, tc.got, tc.candidates)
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
