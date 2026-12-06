//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package provider

import "testing"

// TestResolveModelHints pins how a tier hint reads the id spellings providers
// actually publish. Each case is a list shape seen in the wild; a wrong pick is
// silent in use (the tier just runs on another model), so the shapes are the
// whole of the specification.
func TestResolveModelHints(t *testing.T) {
	cases := []struct {
		name   string
		hints  []string
		ids    []string
		prefer string
		want   string
	}{
		{"the highest version wins, whatever the list order", []string{"gpt-*-sol"},
			[]string{"gpt-6.1-sol", "gpt-6.2-sol", "gpt-5.6-sol", "gpt-6-sol"}, "", "gpt-6.2-sol"},
		{"a variant of a newer version is a different model", []string{"gpt-*-sol"},
			[]string{"gpt-6.2-sol-healthcare", "gpt-6.1-sol"}, "", "gpt-6.1-sol"},
		{"a -pro suffix is a different model", []string{"gpt-*-astra"},
			[]string{"openai/gpt-6.2-astra-pro", "openai/gpt-6-astra"}, "", "openai/gpt-6-astra"},
		{"dashed and dotted versions are the same versions", []string{"claude-opus-*"},
			[]string{"claude-opus-4.8", "claude-opus-5-5", "claude-opus-5"}, "", "claude-opus-5-5"},
		{"a routing prefix is ignored", []string{"claude-opus-*"},
			[]string{"anthropic/claude-opus-4.5", "anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5"}, "", "anthropic/claude-opus-5.5"},
		{"a dated id stands for its version", []string{"claude-opus-*"},
			[]string{"claude-opus-4-1-20250805", "claude-opus-4-5-20251101"}, "", "claude-opus-4-5-20251101"},
		{"the undated id beats its dated duplicate", []string{"deepseek-v*-pro"},
			[]string{"deepseek/deepseek-v4-pro-0813", "deepseek/deepseek-v4-pro"}, "", "deepseek/deepseek-v4-pro"},
		{"a one-digit major does not swallow a date", []string{"claude-opus-*"},
			[]string{"claude-opus-4-20250514", "claude-opus-4-1"}, "", "claude-opus-4-1"},
		{"a release beats a preview of the same version", []string{"gemini-*-pro"},
			[]string{"gemini-3.1-pro-preview", "gemini-3.1-pro"}, "", "gemini-3.1-pro"},
		{"a preview of a newer version beats an older release", []string{"gemini-*-pro"},
			[]string{"gemini-2.5-pro", "gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools"}, "", "gemini-3.1-pro-preview"},
		{"a lighter model of the line is not the line", []string{"gemini-*-flash"},
			[]string{"gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.8-flash-image"}, "", "gemini-3.8-flash"},
		{"a three-part dashed version", []string{"mistral-large-*"},
			[]string{"mistral-large-latest", "mistral-large-2512", "mistral-large-4", "mistral-large-4-0-8"}, "", "mistral-large-4-0-8"},
		{"-latest beats ids carrying only a date", []string{"mistral-medium-*"},
			[]string{"mistral-medium-2604", "mistral-medium-latest", "mistral-medium-2505"}, "", "mistral-medium-latest"},
		{"a versioned id beats -latest", []string{"gemini-*-pro"},
			[]string{"gemini-pro-latest", "gemini-3.1-pro-preview"}, "", "gemini-3.1-pro-preview"},
		{"the newest date when nothing else is listed", []string{"mistral-medium-*"},
			[]string{"mistral-medium-2505", "mistral-medium-2604"}, "", "mistral-medium-2604"},
		{"OpenRouter's alias", []string{"claude-opus-*"},
			[]string{"~anthropic/claude-opus-latest"}, "", "~anthropic/claude-opus-latest"},
		{"a lettered version", []string{"kimi-k*"},
			[]string{"kimi-k2.6", "kimi-k3", "kimi-k2.7-code", "kimi-k3.1-pro"}, "", "kimi-k3"},
		{"a nameless line skips its named models", []string{"glm-*"},
			[]string{"glm-5.3-flash", "glm-5.4", "glm-4.6v", "glm-4-32b-0414-128k", "glm-5.2"}, "", "glm-5.4"},
		{"a tagged id is a different model", []string{"glm-*"},
			[]string{"z-ai/glm-5.4:free", "z-ai/glm-5.3"}, "", "z-ai/glm-5.3"},
		{"an exact hint still matches exactly before by prefix", []string{"opus"},
			[]string{"opus-plan", "opus"}, "", "opus"},
		{"an exact hint matches across spellings", []string{"gemini-4-carbon"},
			[]string{"google/gemini-4-carbon", "google/gemini-4-neon"}, "", "google/gemini-4-carbon"},
		{"hints are tried in order", []string{"gemini-4-carbon", "gemini-*-pro"},
			[]string{"gemini-3.1-pro-preview", "gemini-4-carbon"}, "", "gemini-4-carbon"},
		{"a later hint stands in for one that resolves nothing", []string{"gemini-4-carbon", "gemini-*-pro"},
			[]string{"gemini-3.1-pro-preview"}, "", "gemini-3.1-pro-preview"},
		{"the caller's vendor outranks the order", AggregatorStandardModels,
			[]string{"claude-sonnet-5.5", "gpt-6.2-astra", "gpt-6.2-sol"}, "gpt", "gpt-6.2-sol"},
		{"without a matching vendor, the order decides", AggregatorStandardModels,
			[]string{"gpt-6.2-sol", "claude-sonnet-5.5"}, "qwen3", "claude-sonnet-5.5"},
		{"nothing matching resolves nothing", []string{"claude-opus-*"},
			[]string{"claude-sonnet-5", "claude-opusx-5"}, "", ""},
		{"an empty hint names nothing, not everything", []string{""},
			[]string{"claude-sonnet-5"}, "", ""},
		{"a family over a date reads -latest first", []string{"ministral-8b-*"},
			[]string{"ministral-3b-2512", "ministral-8b-2512", "ministral-8b-latest", "ministral-14b-latest"}, "", "ministral-8b-latest"},
		{"a cheap line is not its sibling or its variants", []string{"gemini-*-flash-lite"},
			[]string{"gemini-3.8-flash", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.8-flash-lite-tts"}, "", "gemini-3.5-flash-lite"},
		{"a dearer flash variant is a different model", []string{"glm-*-flash"},
			[]string{"glm-4.7-flash", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.4"}, "", "glm-5.3-flash"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ResolveModelHints(tc.hints, tc.ids, tc.prefer); got != tc.want {
				t.Fatalf("ResolveModelHints(%v, %v, %q) = %q; want %q", tc.hints, tc.ids, tc.prefer, got, tc.want)
			}
		})
	}
}

// TestModelStem: the vendor stem a caller's model is preferred by is read
// through the same normalisation as the ids.
func TestModelStem(t *testing.T) {
	for id, want := range map[string]string{
		"anthropic/claude-sonnet-4.5": "claude",
		"~openai/gpt-astra-latest":    "gpt",
		"models/gemini-3.8-flash":     "gemini",
		"GPT-6.2-Sol":                 "gpt",
		"":                            "",
	} {
		if got := ModelStem(id); got != want {
			t.Errorf("ModelStem(%q) = %q; want %q", id, got, want)
		}
	}
}
