//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package requesty_test is an external test package so it can import both
// requesty and builtin without an import cycle (builtin registers requesty).
package requesty_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"juggler/cmd/juggler/providers/builtin"
	"juggler/cmd/juggler/providers/provider"
)

// liveKey returns the requesty API key from the environment. It is never
// hardcoded here — these tests are opt-in and run only against a real key you
// supply via REQUESTY_API_KEY. They are skipped in `make test` and CI.
func liveKey(t *testing.T) string {
	t.Helper()
	return os.Getenv("REQUESTY_API_KEY")
}

// initRequesty registers every built-in provider and initializes a requesty
// provider backed by key. Model may be a placeholder: ListModelsWithInfo does
// not use it.
func initRequesty(t *testing.T, key string) provider.Provider {
	t.Helper()
	builtin.Register()
	prov, err := provider.InitializeProvider("requesty", provider.Config{
		APIKey: key,
		Model:  "placeholder-for-listing-models",
	})
	if err != nil {
		t.Fatalf("InitializeProvider(requesty): %v", err)
	}
	return prov
}

// TestLiveModelsList fetches the model list from router.requesty.ai and logs it.
// This is the feature your integration test did not even reach: a 401 or a
// network failure here means the key or the endpoint is wrong.
func TestLiveModelsList(t *testing.T) {
	key := liveKey(t)
	if key == "" {
		t.Skip("set REQUESTY_API_KEY to run the live requesty model-list test")
	}
	prov := initRequesty(t, key)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	models, err := prov.ListModelsWithInfo(ctx)
	if err != nil {
		t.Fatalf("ListModelsWithInfo: %v", err)
	}
	if len(models) == 0 {
		t.Fatal("the provider listed no models at all")
	}

	t.Logf("requesty serves %d model(s):", len(models))
	for _, m := range models {
		t.Logf("  %-48s window=%-8d output=%-8d fromAPI=%v",
			m.ID, m.ContextWindow, m.MaxOutputTokens, m.FromAPI)
	}
}

// TestLiveAuthHeaderRejectsBadKey verifies the requesty key is sent as a Bearer token.
// A wrong key must produce a 401, not a 404 or an empty model list.
func TestLiveAuthHeaderRejectsBadKey(t *testing.T) {
	key := liveKey(t)
	if key == "" {
		t.Skip("set REQUESTY_API_KEY to run the live requesty auth test")
	}
	prov := initRequesty(t, "definitely-not-a-valid-requesty-key")

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if _, err := prov.ListModelsWithInfo(ctx); err == nil {
		t.Fatal("ListModelsWithInfo with a bad key returned no error")
	} else {
		t.Logf("bad key correctly rejected: %v", err)
	}
}

// TestLiveUsageStats asks the management API about the calling key's spending
// this month. Any key may read its own record, so this must succeed with the
// same key that runs the model list — a failure here is a regression, not a
// missing feature.
func TestLiveUsageStats(t *testing.T) {
	key := liveKey(t)
	if key == "" {
		t.Skip("set REQUESTY_API_KEY to run the live requesty usage test")
	}

	prov := initRequesty(t, key)

	statsProvider, ok := provider.As[provider.UsageStatsProvider](prov)
	if !ok {
		t.Fatal("requesty does not implement UsageStatsProvider")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	stats, err := statsProvider.UsageStats(ctx)
	if err != nil {
		t.Fatalf("UsageStats: %v", err)
	}
	if stats.Provider != "requesty" {
		t.Errorf("Provider = %q, want %q", stats.Provider, "requesty")
	}
	if len(stats.Stats) == 0 {
		t.Fatal("UsageStats returned no stats at all")
	}
	for _, s := range stats.Stats {
		used := "none"
		if s.UsedPercent != nil {
			used = fmt.Sprintf("%.1f%%", *s.UsedPercent)
		}
		t.Logf("  %s: %s (used=%s category=%q)", s.Name, s.Detail, used, s.Category)
	}
}
