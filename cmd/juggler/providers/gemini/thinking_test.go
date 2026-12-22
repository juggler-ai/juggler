//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gemini

import (
	"slices"
	"testing"

	"google.golang.org/genai"
)

func TestGeminiThinkingSpec(t *testing.T) {
	// 2.5 Pro: no "off", max 32768.
	pro := geminiThinkingSpecFor("models/gemini-2.5-pro")
	if _, ok := pro.budgetFor("off"); ok {
		t.Error("2.5 pro must not support off")
	}
	if b, ok := pro.budgetFor("max"); !ok || b != 32768 {
		t.Errorf("2.5 pro max = (%d,%v), want (32768,true)", b, ok)
	}

	// 2.5 Flash: off → budget 0.
	flash := geminiThinkingSpecFor("models/gemini-2.5-flash")
	if b, ok := flash.budgetFor("off"); !ok || b != 0 {
		t.Errorf("2.5 flash off = (%d,%v), want (0,true)", b, ok)
	}
	if b, ok := flash.budgetFor("medium"); !ok || b != 8192 {
		t.Errorf("2.5 flash medium = (%d,%v), want (8192,true)", b, ok)
	}

	// 2.5 Flash-Lite still takes a budget on generateContent, and does not
	// think unless asked.
	lite := geminiThinkingSpecFor("gemini-2.5-flash-lite")
	if b, ok := lite.budgetFor("off"); !ok || b != 0 || lite.def != "off" {
		t.Errorf("2.5 flash-lite off = (%d,%v), default %q; want (0,true), default off", b, ok, lite.def)
	}

	// Non-2.5: no control.
	for _, m := range []string{"models/gemini-2.0-flash", "models/gemini-1.5-pro"} {
		spec := geminiThinkingSpecFor(m)
		if spec.budgets != nil || len(spec.levels) != 0 {
			t.Errorf("%s: expected no thinking control", m)
		}
		if _, ok := spec.budgetFor("high"); ok {
			t.Errorf("%s: budgetFor must be false", m)
		}
	}

	// Absent / unknown level omits.
	if _, ok := flash.budgetFor(""); ok {
		t.Error("absent level must omit")
	}
	if _, ok := flash.budgetFor("garbage"); ok {
		t.Error("unknown level must omit")
	}
}

// TestGeminiThinkingLevels pins the Gemini 3.x and 4 level sets, which Google
// documents per model and which reach the wire as thinkingLevel, never as a
// budget. A level a model does not take is an error from the API, so each set
// is exactly the documented one and an unknown model gets no control at all.
func TestGeminiThinkingLevels(t *testing.T) {
	minimalToHigh := []string{"minimal", "low", "medium", "high"}
	lowToHigh := []string{"low", "medium", "high"}
	lowToXhigh := []string{"low", "medium", "high", "xhigh"}
	minimalToXhigh := []string{"minimal", "low", "medium", "high", "xhigh"}
	cases := map[string][]string{
		"gemini-helium":                      minimalToXhigh,
		"models/gemini-helium":               minimalToXhigh,
		"models/gemini-3.1-pro-preview":      lowToHigh,
		"gemini-3.1-pro-preview-customtools": lowToHigh,
		"gemini-3-flash-preview":             minimalToHigh,
		"gemini-3.5-flash":                   minimalToHigh,
		"gemini-3.6-flash":                   minimalToHigh,
		"gemini-3.7-flash":                   lowToHigh,
		"models/gemini-3.8-flash":            lowToHigh,
		"gemini-3.1-flash-lite":              minimalToHigh,
		"gemini-3.5-flash-lite":              minimalToHigh,
		"gemini-4-carbon":                    lowToHigh,
		"gemini-4-argon":                     lowToHigh,
		"gemini-4-neon":                      lowToXhigh,
		"models/gemini-4-hydrogen":           lowToXhigh,
		"gemini-pro-latest":                  nil,
		"gemini-3.9-flash":                   nil,
		"gemini-4-krypton":                   nil,
		"gemini-3.5-flash-preview-tts":       nil,
	}
	for model, want := range cases {
		spec := geminiThinkingSpecFor(model)
		if !slices.Equal(spec.levels, want) {
			t.Errorf("%s: levels = %v, want %v", model, spec.levels, want)
		}
	}

	config, ok := geminiThinkingSpecFor("models/gemini-3.8-flash").configFor("high")
	if !ok || config.ThinkingBudget != nil || config.ThinkingLevel != genai.ThinkingLevelHigh || !config.IncludeThoughts {
		t.Errorf("3.8 Flash at high = %+v, %v; want thinkingLevel HIGH, no budget, thoughts included", config, ok)
	}
	if _, ok := geminiThinkingSpecFor("gemini-3.8-flash").configFor("minimal"); ok {
		t.Error("3.8 Flash rejects minimal; it must not be sent")
	}
	if config, ok := geminiThinkingSpecFor("gemini-helium").configFor("minimal"); !ok || config.ThinkingLevel != genai.ThinkingLevelMinimal || config.ThinkingBudget != nil {
		t.Errorf("Helium at minimal = %+v, %v; want thinkingLevel MINIMAL, no budget", config, ok)
	}
	if spec := geminiThinkingSpecFor("gemini-helium"); spec.def != "high" {
		t.Errorf("Helium default = %q, want the documented high", spec.def)
	}
	if config, ok := geminiThinkingSpecFor("gemini-4-neon").configFor("xhigh"); !ok || config.ThinkingLevel != genai.ThinkingLevelXhigh {
		t.Errorf("4 Neon at xhigh = %+v, %v; want thinkingLevel XHIGH", config, ok)
	}
	if config, ok := geminiThinkingSpecFor("gemini-2.5-flash").configFor("off"); !ok || config.ThinkingBudget == nil || *config.ThinkingBudget != 0 || config.ThinkingLevel != "" {
		t.Errorf("2.5 Flash off = %+v, %v; want budget 0 and no level", config, ok)
	}
}
