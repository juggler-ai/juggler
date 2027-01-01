//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package provider

import (
	"encoding/json"
	"fmt"
)

// ParseToolCallInput decodes a tool call's streamed argument JSON into the
// input its tool_use chunk carries.
//
// Empty arguments are an empty object: a tool with no parameters streams none,
// and that call is real. Arguments that are present but do not parse are a call
// the model mis-sampled — a doubled comma, an object that stops mid-way — and
// are returned as an UnusableOutputError. The caller abandons the turn with it
// rather than dispatching the call with empty input, which would execute a call
// the model never made; the worker retries the request, and another sample
// usually streams the call whole.
func ParseToolCallInput(toolName, callID, raw string) (map[string]any, error) {
	input := map[string]any{}
	if raw == "" {
		return input, nil
	}
	if err := json.Unmarshal([]byte(raw), &input); err != nil {
		return nil, &UnusableOutputError{
			Message: fmt.Sprintf("the model streamed invalid JSON arguments for tool %s (id: %s); its turn was discarded: %v\nRaw args: %s", toolName, callID, err, raw),
			Cause:   err,
		}
	}
	if input == nil {
		// A literal `null` decodes without error into a nil map.
		input = map[string]any{}
	}
	return input, nil
}
