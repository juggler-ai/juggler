//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mistral

import (
	"strings"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/openaibase"
)

// Register adds the Mistral AI provider to the global registry. Called
// explicitly from main; no init()-time side effects.
//
// Mistral speaks the OpenAI Chat-Completions protocol, so it rides the shared
// openaibase machinery. Its API key is independent of the generic
// OpenAI-compatible provider, so a user can configure both side by side.
func Register() {
	openaibase.Register(openaibase.Descriptor{
		Name:            "mistral",
		DisplayName:     "Mistral AI",
		Description:     msg.New("Mistral AI models via the official OpenAI-compatible API. Models are discovered from Mistral's /v1/models endpoint."),
		ConfigKeyName:   "mistral_api_key",
		EnvVarName:      "MISTRAL_API_KEY",
		APIKeyURL:       "https://console.mistral.ai/settings/keys",
		DisplayProvider: "Mistral AI",
		// The Ministral line is Mistral's small/fast tier. 8B rather than 3B:
		// this model has to write a coherent tab title, not merely a short one.
		// A family over the date Mistral versions it by: the -latest alias, or
		// failing that the newest dated id (provider.ResolveModelHints).
		CheapModels:       []string{"ministral-8b-*"},
		ContextWindowCaps: contextWindowCaps,
		MaxOutputCaps:     maxOutputCaps,
		InputModalitiesFn: inputModalities,
		ThinkingSpecFn:    thinkingSpec,
		BaseURL:           "https://api.mistral.ai/v1",
	})
}

// inputModalities reports the input modalities a Mistral model accepts.
// Mistral's own chat lines take images; the code-focused (Codestral,
// Devstral), tiny and audio (Voxtral) lines are text-only (nil), matched by
// family so a dated id is covered. Of the GLM models Mistral hosts, GLM-5.2 and
// GLM-5.3 are text-only and the later ones and the Flash take images, as on
// z.ai. TestImageInputAgainstModelsDev checks this against models.dev.
func inputModalities(modelID string) []string {
	m := strings.ToLower(modelID)
	switch {
	case strings.HasPrefix(m, "codestral"),
		strings.HasPrefix(m, "devstral"),
		strings.HasPrefix(m, "voxtral"),
		strings.HasPrefix(m, "mistral-tiny"),
		m == "zai-glm-5-2", m == "zai-glm-5-3":
		return nil
	default:
		return []string{"text", "image"}
	}
}
