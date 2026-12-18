//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package requesty

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/utils"
)

// keyURL is Requesty's management endpoint for the calling key itself. It sits on
// the management host, not the inference host: router.requesty.ai serves only
// inference paths (/v1/chat/completions, /v1/models) and answers 404 to anything
// else. Any key may read its own record, whatever its permissions — the org
// balance (/v1/manage/org) needs manage permissions most keys lack. It is a var
// so tests can point it at an httptest server.
var keyURL = "https://api-v2.requesty.ai/v1/manage/apikey/self"

// keyResponse is the part of the key record that concerns spending. Requesty's
// API spec declares the amounts as numbers, though the live endpoint sends
// decimal strings; flexAmount accepts both.
type keyResponse struct {
	MonthlySpend flexAmount `json:"monthly_spend"` // e.g. "12.50" or 12.50
	MonthlyLimit flexAmount `json:"monthly_limit"` // "0" or 0 means unlimited
}

// flexAmount decodes either a JSON number or a numeric string. Null and empty
// strings leave the zero value (ok == false).
type flexAmount struct {
	value float64
	ok    bool
}

func (a *flexAmount) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		*a = flexAmount{}
		return nil
	}
	var n float64
	if err := json.Unmarshal(trimmed, &n); err == nil {
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return fmt.Errorf("requesty: non-finite amount %q", string(trimmed))
		}
		*a = flexAmount{value: n, ok: true}
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return fmt.Errorf("requesty: amount must be a number or numeric string: %w", err)
	}
	s = strings.TrimSpace(s)
	if s == "" {
		*a = flexAmount{}
		return nil
	}
	n, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
		return fmt.Errorf("requesty: invalid numeric amount %q", s)
	}
	*a = flexAmount{value: n, ok: true}
	return nil
}

// usageStats reports what the key itself knows about its spending this month:
// the spend so far, and how much of its monthly limit remains. A key without a
// monthly limit reports the spend alone.
func usageStats(ctx context.Context, credential string, headers map[string]string) (provider.UsageStats, error) {
	var parsed keyResponse
	if err := utils.GetJSON(ctx, keyURL, utils.JSONGetOptions{
		Bearer:   credential,
		Headers:  headers,
		Defaults: map[string]string{"Accept": "application/json"},
		Label:    "Requesty /apikey/self",
	}, &parsed); err != nil {
		return provider.UsageStats{}, err
	}
	return buildUsageStats(parsed, time.Now()), nil
}

func buildUsageStats(data keyResponse, now time.Time) provider.UsageStats {
	stats := provider.UsageStats{
		Provider:  "requesty",
		UpdatedAt: now,
	}
	spend := data.MonthlySpend.value
	limit, limitOK := data.MonthlyLimit.value, data.MonthlyLimit.ok
	stat := provider.UsageStat{Category: "balance"}
	switch {
	case limitOK && limit > 0:
		remaining := limit - spend
		if remaining < 0 {
			remaining = 0
		}
		stat.Name = "Monthly limit"
		stat.Detail = fmt.Sprintf("%s of %s left", usd(remaining), usd(limit))
		stat.UsedPercent = provider.Pct(clampPercent(spend / limit * 100))
	default:
		stat.Name = "Spent this month"
		stat.Detail = usd(spend) + " used"
	}
	stats.Stats = append(stats.Stats, stat)
	return stats
}

func usd(v float64) string { return fmt.Sprintf("$%.2f", v) }

func clampPercent(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}
