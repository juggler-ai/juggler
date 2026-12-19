//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

func TestDiscoverCapabilities(t *testing.T) {
	cases := []struct {
		name       string
		row        string
		wantImages bool
		wantLevels []string
	}{
		{"requesty", `{"id":"vertex/claude","supports_vision":true,"supports_reasoning":true,"reasoning":{"supported_efforts":["low","medium","high"]}}`, true, []string{"low", "medium", "high"}},
		{"openrouter shape", `{"id":"anthropic/claude","architecture":{"input_modalities":["text","image","file"]}}`, true, nil},
		{"text only", `{"id":"m","supports_vision":false,"architecture":{"input_modalities":["text"]}}`, false, nil},
		// A flag that names no levels yields none: a guessed level is a 400.
		{"bare reasoning flag", `{"id":"m","supports_reasoning":true}`, false, nil},
		{"bare row", `{"id":"m","object":"model"}`, false, nil},
		{"not json", `nope`, false, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := DiscoverCapabilities(tc.row)
			if images := slices.Contains(got.InputModalities, "image"); images != tc.wantImages {
				t.Errorf("images = %v, want %v (%v)", images, tc.wantImages, got.InputModalities)
			}
			if !slices.Equal(got.ThinkingLevels, tc.wantLevels) {
				t.Errorf("levels = %v, want %v", got.ThinkingLevels, tc.wantLevels)
			}
		})
	}
}

// gatewayServer stands in for a gateway: a model list whose rows carry
// capabilities, an extra list holding one new model and one already listed, a
// broken extra list, and a chat endpoint that records each request body.
func gatewayServer(t *testing.T, bodies *[]map[string]any) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/models":
			_, _ = io.WriteString(w, `{"object":"list","data":[
				{"id":"vendor/reasoner","object":"model","context_window":200000,"max_output_tokens":64000,"supports_vision":true,"reasoning":{"supported_efforts":["low","high"]}},
				{"id":"vendor/plain","object":"model","context_window":100000}]}`)
		case "/models/managed":
			_, _ = io.WriteString(w, `{"data":[
				{"id":"policy/auto","context_window":128000,"supports_vision":true},
				{"id":"vendor/plain","context_window":1}]}`)
		case "/models/broken":
			http.Error(w, "nope", http.StatusInternalServerError)
		case "/chat/completions":
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			if err := json.Unmarshal(raw, &body); err != nil {
				t.Errorf("decode request body: %v", err)
			}
			*bodies = append(*bodies, body)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, sseBody(`{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func initGateway(t *testing.T, name, model string) *openAICompatClient {
	t.Helper()
	p, err := provider.InitializeProvider(name, provider.Config{APIKey: "test", Model: model})
	if err != nil {
		t.Fatalf("InitializeProvider: %v", err)
	}
	c, ok := provider.As[*openAICompatClient](p)
	if !ok {
		t.Fatalf("provider is %T, want *openAICompatClient", p)
	}
	return c
}

// A level the model list advertises is a level the request sends. The listing
// runs on one client and the turn on another, as in the server, and the
// descriptor has no ThinkingSpecFn: the levels exist only in the listing.
// Before discoveredModels, such a provider showed a reasoning picker whose
// choice never reached the wire, and nothing reported it.
func TestListedThinkingLevelIsSent(t *testing.T) {
	var bodies []map[string]any
	srv := gatewayServer(t, &bodies)
	name := "openaibase-discovered-" + t.Name()
	Register(Descriptor{Name: name, BaseURL: srv.URL})

	models, err := initGateway(t, name, "placeholder").ListModelsWithInfo(context.Background())
	if err != nil {
		t.Fatalf("ListModelsWithInfo: %v", err)
	}
	byID := map[string]provider.ModelInfo{}
	for _, m := range models {
		byID[m.ID] = m
	}
	reasoner := byID["vendor/reasoner"]
	if !slices.Equal(reasoner.ThinkingLevels, []string{"low", "high"}) || !slices.Contains(reasoner.InputModalities, "image") {
		t.Fatalf("vendor/reasoner listed as %+v", reasoner)
	}

	send := func(model, level string) map[string]any {
		t.Helper()
		before := len(bodies)
		c := initGateway(t, name, model)
		if _, err := c.streamMessage(context.Background(), provider.MessageRequest{
			Messages:      []provider.Message{{Type: "user", Content: "hi"}},
			ThinkingLevel: level,
		}, func(provider.StreamChunk) (*provider.ToolResult, error) { return nil, nil }); err != nil {
			t.Fatalf("streamMessage: %v", err)
		}
		if len(bodies) != before+1 {
			t.Fatalf("expected one chat request, got %d", len(bodies)-before)
		}
		return bodies[len(bodies)-1]
	}
	if got, _ := send("vendor/reasoner", "high")["reasoning_effort"].(string); got != "high" {
		t.Errorf("reasoning_effort = %q, want the listed level high", got)
	}
	if got, ok := send("vendor/reasoner", "xhigh")["reasoning_effort"]; ok {
		t.Errorf("reasoning_effort = %v for a level the listing never advertised", got)
	}
	if got, ok := send("vendor/plain", "high")["reasoning_effort"]; ok {
		t.Errorf("reasoning_effort = %v for a model that listed no levels", got)
	}
}

// Extra model lists add only what the main list lacks, and one that fails
// costs its own models, never the listing.
func TestExtraModelPaths(t *testing.T) {
	var bodies []map[string]any
	srv := gatewayServer(t, &bodies)
	name := "openaibase-extra-" + t.Name()
	Register(Descriptor{Name: name, BaseURL: srv.URL, ExtraModelPaths: []string{"/models/broken", "/models/managed"}})

	models, err := initGateway(t, name, "placeholder").ListModelsWithInfo(context.Background())
	if err != nil {
		t.Fatalf("ListModelsWithInfo: %v", err)
	}
	var ids []string
	for _, m := range models {
		ids = append(ids, m.ID)
		if m.ID == "vendor/plain" && m.ContextWindow != 100000 {
			t.Errorf("vendor/plain window = %d; the extra list's duplicate replaced the main list's row", m.ContextWindow)
		}
		if m.ID == "policy/auto" && (m.ContextWindow != 128000 || !slices.Contains(m.InputModalities, "image")) {
			t.Errorf("policy/auto listed as %+v", m)
		}
	}
	if want := []string{"vendor/reasoner", "vendor/plain", "policy/auto"}; !slices.Equal(ids, want) {
		t.Errorf("listed %v, want %v", ids, want)
	}
}
