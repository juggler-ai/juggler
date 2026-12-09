//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package requesty

import (
	"context"
	"fmt"
	"strconv"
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

// keyResponse is the part of the key record that concerns spending. Requesty
// documents the amounts as decimals but sends them as decimal strings.
type keyResponse struct {
	MonthlySpend string `json:"monthly_spend"` // e.g. "12.50"
	MonthlyLimit string `json:"monthly_limit"` // "0" means unlimited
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
	spend, _ := parseAmount(data.MonthlySpend)
	limit, limitOK := parseAmount(data.MonthlyLimit)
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

// parseAmount reads a decimal string such as "12.50". Requesty documents the
// amounts as numbers but sends them quoted; an amount that is missing or not a
// number reads as 0, and a limit that does so is treated as unlimited.
func parseAmount(s string) (float64, bool) {
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, false
	}
	return v, true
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
