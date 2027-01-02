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
// against the one below it: the user's pin, then the model the asking
// conversation is on, then the default model. For the standard tier, a model
// on one of its vendor's premium lines (provider.StepDown) steps down to the
// vendor's everyday line on the same provider, and no other model moves, so
// an unset tier never costs more than a model the user chose. Only a pin that
// cannot run makes the answer a fallback the agent is told about.
func TestModelPolicyTierModelOrder(t *testing.T) {
	infoOf := policyRegistry(
		provider.ProviderInfo{Name: "alpha"},
		provider.ProviderInfo{Name: "plain"},
		provider.ProviderInfo{Name: "claude", StepDowns: provider.VendorStepDowns("claude")},
		provider.ProviderInfo{Name: "veiled", StepDowns: provider.VendorStepDowns("claude")},
		provider.ProviderInfo{Name: "agg", StepDowns: provider.AggregatorStepDowns},
	)
	providers := []ProviderStatus{
		{Name: "alpha", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "a-top"}, {ID: "a-mid"}, {ID: "a-small"},
		}},
		{Name: "plain", Available: true, ModelsWithContext: []ModelWithContext{{ID: "p1"}, {ID: "p-big"}}},
		{Name: "claude", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "claude-fable-5-2"}, {ID: "claude-opus-5"}, {ID: "claude-opus-5-5"}, {ID: "claude-sonnet-5-5"}, {ID: "claude-haiku-5-5"},
		}},
		{Name: "veiled", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "claude-fable-5-2"}, {ID: "claude-opus-5-5", Hidden: true},
		}},
		{Name: "agg", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "anthropic/claude-fable-5.2"}, {ID: "anthropic/claude-opus-5.5"},
			{ID: "openai/gpt-6.2-astra"}, {ID: "openai/gpt-6.2-sol"},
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
			core.ModelRef{Provider: "plain", Model: "p1", Thinking: "high"}, ref("alpha", "a-small"), ref("alpha", "a-mid"),
			got(core.ModelRef{Provider: "plain", Model: "p1", Thinking: "high"}), true},
		{"a standard pin is used as-is, even on a premium line", core.ModelTierStandard,
			ref("plain", "p1"), ref("claude", "claude-fable-5-2"), ref("alpha", "a-mid"), got(ref("plain", "p1")), true},
		{"standard is the conversation's own model, dials included, over the default", core.ModelTierStandard,
			core.ModelRef{}, core.ModelRef{Provider: "alpha", Model: "a-top", Thinking: "max"}, ref("plain", "p1"),
			got(core.ModelRef{Provider: "alpha", Model: "a-top", Thinking: "max"}), true},
		{"standard on a premium line steps down to the newest everyday model, without the caller's dials", core.ModelTierStandard,
			core.ModelRef{}, core.ModelRef{Provider: "claude", Model: "claude-fable-5-2", Thinking: "max", ServiceTier: "priority"}, ref("plain", "p1"),
			got(ref("claude", "claude-opus-5-5")), true},
		{"standard on the everyday line stays on it", core.ModelTierStandard,
			core.ModelRef{}, core.ModelRef{Provider: "claude", Model: "claude-opus-5", Thinking: "high"}, ref("plain", "p1"),
			got(core.ModelRef{Provider: "claude", Model: "claude-opus-5", Thinking: "high"}), true},
		{"standard on a line below the everyday one never steps up", core.ModelTierStandard,
			core.ModelRef{}, ref("claude", "claude-sonnet-5-5"), ref("claude", "claude-fable-5-2"), got(ref("claude", "claude-sonnet-5-5")), true},
		{"a premium caller whose everyday line is hidden keeps its own model", core.ModelTierStandard,
			core.ModelRef{}, ref("veiled", "claude-fable-5-2"), ref("plain", "p1"), got(ref("veiled", "claude-fable-5-2")), true},
		{"an aggregator steps down within the caller's own vendor", core.ModelTierStandard,
			core.ModelRef{}, ref("agg", "anthropic/claude-fable-5.2"), ref("plain", "p1"), got(ref("agg", "anthropic/claude-opus-5.5")), true},
		{"an aggregator steps another vendor's premium line down to that vendor's", core.ModelTierStandard,
			core.ModelRef{}, ref("agg", "openai/gpt-6.2-astra"), ref("plain", "p1"), got(ref("agg", "openai/gpt-6.2-sol")), true},
		{"advanced never steps down", core.ModelTierAdvanced,
			core.ModelRef{}, ref("claude", "claude-fable-5-2"), ref("plain", "p1"), got(ref("claude", "claude-fable-5-2")), true},
		{"advanced is the conversation's own model, over the default", core.ModelTierAdvanced,
			core.ModelRef{}, ref("alpha", "a-small"), ref("plain", "p-big"), got(ref("alpha", "a-small")), true},
		{"with no conversation model, a tier is the default model", core.ModelTierAdvanced,
			core.ModelRef{}, core.ModelRef{}, core.ModelRef{Provider: "plain", Model: "p-big", Thinking: "high"},
			got(core.ModelRef{Provider: "plain", Model: "p-big", Thinking: "high"}), true},
		{"with no conversation model, standard steps a premium default down", core.ModelTierStandard,
			core.ModelRef{}, core.ModelRef{}, ref("claude", "claude-fable-5-2"), got(ref("claude", "claude-opus-5-5")), true},
		{"a conversation model on an unavailable provider gives way to the default", core.ModelTierAdvanced,
			core.ModelRef{}, ref("gone", "g"), ref("plain", "p1"), got(ref("plain", "p1")), true},
		{"a pin on an unavailable provider stays on the conversation's model, naming the pin", core.ModelTierStandard,
			ref("gone", "g"), ref("alpha", "a-mid"), ref("plain", "p1"),
			fellBack(ref("alpha", "a-mid"), "the standard model gone/g is not available, staying on alpha/a-mid"), true},
		{"a pin on an unavailable provider steps a premium caller down, naming the pin", core.ModelTierStandard,
			ref("gone", "g"), ref("claude", "claude-fable-5-2"), ref("plain", "p1"),
			fellBack(ref("claude", "claude-opus-5-5"), "the standard model gone/g is not available, stepping down to claude/claude-opus-5-5"), true},
		{"a pin on an unavailable provider with no conversation model uses the default, naming the pin", core.ModelTierAdvanced,
			ref("gone", "g"), core.ModelRef{}, ref("plain", "p1"),
			fellBack(ref("plain", "p1"), "the advanced model gone/g is not available, using the default plain/p1"), true},
		{"nothing available resolves nothing", core.ModelTierStandard,
			core.ModelRef{}, ref("gone", "g"), ref("gone", "g"), core.ResolvedModel{}, false},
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

