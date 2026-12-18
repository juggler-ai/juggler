//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package requesty

import (
	"context"
	"fmt"
	"sort"

	"juggler/cmd/juggler/providers/openaibase"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/utils"
)

// baseURL is a var (not a const) so tests can point listModels at a fake
// server, mirroring keyURL in the usage path.
var baseURL = "https://router.requesty.ai/v1"

// Register adds this provider to the global registry. Called explicitly from
// main; no init()-time side effects.
func Register() {
	openaibase.Register(openaibase.Descriptor{
		Name:               "requesty",
		DisplayName:        "Requesty",
		ConfigKeyName:      "requesty_api_key",
		EnvVarName:         "REQUESTY_API_KEY",
		APIKeyURL:          "https://router.requesty.ai/keys",
		DisplayProvider:    "Requesty",
		BaseURL:            baseURL,
		ListModelsOverride: listModels,
		UsageStatsOverride: usageStats,
		// Several vendors' lines side by side, so every vendor's step-down rule;
		// the one whose premium line the caller is on decides.
		StepDowns: provider.AggregatorStepDowns,
		// No ForcedToolChoiceSupported: an unknown upstream model behind a
		// gateway may reject a named tool_choice with a hard 400, so the
		// fail-safe default (downgrade to auto) is right.
	})
}

// requestyModel mirrors the subset of fields we consume from
// https://router.requesty.ai/v1/models.
type requestyModel struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	ModelLab        string `json:"model_lab"`
	CanonicalName   string `json:"model_canonical_name"`
	Managed         bool   `json:"-"`
	ContextWindow   int    `json:"context_window"`
	MaxOutputTokens int    `json:"max_output_tokens"`
	SupportsVision  bool   `json:"supports_vision"`
	Reasoning       struct {
		SupportedEfforts []string `json:"supported_efforts"`
	} `json:"reasoning"`
}

type requestyModelsResponse struct {
	Data []requestyModel `json:"data"`
}

// listModels fetches the model catalog directly from Requesty. The OpenAI
// SDK's Models.List drops Requesty's capability fields (supports_vision,
// reasoning.supported_efforts), leaving every model text-only with no reasoning
// controls, so we hit the REST endpoint directly.
func listModels(ctx context.Context, apiKey string, headers map[string]string) ([]provider.ModelInfo, error) {
	var models []requestyModel
	for _, path := range []string{"/models", "/models/managed"} {
		var parsed requestyModelsResponse
		if err := utils.GetJSON(ctx, baseURL+path, utils.JSONGetOptions{
			Bearer:  apiKey,
			Headers: headers,
			Label:   "Requesty " + path,
		}, &parsed); err != nil {
			return nil, fmt.Errorf("failed to list models from Requesty %s: %w", path, err)
		}
		for i := range parsed.Data {
			parsed.Data[i].Managed = path == "/models/managed"
		}
		models = append(models, parsed.Data...)
	}
	sort.SliceStable(models, func(i, j int) bool {
		a, b := models[i], models[j]
		if a.ModelLab != b.ModelLab {
			return a.ModelLab < b.ModelLab
		}
		if a.CanonicalName != b.CanonicalName {
			return a.CanonicalName < b.CanonicalName
		}
		if a.Managed != b.Managed {
			return a.Managed
		}
		return a.ID < b.ID
	})

	infos := make([]provider.ModelInfo, 0, len(models))
	for _, m := range models {
		maxOut, derived := utils.ResolveOutputCap(m.ContextWindow, m.MaxOutputTokens)
		var inputModalities []string
		if m.SupportsVision {
			inputModalities = []string{"text", "image"}
		}
		var thinkingLevels []string
		if len(m.Reasoning.SupportedEfforts) > 0 {
			thinkingLevels = m.Reasoning.SupportedEfforts
		}
		displayName := utils.FirstNonEmpty(m.Name, utils.ModelDisplayName(m.ID))
		if m.Managed {
			displayName += " (managed)"
		}

		infos = append(infos, provider.ModelInfo{
			ID:               m.ID,
			DisplayName:      displayName,
			ContextWindow:    m.ContextWindow,
			MaxOutputTokens:  maxOut,
			MaxOutputDerived: derived,
			FromAPI:          true,
			InputModalities:  inputModalities,
			ThinkingLevels:   thinkingLevels,
		})
	}

	return infos, nil
}
