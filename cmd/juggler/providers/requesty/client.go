//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package requesty

import (
	"juggler/cmd/juggler/providers/openaibase"
)

// Register adds this provider to the global registry. Called explicitly from
// main; no init()-time side effects.
func Register() {
	openaibase.Register(openaibase.Descriptor{
		Name:            "requesty",
		DisplayName:     "Requesty",
		ConfigKeyName:   "requesty_api_key",
		EnvVarName:      "REQUESTY_API_KEY",
		APIKeyURL:       "https://router.requesty.ai/keys",
		DisplayProvider: "Requesty",
		// Requesty is a gateway, so its model list comes from the endpoint at
		// runtime rather than a compiled-in catalog. Context windows and output
		// caps are discovered from the model list (LimitDiscoveryUnsupported
		// stays off so the endpoint's own numbers are trusted).
		// ContextWindowFn returns unknown (0, 0) for every model: the endpoint
		// publishes the real numbers in its model list, and DiscoverLimits reads
		// them. A nil function would panic in ListModelsWithInfo.
		ContextWindowFn: func(model string) (int, int) {
			return 0, 0
		},
		UsageStatsOverride: usageStats,
		BaseURL:            "https://router.requesty.ai/v1",
		Quirks:             openaibase.Quirks{
			// No ForcedToolChoiceSupported: an unknown upstream model behind a
			// gateway may reject a named tool_choice with a hard 400, so the
			// fail-safe default (downgrade to auto) is right.
		},
	})
}
