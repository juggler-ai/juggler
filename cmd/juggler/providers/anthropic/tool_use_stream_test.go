//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package anthropic

import (
	"context"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// toolUseStream is a complete message holding one tool_use block, started by
// blockStart and fed the given input_json_delta fragments.
func toolUseStream(blockStart string, fragments ...string) string {
	events := [][2]string{
		{"message_start", sseMessageStart},
		{"content_block_start", blockStart},
	}
	for _, f := range fragments {
		events = append(events, [2]string{"content_block_delta",
			`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":` + f + `}}`})
	}
	events = append(events,
		[2]string{"content_block_stop", `{"type":"content_block_stop","index":0}`},
		[2]string{"message_delta", `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}`},
		[2]string{"message_stop", `{"type":"message_stop"}`},
	)
	return messageSSE(events...)
}

const sseReadToolStart = `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}`

// streamToolCalls streams body and returns every tool_use chunk the callback
// was handed, with the call's error.
func streamToolCalls(t *testing.T, body string) ([]provider.StreamChunk, error) {
	t.Helper()
	var calls []provider.StreamChunk
	_, err := streamingClient(body).streamMessage(context.Background(), provider.MessageRequest{
		Messages: []provider.Message{{Type: "user", Content: "hello"}},
	}, func(chunk provider.StreamChunk) (*provider.ToolResult, error) {
		if chunk.Type == provider.ContentBlockTypeToolUse {
			calls = append(calls, chunk)
		}
		return nil, nil
	})
	return calls, err
}

// TestMalformedToolInputIsNotDispatched: a tool_use block whose streamed input
// does not parse is a call the model never coherently made. Dispatching it with
// empty arguments runs a phantom call (a read with no path, a bash with no
// command); the turn is abandoned as unusable output instead, which the worker
// retries with a fresh sample.
func TestMalformedToolInputIsNotDispatched(t *testing.T) {
	calls, err := streamToolCalls(t, toolUseStream(sseReadToolStart,
		`"{\"file_path\": \"a.go\", , \"limit\": 70}"`))
	if len(calls) != 0 {
		t.Fatalf("dispatched %d tool call(s) for malformed input, want none: %+v", len(calls), calls)
	}
	if got := provider.ClassifyFailure(err).Kind; got != provider.FailureUnusableOutput {
		t.Fatalf("classified %v, want %v: %v", got, provider.FailureUnusableOutput, err)
	}
}

// TestArgumentlessToolCallDispatchesEmptyInput: a tool with no arguments
// streams no input at all, and that call is real.
func TestArgumentlessToolCallDispatchesEmptyInput(t *testing.T) {
	calls, err := streamToolCalls(t, toolUseStream(sseReadToolStart))
	if err != nil {
		t.Fatalf("streamMessage: %v", err)
	}
	if len(calls) != 1 || calls[0].ToolUseID != "toolu_1" || calls[0].ToolInput == nil || len(calls[0].ToolInput) != 0 {
		t.Fatalf("calls = %+v, want one call toolu_1 with empty input", calls)
	}
}

// TestUnidentifiedToolUseIsDropped: a block with no id could never have its
// result matched back, and one with no name has nothing to run.
func TestUnidentifiedToolUseIsDropped(t *testing.T) {
	for name, start := range map[string]string{
		"no id":   `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"","name":"read","input":{}}}`,
		"no name": `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"","input":{}}}`,
	} {
		t.Run(name, func(t *testing.T) {
			calls, err := streamToolCalls(t, toolUseStream(start, `"{\"file_path\": \"a.go\"}"`))
			if err != nil {
				t.Fatalf("streamMessage: %v", err)
			}
			if len(calls) != 0 {
				t.Fatalf("dispatched %+v, want nothing", calls)
			}
		})
	}
}
