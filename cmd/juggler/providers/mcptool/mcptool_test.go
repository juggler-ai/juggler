//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcptool

import (
	"encoding/json"
	"testing"
)

// TestValidateInputSchemaAcceptsNoArgTools guards the validator against
// over-reach: a tool with no parameters is legitimate, and withholding one
// would break a working tool in the name of tidiness.
func TestValidateInputSchemaAcceptsNoArgTools(t *testing.T) {
	for _, schema := range []string{
		`{"type":"object","properties":{}}`,
		`{"type":"object"}`,
	} {
		if reason := ValidateInputSchema(json.RawMessage(schema)); reason != "" {
			t.Errorf("schema %s rejected: %s", schema, reason)
		}
	}
}