// TestModelPolicyAgentChoice pins which specs each level of the agent-choice
// setting lets an agent ask for. The default level must accept "standard":
// it is what lets a conversation on a premium model hand delegated work to the
// vendor's everyday one with nothing set up, and an unset standard tier never
// costs more than the asking conversation's model.
func TestModelPolicyAgentChoice(t *testing.T) {
	cases := []struct {
		choice, spec string
		allowed      bool
	}{
		{core.AgentModelChoiceCheapStandard, "cheap", true},
		{core.AgentModelChoiceCheapStandard, "standard", true},
		{core.AgentModelChoiceCheapStandard, "advanced", false},
		{core.AgentModelChoiceCheapStandard, "default", false},
		{core.AgentModelChoiceCheapStandard, "claude-opus-5-5", false},
		{core.AgentModelChoiceOff, "cheap", false},
		{core.AgentModelChoiceOff, "standard", false},
		{core.AgentModelChoiceAny, "advanced", true},
		{core.AgentModelChoiceAny, "claude-opus-5-5", true},
	}
	for _, tc := range cases {
		err := agentChoiceRefusal(tc.choice, tc.spec)
		if (err == nil) != tc.allowed {
			t.Errorf("agentChoiceRefusal(%q, %q) = %v; want allowed=%v", tc.choice, tc.spec, err, tc.allowed)
		}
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

// TestModelPolicyEnrichModel pins enrichModelFor: an explicit choice that can
// serve wins as chosen, anything else lands on the default model at its lowest
// reasoning level, and the cheap tier is never reached for.
func TestModelPolicyEnrichModel(t *testing.T) {
	providers := []ProviderStatus{
		{Name: "main", Available: true, ModelsWithContext: []ModelWithContext{
			{ID: "big", ThinkingLevels: []string{"low", "medium", "high"}},
			{ID: "pick-2025"},
			{ID: "off", Hidden: true},
		}},
		{Name: "gone", Available: false, ModelsWithContext: []ModelWithContext{{ID: "g"}}},
	}
	defaultBig := func() core.ModelRef { return core.ModelRef{Provider: "main", Model: "big", Thinking: "high"} }
	auto := core.ModelRef{Provider: "main", Model: "big", Thinking: "low"}

	cases := []struct {
		name   string
		stored core.ModelRef
		def    func() core.ModelRef
		want   core.ModelRef
		ok     bool
	}{
		{"unset is the default model at its lowest level", core.ModelRef{}, defaultBig, auto, true},
		{"an explicit choice is used as chosen, matched to its dated id",
			core.ModelRef{Provider: "main", Model: "pick", Thinking: "high"}, defaultBig,
			core.ModelRef{Provider: "main", Model: "pick-2025", Thinking: "high"}, true},
		{"a choice of an unavailable provider falls back", core.ModelRef{Provider: "gone", Model: "g"}, defaultBig, auto, true},
		{"a hidden choice falls back", core.ModelRef{Provider: "main", Model: "off"}, defaultBig, auto, true},
		{"no default and nothing chosen is none", core.ModelRef{}, func() core.ModelRef { return core.ModelRef{} }, core.ModelRef{}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := enrichModelFor(providers, tc.stored, tc.def)
			if got != tc.want || ok != tc.ok {
				t.Fatalf("enrichModelFor = %+v, %v; want %+v, %v", got, ok, tc.want, tc.ok)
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
