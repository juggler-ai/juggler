//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package straitly

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

func listFrom(t *testing.T, body string) map[string]provider.ModelInfo {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models" {
			t.Errorf("listModels fetched %s, want /models", r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer key" {
			t.Errorf("Authorization = %q, want the bearer key", got)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()

	orig := baseURL
	baseURL = srv.URL
	defer func() { baseURL = orig }()

	infos, err := listModels(context.Background(), "key", nil)
	if err != nil {
		t.Fatalf("listModels: %v", err)
	}
	byID := map[string]provider.ModelInfo{}
	for _, info := range infos {
		byID[info.ID] = info
	}
	return byID
}

// TestListModelsReadsLimitsAndModalities pins what a /v1/models row turns into.
// The first two rows are trimmed copies of real Straitly entries.
func TestListModelsReadsLimitsAndModalities(t *testing.T) {
	byID := listFrom(t, `{"object":"list","data":[
		{"id":"claude-sonnet-5-5","name":"Claude Sonnet 5.5","context_length":1000000,
		 "architecture":{"modality":"text+image->text","input_modalities":["text","image"],"output_modalities":["text"]},
		 "top_provider":{"context_length":1000000,"max_completion_tokens":32768}},
		{"id":"deepseek/deepseek-v4-1-flash","name":"DeepSeek V4.1 Flash","context_length":1048576,
		 "architecture":{"input_modalities":["text","image"]},
		 "top_provider":{"context_length":1048576,"max_completion_tokens":393216}},
		{"id":"text-only","context_length":128000,"architecture":{"input_modalities":["text","file"]},
		 "top_provider":{"max_completion_tokens":16384}}
	]}`)

	sonnet := byID["claude-sonnet-5-5"]
	if sonnet.ContextWindow != 1000000 || sonnet.MaxOutputTokens != 32768 || sonnet.MaxOutputDerived {
		t.Errorf("claude-sonnet-5-5 = (%d, %d, derived %v), want (1000000, 32768, false)",
			sonnet.ContextWindow, sonnet.MaxOutputTokens, sonnet.MaxOutputDerived)
	}
	if !slices.Equal(sonnet.InputModalities, []string{"text", "image"}) {
		t.Errorf("claude-sonnet-5-5 InputModalities = %v, want [text image]", sonnet.InputModalities)
	}
	if sonnet.DisplayName != "Claude Sonnet 5.5" || !sonnet.FromAPI {
		t.Errorf("claude-sonnet-5-5 DisplayName = %q FromAPI = %v", sonnet.DisplayName, sonnet.FromAPI)
	}
	if got := byID["deepseek/deepseek-v4-1-flash"]; got.ContextWindow != 1048576 || got.MaxOutputTokens != 393216 {
		t.Errorf("deepseek/deepseek-v4-1-flash = (%d, %d), want (1048576, 393216)", got.ContextWindow, got.MaxOutputTokens)
	}
	if got := byID["text-only"]; got.InputModalities != nil || got.MaxOutputTokens != 16384 {
		t.Errorf("text-only = (%v, %d), want (nil, 16384)", got.InputModalities, got.MaxOutputTokens)
	}
}

// TestListModelsClampsOutputCapAtOrAboveWindow: a cap that leaves no input
// room, or no cap at all, becomes the reserve derived from the window.
func TestListModelsClampsOutputCapAtOrAboveWindow(t *testing.T) {
	byID := listFrom(t, `{"data":[
		{"id":"cap-equals-window","context_length":128000,"top_provider":{"max_completion_tokens":128000}},
		{"id":"no-cap-reported","context_length":128000,"top_provider":{}},
		{"id":"served-smaller","context_length":200000,"top_provider":{"context_length":128000,"max_completion_tokens":16384}}
	]}`)

	// A 128000 window derives a 20000 reserve (provider.ContextSafetyReserve).
	const derivedReserve = 20000
	for _, id := range []string{"cap-equals-window", "no-cap-reported"} {
		if got := byID[id]; got.MaxOutputTokens != derivedReserve || !got.MaxOutputDerived {
			t.Errorf("%s MaxOutputTokens = %d (derived %v), want the derived reserve %d",
				id, got.MaxOutputTokens, got.MaxOutputDerived, derivedReserve)
		}
	}
	if got := byID["served-smaller"]; got.ContextWindow != 128000 {
		t.Errorf("served-smaller ContextWindow = %d, want the serving endpoint's 128000", got.ContextWindow)
	}
}

func TestListModelsReportsHTTPFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":{"message":"invalid key"}}`, http.StatusUnauthorized)
	}))
	defer srv.Close()
	orig := baseURL
	baseURL = srv.URL
	defer func() { baseURL = orig }()

	if _, err := listModels(context.Background(), "bad", nil); err == nil {
		t.Fatal("listModels succeeded on a 401")
	}
}
