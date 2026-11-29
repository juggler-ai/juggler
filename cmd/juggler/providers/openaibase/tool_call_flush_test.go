//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// TestFlushToolCalls_NonContiguousIndicesAllEmitted guards against the regression
// where flushToolCalls iterated 0..len-1, silently dropping tool calls whose
// streamed index is non-contiguous (e.g. {0, 2, 5}). OpenAI itself happens to
// stream contiguous indices, but other openaibase-derived providers
// may stream sparsely.
func TestFlushToolCalls_NonContiguousIndicesAllEmitted(t *testing.T) {
	buffers := map[int]*toolCallAccumulator{
		0: {id: "a", name: "tool_a", argsBuilder: stringsBuilderWith(`{"x":1}`)},
		2: {id: "b", name: "tool_b", argsBuilder: stringsBuilderWith(`{"y":2}`)},
		5: {id: "c", name: "tool_c", argsBuilder: stringsBuilderWith(`{"z":3}`)},
	}

	var seen []string
	cb := func(chunk provider.StreamChunk) (*provider.ToolResult, error) {
		if chunk.Type == provider.ContentBlockTypeToolUse {
			seen = append(seen, chunk.ToolUseID)
		}
		return nil, nil
	}

	if _, err := flushToolCalls(buffers, cb); err != nil {
		t.Fatalf("flushToolCalls: %v", err)
	}
	if len(seen) != 3 {
		t.Fatalf("expected 3 tool-use blocks emitted, got %d (%v)", len(seen), seen)
	}
	// Order must be by ascending index for deterministic provider→model semantics.
	want := []string{"a", "b", "c"}
	for i, id := range want {
		if seen[i] != id {
			t.Fatalf("expected ordered emission %v, got %v", want, seen)
		}
	}
}

func TestFlushToolCalls_EmptyBuffersEmitsNothing(t *testing.T) {
	called := 0
	cb := func(chunk provider.StreamChunk) (*provider.ToolResult, error) {
		called++
		return nil, nil
	}
	if _, err := flushToolCalls(map[int]*toolCallAccumulator{}, cb); err != nil {
		t.Fatal(err)
	}
	if called != 0 {
		t.Fatalf("expected no callback invocations, got %d", called)
	}
}

// TestFlushToolCalls_UnidentifiedCallsSkipped pins that a Chat Completions call
// whose id or name never streamed is not emitted — its result could not be
// matched back to it — and is not counted, so the stop reason the caller bases
// on the count is not tool_use for a turn with nothing to run.
func TestFlushToolCalls_UnidentifiedCallsSkipped(t *testing.T) {
	buffers := map[int]*toolCallAccumulator{
		0: {id: "", name: "tool_a", argsBuilder: stringsBuilderWith(`{}`)},
		1: {id: "b", name: "", argsBuilder: stringsBuilderWith(`{}`)},
		2: {id: "c", name: "tool_c", argsBuilder: stringsBuilderWith(`{}`)},
	}
	var seen []string
	cb := func(chunk provider.StreamChunk) (*provider.ToolResult, error) {
		seen = append(seen, chunk.ToolUseID)
		return nil, nil
	}
	n, err := flushToolCalls(buffers, cb)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 || len(seen) != 1 || seen[0] != "c" {
		t.Fatalf("emitted %v (count %d), want only c (count 1)", seen, n)
	}
	if got := chatStopReason("tool_calls", 0); got != provider.StopReasonEndTurn {
		t.Errorf("tool_calls finish with nothing emitted = %q, want end_turn", got)
	}
	if got := chatStopReason("tool_calls", 1); got != provider.StopReasonToolUse {
		t.Errorf("tool_calls finish with a call emitted = %q, want tool_use", got)
	}
}

func stringsBuilderWith(s string) strings.Builder {
	var b strings.Builder
	b.WriteString(s)
	return b
}
