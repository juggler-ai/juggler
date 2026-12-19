//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package audit

import (
	"slices"
	"testing"

	"juggler/cmd/juggler/providers/builtin"
	"juggler/cmd/juggler/providers/gateways"
	"juggler/cmd/juggler/providers/provider"
)

// TestBuiltinStepDowns pins, for every built-in provider that sells a premium
// line, the model a conversation on that line steps down to when an agent asks
// for the standard tier the user has not set, read through the provider's own
// registered StepDowns. A provider losing its rule has no symptom: a
// conversation on Fable simply keeps delegating on Fable. Nothing else sees
// it, because TestTierHintsPickNewestCatalogued checks only the rules a
// provider has, and the server's policy tests build their own registry.
//
// The ids are given here rather than read from the catalogs, which
// TestTierHintsPickNewestCatalogued already holds to the vendors' lines; this
// checks the rule each provider registers, including Claude Code, whose
// aliases no catalog lists. A custom endpoint is not registered here (its type
// writes accounts.json), and takes the same AggregatorStepDowns as Copilot.
func TestBuiltinStepDowns(t *testing.T) {
	for _, p := range builtin.All {
		p.Register()
	}
	claude := []string{"claude-fable-5-2", "claude-opus-5", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"}
	gpt := []string{"gpt-6.2-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"}
	aggregated := []string{"anthropic/claude-fable-5.2", "anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "openai/gpt-6.2-astra", "openai/gpt-6.2-sol"}

	type stepDownCase struct {
		provider, caller string
		ids              []string
		want             string // "" — the caller keeps its own model
	}
	cases := []stepDownCase{
		{"anthropic", "claude-fable-5-2", claude, "claude-opus-5-5"},
		{"anthropic", "claude-opus-5", claude, ""},
		{"anthropic", "claude-sonnet-5-5", claude, ""},
		{"claudecode", "fable", []string{"opus", "sonnet", "haiku", "fable"}, "opus"},
		{"claudecode", "sonnet", []string{"opus", "sonnet", "haiku", "fable"}, ""},
		// A full id the user configured in place of an alias.
		{"claudecode", "claude-fable-5-2", []string{"opus", "sonnet", "haiku", "claude-fable-5-2"}, "opus"},
		{"openai", "gpt-6.2-astra", gpt, "gpt-6.2-sol"},
		{"openai", "gpt-6.1-sol", gpt, ""},
		{"openaicodex", "gpt-6-astra", gpt, "gpt-6.2-sol"},
	}
	// Straitly lists bare ids, spelling some versions dotted and some dashed.
	straitly := []string{"claude-fable-5.2", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol"}
	cases = append(cases,
		stepDownCase{"straitly", "claude-fable-5.2", straitly, "claude-opus-5-5"},
		stepDownCase{"straitly", "claude-sonnet-5-5", straitly, ""},
		stepDownCase{"straitly", "gpt-6.2-astra", straitly, "gpt-6.2-sol"},
		stepDownCase{"straitly", "gpt-6.1-sol", straitly, ""},
		stepDownCase{"requesty", "vertex/claude-fable-5.2", []string{"vertex/claude-fable-5.2", "vertex/claude-opus-5.5", "vertex/claude-sonnet-5.5"}, "vertex/claude-opus-5.5"},
	)
	aggregators := []string{"copilot", "openrouter", "opencodezen"}
	for _, g := range gateways.All() {
		aggregators = append(aggregators, g.Name)
	}
	for _, name := range aggregators {
		cases = append(cases,
			stepDownCase{name, "anthropic/claude-fable-5.2", aggregated, "anthropic/claude-opus-5.5"},
			stepDownCase{name, "anthropic/claude-sonnet-5.5", aggregated, ""},
			stepDownCase{name, "openai/gpt-6.2-astra", aggregated, "openai/gpt-6.2-sol"},
		)
	}

	for _, tc := range cases {
		info, ok := provider.GetProviderInfo(tc.provider)
		if !ok {
			t.Errorf("%s: not registered", tc.provider)
			continue
		}
		if got := stepDownPick(info, tc.caller, tc.ids); got != tc.want {
			t.Errorf("%s: a conversation on %s steps down to %q; want %q", tc.provider, tc.caller, got, tc.want)
		}
	}
}

// stepDownPick is what the standard tier steps model down to among ids on a
// provider described by info, by its StepDowns read as server.stepDownIn
// reads them, or "" when model is on no premium line.
func stepDownPick(info provider.ProviderInfo, model string, ids []string) string {
	for _, rule := range info.StepDowns {
		if slices.ContainsFunc(rule.Above, func(hint string) bool { return provider.MatchesModelHint(hint, model) }) {
			return provider.ResolveModelHints(rule.Standard, ids)
		}
	}
	return ""
}
