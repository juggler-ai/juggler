//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package moonshot

import (
	"slices"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// TestContextWindow pins the known windows and the unknown-model default: the
// 1M K3 series (1,048,576 — "All K3 series models support a 1,048,576-token
// context window", Kimi pricing docs), the 256K K2.x line, and a yet-unseen id
// falling back to the conservative default.
//
// The retired ids are here too, as defaults rather than entries. Moonshot
// switched the kimi-k2.5 and moonshot-v1 series off on 2026-08-31 and now 404s
// them, so a catalogued window for one of those would be a promise about a
// model that cannot be called at all.
func TestContextWindow(t *testing.T) {
	cases := []struct {
		model string
		want  int
	}{
		{"kimi-k3", 1048576},
		{"kimi-k3.1-pro", 1048576},
		{"kimi-k3.1-pro-highspeed", 1048576},
		{"kimi-k2.7-code", 256000},
		{"kimi-k2.7-code-highspeed", 256000},
		{"kimi-k2.6", 256000},
		{"kimi-k2.5", DefaultContextWindow},        // retired 2026-08-31
		{"moonshot-v1-128k", DefaultContextWindow}, // retired 2026-08-31
		{"kimi-latest", DefaultContextWindow},      // unlisted → default
		{"kimi-k4-future", DefaultContextWindow},
	}
	for _, tc := range cases {
		if got := contextWindowCaps.Lookup(tc.model); got != tc.want {
			t.Errorf("contextWindow(%q) = %d, want %d", tc.model, got, tc.want)
		}
	}
}

// TestOutputCapReasoningHeadroomAndFitsWindow guards two invariants: the
// reasoning flagship (kimi-k3) gets output budget well above 8192 for
// chain-of-thought, and no model's output cap exceeds its own context window
// (which would make max_tokens structurally impossible and 400 the request).
func TestOutputCapReasoningHeadroomAndFitsWindow(t *testing.T) {
	for _, model := range []string{"kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"} {
		if got := maxOutputCaps.Lookup(model); got < 65536 {
			t.Errorf("maxOutput(%q) = %d, want >= 65536 (reasoning needs headroom)", model, got)
		}
	}
	for _, model := range []string{
		"kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6", "kimi-latest",
	} {
		out := maxOutputCaps.Lookup(model)
		win := contextWindowCaps.Lookup(model)
		if out >= win {
			t.Errorf("maxOutput(%q) = %d must be < contextWindow %d (leave room for input)", model, out, win)
		}
	}
}

// TestInputModalities checks the vision line (K3, K2.6/2.7 + every -vision-
// variant) reports image input, while an unclassified id reports none.
func TestInputModalities(t *testing.T) {
	vision := []string{
		"kimi-k3", "kimi-k2.6", "kimi-k2.7-code", "kimi-k2.7-code-highspeed",
	}
	for _, m := range vision {
		got := inputModalities(m)
		if len(got) != 2 || got[0] != "text" || got[1] != "image" {
			t.Errorf("inputModalities(%q) = %v, want [text image]", m, got)
		}
	}
	textOnly := []string{"kimi-latest"}
	for _, m := range textOnly {
		if got := inputModalities(m); got != nil {
			t.Errorf("inputModalities(%q) = %v, want nil (text-only)", m, got)
		}
	}
}

// TestThinkingSpec verifies the K3 series exposes the reasoning_effort levels
// Kimi's parameter reference documents for it (low, high, max; default max),
// and that the K2.x thinking models and legacy moonshot-v1 models expose no
// selector — sending reasoning_effort to them would be rejected.
func TestThinkingSpec(t *testing.T) {
	for _, m := range []string{"kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"} {
		spec := thinkingSpec(m)
		if !slices.Equal(spec.Levels, []string{"low", "high", "max"}) || spec.Default != "max" {
			t.Errorf("thinkingSpec(%q) = %v default %q, want [low high max] default max", m, spec.Levels, spec.Default)
		}
	}
	for _, m := range []string{"kimi-k2.7-code", "kimi-k2.6", "kimi-latest"} {
		if spec := thinkingSpec(m); len(spec.Levels) != 0 {
			t.Errorf("thinkingSpec(%q).Levels = %v, want empty (no reasoning_effort control)", m, spec.Levels)
		}
	}
}

// TestCapabilitiesFailClosedOnUncataloguedModel pins the admission contract:
// catalogued ids resolve statically, live-listed-but-uncatalogued ids get
// their limits from the live list instead, and user-invented aliases fail
// closed rather than inheriting the provider defaults.
func TestCapabilitiesFailClosedOnUncataloguedModel(t *testing.T) {
	Register()
	info, found := provider.GetProviderInfo("moonshot")
	if !found || info.ResolveModelCapabilities == nil {
		t.Fatal("moonshot registration has no capability resolver")
	}
	got, found := info.ResolveModelCapabilities("kimi-k3")
	want := provider.ModelCapabilities{ContextWindowTokens: 1048576, MaxOutputTokens: 131072}
	if !found || got != want {
		t.Fatalf("kimi-k3 capabilities = (%+v, %v), want (%+v, true)", got, found, want)
	}
	if _, found := info.ResolveModelCapabilities("kimi-latest"); found {
		t.Fatal("kimi-latest resolved statically — uncatalogued ids must come from the live list")
	}
	if got, found := info.ResolveModelCapabilities("my-custom-kimi"); found || got != (provider.ModelCapabilities{}) {
		t.Fatalf("custom alias capabilities = (%+v, %v), want zero, false", got, found)
	}
}

// TestIsChatModel admits the kimi-* / moonshot-* chat lines and rejects
// embeddings and foreign ids.
func TestIsChatModel(t *testing.T) {
	cases := []struct {
		model string
		want  bool
	}{
		{"kimi-k3", true},
		{"kimi-k2.7-code", true},
		// The moonshot-v1 line is retired, but the filter stays permissive:
		// admitting an id the endpoint no longer lists costs nothing, and
		// refusing one it might list again would be a bug in waiting.
		{"moonshot-v1-128k", true},
		{"moonshot-v1-embedding", false},
		{"text-embedding-3-large", false},
		{"gpt-4", false},
		{"glm-4.6", false},
	}
	for _, tc := range cases {
		if got := isChatModel(tc.model); got != tc.want {
			t.Errorf("isChatModel(%q) = %v, want %v", tc.model, got, tc.want)
		}
	}
}
