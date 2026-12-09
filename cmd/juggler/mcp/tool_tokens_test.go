//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"strings"
	"testing"
)

// A server's "~N tokens/request" in Settings and /mcp list must be the figure
// the context meter shows for the same server: the whole definition the model
// is sent (name, capped description, schema), not the schema alone, which
// under-reported a server whose tools carry long descriptions.
func TestEstimateToolTokensCountsTheWholeDefinition(t *testing.T) {
	schema := map[string]any{"type": "object", "properties": map[string]any{"q": map[string]any{"type": "string"}}}
	bare := ToolInfo{Server: "s", Name: "t", InputSchema: schema}
	described := bare
	described.Description = strings.Repeat("d", 800)

	if got, without := estimateToolTokens(described), estimateToolTokens(bare); got < without+150 {
		t.Errorf("estimate %d with an 800-char description, %d without; want the description counted", got, without)
	}

	// The model is sent at most maxDescriptionChars of a description, so the
	// rest costs nothing and must not be counted.
	capped, huge := bare, bare
	capped.Description = strings.Repeat("d", maxDescriptionChars)
	huge.Description = strings.Repeat("d", 20*maxDescriptionChars)
	if a, b := estimateToolTokens(capped), estimateToolTokens(huge); b-a > 2 {
		t.Errorf("a 20x description estimated %d against %d at the cap, want the same", b, a)
	}
}
