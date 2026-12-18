//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package straitly

// ModelContextWindows maps a few Straitly model IDs to their context windows.
// The authoritative list, with windows and output caps, is fetched live from
// the /v1/models endpoint; this map is only a fallback and feeds the test
// harness's --list-models output. Figures are the ones /v1/models reports for
// these ids.
var ModelContextWindows = map[string]int{
	"claude-opus-5-5":              1000000,
	"claude-sonnet-5-5":            1000000,
	"claude-haiku-5-5":             1000000,
	"gpt-6.1-sol":                  1050000,
	"deepseek/deepseek-v4-1-flash": 1048576,
}

// DefaultContextWindow is used for unknown models.
const DefaultContextWindow = 128000

// DefaultMaxOutputTokens is the last resort for a model whose window is unknown
// too, so no reserve can be derived from it.
const DefaultMaxOutputTokens = 8192

// GetContextWindow returns the context window for a model (or default if unknown).
func GetContextWindow(model string) int {
	if window, ok := ModelContextWindows[model]; ok {
		return window
	}
	return DefaultContextWindow
}
