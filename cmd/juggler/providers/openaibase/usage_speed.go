//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"encoding/json"

	"github.com/openai/openai-go/v3/packages/respjson"
)

// engineSpeed is the prompt-processing and generation speed, in tokens per
// second, that a local inference engine measured for itself and attached to a
// Chat Completions chunk outside the OpenAI schema. A nil field is one the chunk
// did not report.
type engineSpeed struct {
	prefill, decode *float64
}

// reportedEngineSpeed reads an engine's own speeds from one chunk: FastFlowLM
// puts prefill_speed_tps / decoding_speed_tps in its usage object, and
// llama.cpp and Ollama put a top-level `timings` object (prompt_per_second /
// predicted_per_second) on the final chunk, or on every chunk when asked for
// timings per token. chunkExtra and usageExtra are the chunk's and its usage
// object's ExtraFields.
//
// A speed of zero or less is not reported: llama.cpp sends a prompt speed of 0
// when the whole prompt came from its cache, which says nothing about how fast
// it processes one.
func reportedEngineSpeed(chunkExtra, usageExtra map[string]respjson.Field) engineSpeed {
	var s engineSpeed
	if raw := chunkExtra["timings"].Raw(); raw != "" && raw != respjson.Null {
		var timings struct {
			PromptPerSecond    *float64 `json:"prompt_per_second"`
			PredictedPerSecond *float64 `json:"predicted_per_second"`
		}
		if json.Unmarshal([]byte(raw), &timings) == nil {
			s.prefill = positive(timings.PromptPerSecond)
			s.decode = positive(timings.PredictedPerSecond)
		}
	}
	if v, ok := extraNumberField(usageExtra, "prefill_speed_tps"); ok {
		s.prefill = positive(&v)
	}
	if v, ok := extraNumberField(usageExtra, "decoding_speed_tps"); ok {
		s.decode = positive(&v)
	}
	return s
}

// positive returns v when it points at a number above zero, else nil.
func positive(v *float64) *float64 {
	if v == nil || *v <= 0 {
		return nil
	}
	return v
}
