//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/utils"
)

// UsageSpec describes a provider's spend endpoint as data: one GET, answered
// with one JSON document, whose amounts sit at the paths named here. It covers
// the common shape — a key's spend against an optional limit, or a prepaid
// balance — so a gateway needs no usage code of its own.
//
// Amounts are US dollars. Each may arrive as a JSON number or a numeric string
// (gateways document one and send the other). A path is dotted object keys
// ("data.usage"); an amount that is absent, null or not a number is unknown.
type UsageSpec struct {
	// URL is fetched with the provider's credential as a bearer token and its
	// configured headers. It may be on a different host from the inference
	// endpoint.
	URL string `json:"url"`
	// Spent is the amount spent in the period.
	Spent string `json:"spent,omitempty"`
	// Limit is the period's spending limit. A limit that is absent, zero or
	// negative is no limit: the stat then reports the spend alone.
	Limit string `json:"limit,omitempty"`
	// Remaining is what is left of the limit, when the endpoint reports it;
	// otherwise it is the limit less the spend.
	Remaining string `json:"remaining,omitempty"`
	// Balance is a prepaid balance, reported as its own stat with no meter.
	Balance string `json:"balance,omitempty"`
	// Period names what Spent and Limit cover: "month", or empty for an
	// amount with no stated period (a key's lifetime spend).
	Period string `json:"period,omitempty"`
}

// Validate reports a spec that could never produce a stat.
func (s *UsageSpec) Validate() error {
	if !strings.HasPrefix(s.URL, "https://") {
		return fmt.Errorf("usage url %q is not https", s.URL)
	}
	if s.Spent == "" && s.Balance == "" && s.Remaining == "" {
		return errors.New("usage names no amount (spent, remaining or balance)")
	}
	if (s.Limit != "" || s.Remaining != "") && s.Spent == "" && (s.Limit == "" || s.Remaining == "") {
		return errors.New("usage needs spent with a limit, or both limit and remaining")
	}
	if s.Period != "" && s.Period != "month" {
		return fmt.Errorf("usage period %q is not \"month\"", s.Period)
	}
	return nil
}

// Fetch reads the endpoint and builds the provider's usage stats from it.
func (s *UsageSpec) Fetch(ctx context.Context, providerName, credential string, headers map[string]string) (provider.UsageStats, error) {
	var document map[string]any
	if err := utils.GetJSON(ctx, s.URL, utils.JSONGetOptions{
		Bearer:   credential,
		Headers:  headers,
		Defaults: map[string]string{"Accept": "application/json"},
		Label:    providerName + " usage",
	}, &document); err != nil {
		return provider.UsageStats{}, err
	}
	return s.build(providerName, document, time.Now())
}

func (s *UsageSpec) build(providerName string, document map[string]any, now time.Time) (provider.UsageStats, error) {
	stats := provider.UsageStats{Provider: providerName, UpdatedAt: now}
	spent, spentOK := amountAt(document, s.Spent)
	limit, limitOK := amountAt(document, s.Limit)
	remaining, remainingOK := amountAt(document, s.Remaining)
	monthly := s.Period == "month"

	switch {
	case limitOK && limit > 0 && (spentOK || remainingOK):
		if !remainingOK {
			remaining = limit - spent
		}
		if !spentOK {
			spent = limit - remaining
		}
		remaining = math.Max(remaining, 0)
		stat := provider.UsageStat{Name: "Spending limit", Category: "balance"}
		if monthly {
			stat.Name = "Monthly limit"
		}
		stat.Detail = fmt.Sprintf("%s of %s left", usd(remaining), usd(limit))
		stat.UsedPercent = provider.Pct(math.Min(math.Max(spent/limit*100, 0), 100))
		stats.Stats = append(stats.Stats, stat)
	case spentOK:
		stat := provider.UsageStat{Name: "Spent", Category: "balance", Detail: usd(spent) + " used"}
		if monthly {
			stat.Name = "Spent this month"
		}
		stats.Stats = append(stats.Stats, stat)
	}
	if balance, ok := amountAt(document, s.Balance); ok {
		stats.Stats = append(stats.Stats, provider.UsageStat{Name: "Balance", Category: "balance", Detail: usd(balance)})
	}
	if len(stats.Stats) == 0 {
		return provider.UsageStats{}, fmt.Errorf("%s usage: the response carried none of the amounts expected", providerName)
	}
	return stats, nil
}

// amountAt reads the amount at a dotted path: a finite JSON number, or a
// string holding one. Anything else, and an empty path, is unknown.
func amountAt(document map[string]any, path string) (float64, bool) {
	if path == "" {
		return 0, false
	}
	var current any = document
	for _, key := range strings.Split(path, ".") {
		object, ok := current.(map[string]any)
		if !ok {
			return 0, false
		}
		if current, ok = object[key]; !ok {
			return 0, false
		}
	}
	var value float64
	switch v := current.(type) {
	case float64:
		value = v
	case string:
		parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil {
			return 0, false
		}
		value = parsed
	default:
		return 0, false
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	return value, true
}

func usd(v float64) string { return fmt.Sprintf("$%.2f", v) }
