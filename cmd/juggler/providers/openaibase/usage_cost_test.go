//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"context"
	"math"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// streamCostOf runs one Chat Completions turn whose final chunk carries the
// given usage object and returns the cost the result reports.
func streamCostOf(t *testing.T, usage string) *float64 {
	t.Helper()
	c, err := NewClient(Config{
		APIKey:  "test",
		Model:   "anthropic/claude-haiku-4.5",
		BaseURL: "https://example.test",
		HTTPClient: streamClient(sseBody(
			`{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}`,
			`{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":`+usage+`}`,
		)),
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
	return res.CostUSD
}

// TestChatCompletionsReadsReportedCost proves the dollar cost OpenRouter puts
// on every usage object (usage.cost, outside the OpenAI schema) reaches the
// result, so the conversation's running cost is what the user was billed. For
// a bring-your-own-key call usage.cost is only OpenRouter's fee; the upstream
// provider's charge is added, because that is also money the call cost. A
// usage object without a cost leaves it unknown rather than a fabricated zero,
// and an explicit zero stays a reported zero.
func TestChatCompletionsReadsReportedCost(t *testing.T) {
	cases := []struct {
		name  string
		usage string
		want  *float64
	}{
		{
			name:  "openrouter credits",
			usage: `{"prompt_tokens":5000,"completion_tokens":20,"cost":0.0123,"is_byok":false,"cost_details":{"upstream_inference_cost":null}}`,
			want:  costPtr(0.0123),
		},
		{
			name:  "byok adds the upstream charge",
			usage: `{"prompt_tokens":5000,"completion_tokens":20,"cost":0.001,"is_byok":true,"cost_details":{"upstream_inference_cost":0.02}}`,
			want:  costPtr(0.021),
		},
		{
			name:  "non-byok ignores an echoed upstream figure",
			usage: `{"prompt_tokens":5000,"completion_tokens":20,"cost":0.0005,"is_byok":false,"cost_details":{"upstream_inference_cost":0.0005}}`,
			want:  costPtr(0.0005),
		},
		{
			name:  "reported zero",
			usage: `{"prompt_tokens":5000,"completion_tokens":20,"cost":0}`,
			want:  costPtr(0),
		},
		{
			name:  "not reported",
			usage: `{"prompt_tokens":5000,"completion_tokens":20}`,
			want:  nil,
		},
		{
			name:  "null",
			usage: `{"prompt_tokens":5000,"completion_tokens":20,"cost":null}`,
			want:  nil,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := streamCostOf(t, tc.usage)
			switch {
			case tc.want == nil && got != nil:
				t.Fatalf("CostUSD = %v, want nil (unreported)", *got)
			case tc.want != nil && got == nil:
				t.Fatalf("CostUSD = nil, want %v", *tc.want)
			case tc.want != nil && math.Abs(*got-*tc.want) > 1e-12:
				t.Fatalf("CostUSD = %v, want %v", *got, *tc.want)
			}
		})
	}
}

func costPtr(v float64) *float64 { return &v }
