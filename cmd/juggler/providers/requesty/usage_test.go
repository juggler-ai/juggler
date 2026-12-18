//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package requesty

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// serveKeyResponse runs an httptest server answering /v1/manage/apikey/self with
// body and points keyURL at it for the test's duration. It fails the test when
// the request is not the bearer-authenticated one the real endpoint expects.
func serveKeyResponse(t *testing.T, body string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/manage/apikey/self" {
			http.NotFound(w, r)
			return
		}
		if got := r.Header.Get("Authorization"); got != "Bearer sk-test" {
			t.Errorf("Authorization = %q, want Bearer sk-test", got)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	oldKeyURL := keyURL
	keyURL = srv.URL + "/v1/manage/apikey/self"
	t.Cleanup(func() { keyURL = oldKeyURL })
}

func TestUsageStatsMonthlyLimit(t *testing.T) {
	serveKeyResponse(t, `{"id":"k1","name":"dev","monthly_spend":"37.50","monthly_limit":"100","permissions":{"manage":"none"}}`)
	stats, err := usageStats(context.Background(), "sk-test", nil)
	if err != nil {
		t.Fatalf("usageStats: %v", err)
	}
	if stats.Provider != "requesty" {
		t.Errorf("Provider = %q, want %q", stats.Provider, "requesty")
	}
	if len(stats.Stats) != 1 {
		t.Fatalf("Stats = %d, want 1", len(stats.Stats))
	}
	stat := stats.Stats[0]
	if stat.Name != "Monthly limit" {
		t.Errorf("Name = %q, want %q", stat.Name, "Monthly limit")
	}
	if got := stat.Detail; got != "$62.50 of $100.00 left" {
		t.Errorf("Detail = %q, want %q", got, "$62.50 of $100.00 left")
	}
	if stat.UsedPercent == nil || *stat.UsedPercent != 37.5 {
		t.Errorf("UsedPercent = %v, want 37.5", stat.UsedPercent)
	}
	if stat.Category != "balance" {
		t.Errorf("Category = %q, want %q", stat.Category, "balance")
	}
	if stats.UpdatedAt.IsZero() {
		t.Error("UpdatedAt is zero")
	}
}

// A key with no monthly limit ("0") has no denominator, so it reports its spend
// alone and carries no meter.
func TestUsageStatsUnlimitedKey(t *testing.T) {
	serveKeyResponse(t, `{"id":"k1","name":"t","monthly_spend":"12.34","monthly_limit":"0"}`)
	stats, err := usageStats(context.Background(), "sk-test", nil)
	if err != nil {
		t.Fatalf("usageStats: %v", err)
	}
	if len(stats.Stats) != 1 {
		t.Fatalf("Stats = %d, want 1", len(stats.Stats))
	}
	stat := stats.Stats[0]
	if stat.Name != "Spent this month" {
		t.Errorf("Name = %q, want %q", stat.Name, "Spent this month")
	}
	if got := stat.Detail; got != "$12.34 used" {
		t.Errorf("Detail = %q, want %q", got, "$12.34 used")
	}
	if stat.UsedPercent != nil {
		t.Errorf("UsedPercent = %v, want nil (no meter for an unlimited key)", stat.UsedPercent)
	}
}

// A spend above the limit is over budget, not a negative remainder.
func TestUsageStatsOverLimit(t *testing.T) {
	serveKeyResponse(t, `{"monthly_spend":"120","monthly_limit":"100"}`)
	stats, err := usageStats(context.Background(), "sk-test", nil)
	if err != nil {
		t.Fatalf("usageStats: %v", err)
	}
	stat := stats.Stats[0]
	if got := stat.Detail; got != "$0.00 of $100.00 left" {
		t.Errorf("Detail = %q, want %q", got, "$0.00 of $100.00 left")
	}
	if stat.UsedPercent == nil || *stat.UsedPercent != 100 {
		t.Errorf("UsedPercent = %v, want 100", stat.UsedPercent)
	}
}

