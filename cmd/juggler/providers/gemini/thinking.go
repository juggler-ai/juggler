//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gemini

import (
	"slices"
	"strings"

	"google.golang.org/genai"
)

// thinkingSpec describes a Gemini model's thinking support in its own native
// level names, sent either as a token budget (2.5) or as a thinking level (3.x
// and 4). The zero value (no levels) ⇒ no thinking control.
type thinkingSpec struct {
	levels  []string         // native levels advertised, in display order
	def     string           // default level (presentation only)
	budgets map[string]int32 // 2.5: level name → thinkingBudget tokens
	// byLevel is true for a model controlled by thinkingLevel, whose levels
	// are the API's own names, sent as-is.
	byLevel bool
}

// thinkingLevels maps each level name a Gemini 3.x or 4 model may advertise to
// its wire value.
var thinkingLevels = map[string]genai.ThinkingLevel{
	"minimal": genai.ThinkingLevelMinimal,
	"low":     genai.ThinkingLevelLow,
	"medium":  genai.ThinkingLevelMedium,
	"high":    genai.ThinkingLevelHigh,
	"xhigh":   genai.ThinkingLevelXhigh,
}

// levelSpecs are the documented thinkingLevel sets of the Gemini 3.x and 4
// models, by the id prefix each answers for, most specific first, with the
// default Google states. Source: the Gemini API thinking guide's per-model
// table, each row confirmed by the model's own page or release guide.
// A level a model does not take is an error from the API (3.8 Flash and every
// Gemini 4 model but Helium reject "minimal"), so a set is never guessed: a
// model not listed here gets no control and runs at its own default.
//
// A retired id Google routes to a current model (models.go) keeps the set it
// was documented with, which in every case is its target's: Argon's is
// Carbon's, 3.7 Flash's is 3.8 Flash's, 3.5 Flash's is 3.6 Flash's.
var levelSpecs = []struct {
	prefix string
	levels []string
	def    string
}{
	{"gemini-3.1-pro", []string{"low", "medium", "high"}, "high"},
	{"gemini-3.1-flash-lite", []string{"minimal", "low", "medium", "high"}, "minimal"},
	{"gemini-3.5-flash-lite", []string{"minimal", "low", "medium", "high"}, "minimal"},
	{"gemini-3-flash", []string{"minimal", "low", "medium", "high"}, "high"},
	{"gemini-3.5-flash", []string{"minimal", "low", "medium", "high"}, "medium"},
	{"gemini-3.6-flash", []string{"minimal", "low", "medium", "high"}, "medium"},
	{"gemini-3.7-flash", []string{"low", "medium", "high"}, "medium"},
	{"gemini-3.8-flash", []string{"low", "medium", "high"}, "medium"},
	{"gemini-4-carbon", []string{"low", "medium", "high"}, "medium"},
	{"gemini-4-argon", []string{"low", "medium", "high"}, "medium"},
	{"gemini-4-neon", []string{"low", "medium", "high", "xhigh"}, "high"},
	{"gemini-helium", []string{"minimal", "low", "medium", "high", "xhigh"}, "high"},
	{"gemini-4-hydrogen", []string{"low", "medium", "high", "xhigh"}, "high"},
}

// geminiThinkingSpecFor classifies a Gemini model id into its thinking support.
// Gemini 3.x and 4 take a thinking level (levelSpecs). The 2.5 family reasons
// within a token budget instead — generateContent's thinking guide still
// documents thinkingBudget for 2.5 and says 2.5 does not take thinkingLevel —
// where Flash / Flash-Lite can disable it (budget 0 ⇒ "off") and Pro always
// thinks (no "off"). 2.5 Pro and 2.5 Flash are routed to 3.x models (models.go)
// and keep the budget control their id was documented with: the request shape
// every existing 2.5 caller sends. Older families (2.0, 1.5) expose no thinking
// control. Model ids arrive as "models/gemini-…"; both bare and prefixed ids
// work.
func geminiThinkingSpecFor(model string) thinkingSpec {
	m := baseModelID(model)
	for _, spec := range levelSpecs {
		// The prefix must end the id or be followed by a "-" suffix the model
		// shares its levels with (a preview, a dated id) — but not by another
		// model's word: 3.5-flash is not 3.5-flash-lite, and no audio or image
		// model takes a chat model's levels.
		rest, ok := strings.CutPrefix(m, spec.prefix)
		if !ok || (rest != "" && !strings.HasPrefix(rest, "-")) || strings.HasPrefix(rest, "-lite") ||
			strings.Contains(rest, "tts") || strings.Contains(rest, "image") || strings.Contains(rest, "live") {
			continue
		}
		return thinkingSpec{levels: spec.levels, def: spec.def, byLevel: true}
	}
	if !strings.Contains(m, "gemini-2.5") {
		return thinkingSpec{}
	}
	if strings.Contains(m, "pro") {
		// Pro cannot fully disable thinking; max budget 32768. The default budget
		// is dynamic (the model decides), not a fixed level, so def is left empty
		// ⇒ the UI shows a plain "Default".
		return thinkingSpec{
			levels: []string{"low", "medium", "high", "max"},
			def:    "",
			budgets: map[string]int32{
				"low":    2048,
				"medium": 8192,
				"high":   16384,
				"max":    32768,
			},
		}
	}
	// Flash / Flash-Lite: budget 0 disables (so "off" is a real, enforceable
	// choice); max budget 24576. Flash-Lite does not think unless asked, so
	// its default is "off". Flash's default was dynamic (the model decides),
	// and the 3.5 Flash-Lite that now serves its id picks its own level, so
	// def is left empty ⇒ the UI shows a plain "Default".
	def := ""
	if strings.Contains(m, "flash-lite") {
		def = "off"
	}
	return thinkingSpec{
		levels: []string{"off", "low", "medium", "high", "max"},
		def:    def,
		budgets: map[string]int32{
			"off":    0,
			"low":    2048,
			"medium": 8192,
			"high":   16384,
			"max":    24576,
		},
	}
}

// budgetFor returns the thinkingBudget for a level, and ok=false when the level
// is absent/unsupported (⇒ leave ThinkingConfig unset, provider default). The
// advertised budgets map is the only gate: a level is valid iff it is a key.
func (s thinkingSpec) budgetFor(level string) (int32, bool) {
	if level == "" || s.budgets == nil {
		return 0, false
	}
	b, ok := s.budgets[level]
	return b, ok
}

// configFor returns the ThinkingConfig a request at level carries, and
// ok=false when the level is absent or not one this model advertises (⇒ leave
// ThinkingConfig unset, the model's default). A model controlled by level gets
// thinkingLevel and never a budget: Google rejects the two together and maps a
// budget only approximately. Thoughts are asked for whenever the model thinks,
// so they stream as thinking.
func (s thinkingSpec) configFor(level string) (*genai.ThinkingConfig, bool) {
	if s.byLevel {
		if level == "" || !slices.Contains(s.levels, level) {
			return nil, false
		}
		return &genai.ThinkingConfig{ThinkingLevel: thinkingLevels[level], IncludeThoughts: true}, true
	}
	b, ok := s.budgetFor(level)
	if !ok {
		return nil, false
	}
	return &genai.ThinkingConfig{ThinkingBudget: &b, IncludeThoughts: b > 0}, true
}
