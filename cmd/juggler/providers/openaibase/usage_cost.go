//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"encoding/json"

	"github.com/openai/openai-go/v3/packages/respjson"
)

// reportedCostUSD reads the dollar cost an endpoint attaches to a usage object
// outside the OpenAI schema, which the SDK parks in ExtraFields. OpenRouter
// sends it on every response: `cost` is what it charged the account, in credits
// (one credit is one dollar). For a bring-your-own-key call that is only
// OpenRouter's fee, and the upstream provider bills the inference to the user's
// own key as `cost_details.upstream_inference_cost`; both are money the call
// cost, so both count. On any other call that upstream figure, when present,
// is already part of `cost` and is not added again.
//
// Returns nil when the usage carries no cost — unknown, not free — and an
// explicit zero when the endpoint reported one.
func reportedCostUSD(extra map[string]respjson.Field) *float64 {
	cost, ok := extraNumberField(extra, "cost")
	if !ok {
		return nil
	}
	var byok bool
	if raw := extra["is_byok"].Raw(); raw != "" && raw != respjson.Null {
		_ = json.Unmarshal([]byte(raw), &byok)
	}
	if byok {
		var details struct {
			UpstreamInferenceCost *float64 `json:"upstream_inference_cost"`
		}
		if raw := extra["cost_details"].Raw(); raw != "" && raw != respjson.Null {
			if json.Unmarshal([]byte(raw), &details) == nil && details.UpstreamInferenceCost != nil {
				cost += *details.UpstreamInferenceCost
			}
		}
	}
	return &cost
}

// extraNumberField pulls a JSON number out of an SDK ExtraFields map, reporting
// false when the key is absent, null, or not a number. Gated on the raw JSON for
// the reason extraStringField gives.
func extraNumberField(extra map[string]respjson.Field, key string) (float64, bool) {
	raw := extra[key].Raw()
	if raw == "" || raw == respjson.Null {
		return 0, false
	}
	var n float64
	if err := json.Unmarshal([]byte(raw), &n); err != nil {
		return 0, false
	}
	return n, true
}