func TestUsageStatsError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"error":{"origin":"api-v2","message":"Unauthorized"}}`, http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)
	oldKeyURL := keyURL
	keyURL = srv.URL + "/v1/manage/apikey/self"
	t.Cleanup(func() { keyURL = oldKeyURL })

	if _, err := usageStats(context.Background(), "sk-test", nil); err == nil {
		t.Fatal("usageStats returned no error")
	} else if !strings.Contains(err.Error(), "returned 401") {
		t.Errorf("error = %v, want a 401 status error", err)
	}
}

// Requesty's API spec declares amounts as numbers, while the live endpoint
// sends decimal strings. Both must decode identically.
func TestUsageStatsNumericAmounts(t *testing.T) {
	serveKeyResponse(t, `{"id":"k1","name":"dev","monthly_spend":37.50,"monthly_limit":100}`)
	stats, err := usageStats(context.Background(), "sk-test", nil)
	if err != nil {
		t.Fatalf("usageStats: %v", err)
	}
	if len(stats.Stats) != 1 {
		t.Fatalf("Stats = %d, want 1", len(stats.Stats))
	}
	stat := stats.Stats[0]
	if stat.Name != "Monthly limit" {
		t.Errorf("Name = %q, want %q", stat.Name, "Monthly limit")
	}
	if got := stat.Detail; got != "$62.50 of $100.00 left" {
		t.Errorf("Detail = %q, want %q", got, "$62.50 of $100.00 left")
	}
	if stat.UsedPercent == nil || *stat.UsedPercent != 37.5 {
		t.Errorf("UsedPercent = %v, want 37.5", stat.UsedPercent)
	}
}

// Null or empty amounts leave the zero value (0 spend, unlimited limit)
// without failing the whole usage request.
func TestUsageStatsNullAndEmptyAmounts(t *testing.T) {
	for _, body := range []string{
		`{"monthly_spend":null,"monthly_limit":null}`,
		`{"monthly_spend":"","monthly_limit":""}`,
	} {
		serveKeyResponse(t, body)
		stats, err := usageStats(context.Background(), "sk-test", nil)
		if err != nil {
			t.Fatalf("usageStats(%s): %v", body, err)
		}
		if len(stats.Stats) != 1 {
			t.Fatalf("Stats = %d, want 1", len(stats.Stats))
		}
		stat := stats.Stats[0]
		if stat.Name != "Spent this month" {
			t.Errorf("Name = %q, want %q", stat.Name, "Spent this month")
		}
		if stat.Detail != "$0.00 used" {
			t.Errorf("Detail = %q, want %q", stat.Detail, "$0.00 used")
		}
		if stat.UsedPercent != nil {
			t.Errorf("UsedPercent = %v, want nil", stat.UsedPercent)
		}
	}
}

// Non-numeric strings and non-number/non-string JSON values are rejected at
// decode time instead of silently passing through.
func TestUsageStatsInvalidAmounts(t *testing.T) {
	for _, body := range []string{
		`{"monthly_spend":"abc","monthly_limit":"100"}`,
		`{"monthly_spend":true,"monthly_limit":100}`,
		`{"monthly_spend":"NaN","monthly_limit":100}`,
	} {
		serveKeyResponse(t, body)
		if _, err := usageStats(context.Background(), "sk-test", nil); err == nil {
			t.Errorf("usageStats(%s) succeeded, want error", body)
		}
	}
}

func TestUsageStatsMissingSpendWithLimit(t *testing.T) {
	data := keyResponse{MonthlyLimit: flexAmount{value: 100, ok: true}}
	stats := buildUsageStats(data, time.Now())
	if len(stats.Stats) != 1 {
		t.Fatalf("Stats = %d, want 1", len(stats.Stats))
	}
	if stat := stats.Stats[0]; stat.UsedPercent == nil {
		t.Error("UsedPercent = nil, want a meter (the limit is known)")
	} else if *stat.UsedPercent != 0 {
		t.Errorf("UsedPercent = %v, want 0", *stat.UsedPercent)
	}
}
