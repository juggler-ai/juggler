//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package straitly

import (
	"context"
	"fmt"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/openaibase"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/utils"
)

// baseURL is a var (not a const) so tests can point listModels at a fake
// server.
var baseURL = "https://api.straitly.ai/v1"

// Register adds the Straitly provider to the global registry. Called
// explicitly from main; no init()-time side effects.
//
// Straitly is an OpenAI-compatible gateway serving models from several vendors
// (Anthropic, OpenAI, Google, xAI, DeepSeek and others) under one key.
func Register() {
	openaibase.Register(openaibase.Descriptor{
		Name:               "straitly",
		DisplayName:        "Straitly",
		Description:        msg.New("OpenAI-compatible gateway with models from Anthropic, OpenAI, Google, xAI, DeepSeek, and others."),
		ConfigKeyName:      "straitly_api_key",
		EnvVarName:         "STRAITLY_API_KEY",
		APIKeyURL:          "https://straitly.ai/app/keys",
		ContextWindows:     ModelContextWindows,
		BaseURL:            baseURL,
		ListModelsOverride: listModels,
		// Several vendors' lines side by side, so every vendor's step-down rule;
		// the one whose premium line the caller is on decides.
		StepDowns: provider.AggregatorStepDowns,
	})
}

// straitlyModel mirrors the subset of fields we consume from
// https://api.straitly.ai/v1/models, which uses the OpenRouter row shape.
type straitlyModel struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ContextLength int    `json:"context_length"`
	Architecture  struct {
		InputModalities []string `json:"input_modalities"`
	} `json:"architecture"`
	TopProvider struct {
		ContextLength       int `json:"context_length"`
		MaxCompletionTokens int `json:"max_completion_tokens"`
	} `json:"top_provider"`
}

type straitlyModelsResponse struct {
	Data []straitlyModel `json:"data"`
}

// listModels fetches the model catalog from Straitly's /models endpoint, which
// reports each model's context window, output cap and input modalities. The
// OpenAI SDK's Models.List drops those fields, so the REST endpoint is read
// directly, as the OpenRouter provider does.
func listModels(ctx context.Context, apiKey string, headers map[string]string) ([]provider.ModelInfo, error) {
	var parsed straitlyModelsResponse
	if err := utils.GetJSON(ctx, baseURL+"/models", utils.JSONGetOptions{
		Bearer:  apiKey,
		Headers: headers,
		Label:   "Straitly /models",
	}, &parsed); err != nil {
		return nil, fmt.Errorf("failed to list models from Straitly: %w", err)
	}

	infos := make([]provider.ModelInfo, 0, len(parsed.Data))
	for _, m := range parsed.Data {
		// The serving endpoint's window whenever it is the smaller of the two,
		// so the window and max_completion_tokens (also from top_provider) share
		// one denominator.
		ctxWindow := m.ContextLength
		if served := m.TopProvider.ContextLength; served > 0 && (ctxWindow <= 0 || served < ctxWindow) {
			ctxWindow = served
		}
		if ctxWindow == 0 {
			ctxWindow = GetContextWindow(m.ID)
		}
		maxOut, derived := utils.ResolveOutputCap(ctxWindow, m.TopProvider.MaxCompletionTokens)
		if maxOut <= 0 {
			maxOut, derived = DefaultMaxOutputTokens, false
		}
		// Keep only the input kinds Juggler models (text/image); text-only is
		// left nil by convention.
		var inputModalities []string
		for _, mod := range m.Architecture.InputModalities {
			if mod == "image" {
				inputModalities = []string{"text", "image"}
				break
			}
		}

		infos = append(infos, provider.ModelInfo{
			ID:               m.ID,
			DisplayName:      utils.FirstNonEmpty(m.Name, utils.ModelDisplayName(m.ID)),
			ContextWindow:    ctxWindow,
			MaxOutputTokens:  maxOut,
			MaxOutputDerived: derived,
			FromAPI:          true,
			InputModalities:  inputModalities,
		})
	}
	return infos, nil
}
