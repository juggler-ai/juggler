//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gateways

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"juggler/cmd/juggler/providers/openaibase"
	"juggler/cmd/juggler/providers/provider"
)

// The shipped file must parse: All panics on one that does not.
func TestEmbeddedGatewaysParse(t *testing.T) {
	if _, err := Parse(embedded); err != nil {
		t.Fatal(err)
	}
}

const validEntry = `{"name":"examplegw","displayName":"Example","baseURL":"https://api.example.com/v1",
	"apiKeyURL":"https://example.com/keys","envVar":"EXAMPLEGW_API_KEY"`

func TestParseRefusesBadEntries(t *testing.T) {
	if _, err := Parse([]byte(`[` + validEntry + `}]`)); err != nil {
		t.Fatalf("a valid entry was refused: %v", err)
	}
	for name, file := range map[string]string{
		"unknown field":    `[` + validEntry + `,"baseURLs":"https://x"}]`,
		"listed twice":     `[` + validEntry + `},` + validEntry + `}]`,
		"bad name":         `[{"name":"Example-GW","displayName":"E","baseURL":"https://a/v1","apiKeyURL":"https://a","envVar":"E_API_KEY"}]`,
		"http base":        `[{"name":"e","displayName":"E","baseURL":"http://a/v1","apiKeyURL":"https://a","envVar":"E_API_KEY"}]`,
		"trailing slash":   `[{"name":"e","displayName":"E","baseURL":"https://a/v1/","apiKeyURL":"https://a","envVar":"E_API_KEY"}]`,
		"bad env var":      `[{"name":"e","displayName":"E","baseURL":"https://a/v1","apiKeyURL":"https://a","envVar":"e_api_key"}]`,
		"no display name":  `[{"name":"e","displayName":" ","baseURL":"https://a/v1","apiKeyURL":"https://a","envVar":"E_API_KEY"}]`,
		"relative path":    `[` + validEntry + `,"extraModelPaths":["models/x"]}]`,
		"usage, no amount": `[` + validEntry + `,"usage":{"url":"https://a/usage"}}]`,
	} {
		if _, err := Parse([]byte(file)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// An entry is a working provider: its key slot and key page are the entry's,
// its headers go on every request, its models come from the gateway's own
// lists with their capabilities, and its usage from the spend endpoint the
// entry describes. (Built directly: the test server is http, which Parse
// refuses.)
func TestGatewayEntryRegistersAProvider(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("X-Title"); got != "Juggler" {
			t.Errorf("%s: X-Title = %q, want the entry's header", r.URL.Path, got)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"vendor/m","context_window":200000,"max_output_tokens":32000,"supports_vision":true,"reasoning":{"supported_efforts":["low","high"]}}]}`)
		case "/v1/models/managed":
			_, _ = io.WriteString(w, `{"data":[{"id":"policy/auto","context_window":100000}]}`)
		case "/usage":
			_, _ = io.WriteString(w, `{"monthly_spend":"25","monthly_limit":"100"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	Gateway{
		Name: "testgw", DisplayName: "Test Gateway", BaseURL: srv.URL + "/v1",
		APIKeyURL: "https://example.com/keys", EnvVar: "TESTGW_API_KEY",
		Headers:         map[string]string{"X-Title": "Juggler"},
		ExtraModelPaths: []string{"/models/managed"},
		Usage:           &openaibase.UsageSpec{URL: srv.URL + "/usage", Spent: "monthly_spend", Limit: "monthly_limit", Period: "month"},
	}.Register()

	info, ok := provider.GetProviderInfo("testgw")
	if !ok {
		t.Fatal("testgw not registered")
	}
	if info.DisplayName != "Test Gateway" || info.ConfigKeyName != "testgw_api_key" || info.EnvVarName != "TESTGW_API_KEY" || info.APIKeyURL != "https://example.com/keys" {
		t.Errorf("info = %+v", info)
	}
	if len(info.StepDowns) == 0 {
		t.Error("a gateway has no step-down rules")
	}

	p, err := provider.InitializeProvider("testgw", provider.Config{APIKey: "k", Model: "vendor/m"})
	if err != nil {
		t.Fatalf("InitializeProvider: %v", err)
	}
	models, err := p.ListModelsWithInfo(context.Background())
	if err != nil {
		t.Fatalf("ListModelsWithInfo: %v", err)
	}
	if len(models) != 2 || models[0].ID != "vendor/m" || models[1].ID != "policy/auto" {
		t.Fatalf("models = %+v", models)
	}
	m := models[0]
	if m.ContextWindow != 200000 || m.MaxOutputTokens != 32000 || !slices.Contains(m.InputModalities, "image") || !slices.Equal(m.ThinkingLevels, []string{"low", "high"}) {
		t.Errorf("vendor/m = %+v", m)
	}

	usage, ok := provider.As[provider.UsageStatsProvider](p)
	if !ok {
		t.Fatal("an entry with usage reports none")
	}
	stats, err := usage.UsageStats(context.Background())
	if err != nil {
		t.Fatalf("UsageStats: %v", err)
	}
	if stats.Provider != "testgw" || len(stats.Stats) != 1 || stats.Stats[0].Detail != "$75.00 of $100.00 left" {
		t.Errorf("stats = %+v", stats)
	}
}

// An entry without usage reports none, rather than a panel that always fails.
func TestGatewayWithoutUsageReportsNone(t *testing.T) {
	Gateway{Name: "nousagegw", DisplayName: "No Usage", BaseURL: "https://api.example.com/v1",
		APIKeyURL: "https://example.com/keys", EnvVar: "NOUSAGEGW_API_KEY"}.Register()
	p, err := provider.InitializeProvider("nousagegw", provider.Config{APIKey: "k", Model: "m"})
	if err != nil {
		t.Fatalf("InitializeProvider: %v", err)
	}
	if _, ok := provider.As[provider.UsageStatsProvider](p); ok {
		t.Error("an entry with no usage reports usage")
	}
}
