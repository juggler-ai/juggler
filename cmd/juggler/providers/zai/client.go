//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package zai

import (
	"juggler/cmd/juggler/providers/openaibase"
)

// Register adds this provider to the global registry. Called explicitly from
// main; no init()-time side effects.
func Register() {
	openaibase.Register(openaibase.Descriptor{
		ReasoningReplayFn: reasoningReplay,
		Name:              "zai",
		DisplayName:       "Z.AI GLM",
		ConfigKeyName:     "zai_api_key",
		EnvVarName:        "ZAI_API_KEY",
		APIKeyURL:         "https://z.ai/manage-apikey/apikey-list",
		DisplayProvider:   "Z.AI",
		// "flash" is z.ai's own name for the cheap tier of a line: the newest
		// Flash listed. "-flashx" is a different, dearer model.
		CheapModels: []string{"glm-*-flash"},
		// z.ai lists its catalogue oldest first, so without this the automatic
		// default would be glm-4.5: the newest GLM instead. It is the standard
		// tier too (ProviderInfo.StandardTierModels), as GLM has one line and
		// no family tells everyday work from the hardest.
		DefaultModels:      []string{"glm-*"},
		Filter:             openaibase.PrefixModelFilter("glm-", "-embedding", "-vision", "-tts"),
		ContextWindowCaps:  contextWindowCaps,
		InputModalitiesFn:  inputModalities,
		MaxOutputCaps:      maxOutputCaps,
		ThinkingSpecFn:     thinkingSpec,
		UsageStatsOverride: usageStats,
		BaseURL:            "https://api.z.ai/api/coding/paas/v4",
		Quirks: openaibase.Quirks{
			IncludePresencePenalty:  true,
			IncludeFrequencyPenalty: true,
		},
	})
}
