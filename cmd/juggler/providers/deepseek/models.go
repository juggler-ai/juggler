//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package deepseek

import (
	"juggler/cmd/juggler/providers/openaibase"
	"juggler/cmd/juggler/providers/utils"
)

// modelFilter admits DeepSeek's chat models from the live list. The exclusions
// are SUFFIXES: "-vision" drops an id that ends there, which
// deepseek-v4-flash-vision-exp does not — a chat model that takes images, and
// meant to reach users wherever it is still listed.
func modelFilter() openaibase.ModelFilterFunc {
	return openaibase.PrefixModelFilter("deepseek-", "-embedding", "-vision", "-tts")
}

// DeepSeek's /v1/models gives each model its context_window and
// max_output_tokens, which endpoint discovery reads (openaibase.DiscoverLimits),
// so a listing sizes the models it lists. This file is the offline answer:
// what Juggler knows when the list cannot be fetched.

// ModelContextWindows maps DeepSeek model names to context window sizes
// (tokens): 1048576 for every model, the context_window DeepSeek's /models
// reference gives each (its pricing page rounds it to "1M").
var ModelContextWindows = map[string]int{
	// DeepSeek's own id for its current Flash, moved to each new one (now
	// V4.1 Flash 1017).
	"deepseek-flash":  1048576,
	"deepseek-v4-pro": 1048576,
	// Retired models' names, which DeepSeek still accepts and routes to the
	// current Flash "temporarily" (changelog, 2026-09-10), so a conversation
	// saved on one keeps its window.
	"deepseek-v4-flash":            1048576,
	"deepseek-v4-flash-vision-exp": 1048576,
}

// DefaultContextWindow is used for unknown DeepSeek models when the listing
// cannot say. Deliberately far below the current line's 1M: an under-estimate
// only compacts early where an over-estimate fails the turn.
const DefaultContextWindow = 128000

// DefaultMaxOutputTokens is the per-request output cap for DeepSeek models not
// in ModelMaxOutputTokens. Well above the old flat 8192 so an unrecognised
// model — which, on this vendor, is likely to be a reasoning model — is not
// truncated mid-thought.
const DefaultMaxOutputTokens = 32768

// ModelMaxOutputTokens holds the documented ceiling for the models that have
// one: "between 1 and 384K (393216)" (DeepSeek's chat-completions reference),
// the max_output_tokens /models gives each.
//
// The entry that used to live here was for deepseek-reasoner (R1), and the
// reason it existed outlives it: a reasoning model spends output budget on
// chain-of-thought before the answer, so a cap sized for a chat model throttles
// the reasoning itself and yields empty `finish=length` turns. Every model
// DeepSeek now serves reasons, and every one of them documents 384K — which
// fits alongside the 600K of input the 60% budget allows in a 1M window.
var ModelMaxOutputTokens = map[string]int{
	"deepseek-flash":               393216,
	"deepseek-v4-pro":              393216,
	"deepseek-v4-flash":            393216,
	"deepseek-v4-flash-vision-exp": 393216,
}

// contextWindowCaps / maxOutputCaps are the single source for per-model
// lookups, consumed by both the Get* getters and the provider Descriptor.
var (
	contextWindowCaps = utils.ModelCaps{Default: DefaultContextWindow, Overrides: ModelContextWindows}
	maxOutputCaps     = utils.ModelCaps{Default: DefaultMaxOutputTokens, Overrides: ModelMaxOutputTokens}
)
