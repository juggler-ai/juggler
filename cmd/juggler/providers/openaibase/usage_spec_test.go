//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUsageSpecBuild(t *testing.T) {
	monthly := &UsageSpec{URL: "https://x.test", Spent: "monthly_spend", Limit: "monthly_limit", Period: "month"}
	type want struct {
		name, detail string
		used         float64 // -1: no meter
	}
	cases := []struct {
		name string
		spec *UsageSpec
		body string
		want []want
	}{
		{"string amounts", monthly, `{"monthly_spend":"37.50","monthly_limit":"100"}`, []want{{"Monthly limit", "$62.50 of $100.00 left", 37.5}}},
		{"number amounts", monthly, `{"monthly_spend":37.5,"monthly_limit":100}`, []want{{"Monthly limit", "$62.50 of $100.00 left", 37.5}}},
		{"zero limit is unlimited", monthly, `{"monthly_spend":"12.34","monthly_limit":"0"}`, []want{{"Spent this month", "$12.34 used", -1}}},
		{"null limit is unlimited", monthly, `{"monthly_spend":12.34,"monthly_limit":null}`, []want{{"Spent this month", "$12.34 used", -1}}},
		{"over limit", monthly, `{"monthly_spend":"120","monthly_limit":"100"}`, []want{{"Monthly limit", "$0.00 of $100.00 left", 100}}},
		{"nested remaining", &UsageSpec{URL: "https://x.test", Limit: "data.limit", Remaining: "data.left"}, `{"data":{"limit":50,"left":"40"}}`, []want{{"Spending limit", "$40.00 of $50.00 left", 20}}},
		{"balance", &UsageSpec{URL: "https://x.test", Balance: "balance"}, `{"balance":"110.00"}`, []want{{"Balance", "$110.00", -1}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if got := r.Header.Get("Authorization"); got != "Bearer sk-test" {
					t.Errorf("Authorization = %q, want Bearer sk-test", got)
				}
				_, _ = io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			spec := *tc.spec
			spec.URL = srv.URL
			stats, err := spec.Fetch(context.Background(), "gw", "sk-test", nil)
			if err != nil {
				t.Fatalf("Fetch: %v", err)
			}
			if stats.Provider != "gw" || stats.UpdatedAt.IsZero() {
				t.Errorf("stats = %+v", stats)
			}
			if len(stats.Stats) != len(tc.want) {
				t.Fatalf("stats = %+v, want %d", stats.Stats, len(tc.want))
			}
			for i, w := range tc.want {
				s := stats.Stats[i]
				if s.Name != w.name || s.Detail != w.detail || s.Category != "balance" {
					t.Errorf("stat %d = %q %q %q, want %q %q balance", i, s.Name, s.Detail, s.Category, w.name, w.detail)
				}
				switch {
				case w.used < 0 && s.UsedPercent != nil:
					t.Errorf("stat %d has a meter (%v), want none", i, *s.UsedPercent)
				case w.used >= 0 && (s.UsedPercent == nil || *s.UsedPercent != w.used):
					t.Errorf("stat %d UsedPercent = %v, want %v", i, s.UsedPercent, w.used)
				}
			}
		})
	}
}

func TestUsageSpecErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/denied" {
			http.Error(w, `{"error":"Unauthorized"}`, http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"monthly_spend":"abc"}`)
	}))
	defer srv.Close()

	denied := UsageSpec{URL: srv.URL + "/denied", Spent: "monthly_spend"}
	if _, err := denied.Fetch(context.Background(), "gw", "k", nil); err == nil || !strings.Contains(err.Error(), "401") {
		t.Errorf("a 401 gave %v, want a 401 error", err)
	}
	// An answer carrying none of the amounts is an error, not an empty panel.
	empty := UsageSpec{URL: srv.URL, Spent: "monthly_spend"}
	if _, err := empty.Fetch(context.Background(), "gw", "k", nil); err == nil {
		t.Error("an answer with no usable amount gave no error")
	}
}

func TestUsageSpecValidate(t *testing.T) {
	for _, bad := range []UsageSpec{
		{URL: "http://x.test", Spent: "s"},
		{URL: "https://x.test"},
		{URL: "https://x.test", Limit: "l"},
		{URL: "https://x.test", Spent: "s", Period: "week"},
	} {
		if err := bad.Validate(); err == nil {
			t.Errorf("%+v validated", bad)
		}
	}
	for _, good := range []UsageSpec{
		{URL: "https://x.test", Spent: "s", Limit: "l", Period: "month"},
		{URL: "https://x.test", Limit: "l", Remaining: "r"},
		{URL: "https://x.test", Balance: "b"},
	} {
		if err := good.Validate(); err != nil {
			t.Errorf("%+v: %v", good, err)
		}
	}
}
