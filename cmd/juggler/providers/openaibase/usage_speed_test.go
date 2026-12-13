//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"context"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// streamSpeedOf runs one Chat Completions turn of the given chunks and returns
// the engine speeds the result reports.
func streamSpeedOf(t *testing.T, chunks ...string) (prefill, decode *float64) {
	t.Helper()
	c, err := NewClient(Config{
		APIKey:     "test",
		Model:      "local-model",
		BaseURL:    "https://example.test",
		HTTPClient: streamClient(sseBody(chunks...)),
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	res, err := c.streamMessage(context.Background(), provider.MessageRequest{
		Messages: []provider.Message{{Type: "user", Content: "hello"}},
	}, func(provider.StreamChunk) (*provider.ToolResult, error) { return nil, nil })
	if err != nil {
		t.Fatalf("streamMessage: %v", err)
	}
	return res.PrefillTPS, res.DecodeTPS
}

// TestChatCompletionsReadsEngineSpeed proves the speeds local inference engines
// attach outside the OpenAI schema reach the result: FastFlowLM's
// usage.prefill_speed_tps / decoding_speed_tps, and the top-level `timings`
// object llama.cpp and Ollama send. Each lands on whichever chunk the engine
// chose — a usage-only chunk with no choices, the finish chunk, or every chunk
// with the latest standing — and an engine that reports nothing, or a
// non-positive speed, leaves the speed unknown.
func TestChatCompletionsReadsEngineSpeed(t *testing.T) {
	const content = `{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}`
	const finish = `{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`
	usageOnly := func(extra string) string {
		return `{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[]` + extra + `}`
	}
	cases := []struct {
		name            string
		chunks          []string
		prefill, decode float64 // 0 means want nil
	}{
		{
			name: "fastflowlm usage chunk",
			chunks: []string{content, finish, usageOnly(`,"usage":{"prompt_tokens":900,"completion_tokens":50,` +
				`"prefill_duration_ttft":0.6,"decoding_duration":2.5,"prefill_speed_tps":1500.5,"decoding_speed_tps":20.25}`)},
			prefill: 1500.5, decode: 20.25,
		},
		{
			name: "fastflowlm usage on the finish chunk",
			chunks: []string{content, `{"id":"x","object":"chat.completion.chunk","created":0,"model":"m",` +
				`"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],` +
				`"usage":{"prompt_tokens":900,"completion_tokens":50,"prefill_speed_tps":1200,"decoding_speed_tps":18}}`},
			prefill: 1200, decode: 18,
		},
		{
			name: "llama.cpp timings on the usage chunk",
			chunks: []string{content, finish, usageOnly(`,"usage":{"prompt_tokens":900,"completion_tokens":50},` +
				`"timings":{"cache_n":0,"prompt_n":900,"prompt_ms":450,"prompt_per_second":2000,"predicted_n":50,"predicted_ms":1250,"predicted_per_second":40}`)},
			prefill: 2000, decode: 40,
		},
		{
			name: "llama.cpp timings per token, latest stands",
			chunks: []string{
				`{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"h"},"finish_reason":null}],"timings":{"prompt_per_second":2000,"predicted_per_second":10}}`,
				`{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"i"},"finish_reason":"stop"}],"timings":{"prompt_per_second":2000,"predicted_per_second":37.5}}`,
			},
			prefill: 2000, decode: 37.5,
		},
		{
			name: "all-cached prompt reports no prefill speed",
			chunks: []string{content, finish, usageOnly(`,"usage":{"prompt_tokens":900,"completion_tokens":50},` +
				`"timings":{"prompt_n":0,"prompt_ms":0,"prompt_per_second":0,"predicted_per_second":40}`)},
			decode: 40,
		},
		{
			name:   "not reported",
			chunks: []string{content, finish, usageOnly(`,"usage":{"prompt_tokens":900,"completion_tokens":50}`)},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			prefill, decode := streamSpeedOf(t, tc.chunks...)
			check := func(name string, got *float64, want float64) {
				t.Helper()
				switch {
				case want == 0 && got != nil:
					t.Errorf("%s = %v, want nil (unreported)", name, *got)
				case want != 0 && got == nil:
					t.Errorf("%s = nil, want %v", name, want)
				case want != 0 && *got != want:
					t.Errorf("%s = %v, want %v", name, *got, want)
				}
			}
			check("PrefillTPS", prefill, tc.prefill)
			check("DecodeTPS", decode, tc.decode)
		})
	}
}
