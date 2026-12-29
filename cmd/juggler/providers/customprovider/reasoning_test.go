//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package customprovider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/userpaths/userpathstest"
)

// chatServer answers every Chat Completions request with one short streamed
// reply, handing each request body to the test.
func chatServer(t *testing.T) (*httptest.Server, chan map[string]any) {
	t.Helper()
	bodies := make(chan map[string]any, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		bodies <- body
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: "+`{"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`+"\n\ndata: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	return srv, bodies
}

// submitTurn sends one turn at level through endpoint id, with an earlier
// assistant message in the history, and returns the request body.
func submitTurn(t *testing.T, id, level string, bodies chan map[string]any) map[string]any {
	t.Helper()
	p, err := provider.InitializeProvider(RegisteredName(id), provider.Config{
		Model:             "proxied-model",
		ModelCapabilities: provider.ModelCapabilities{ContextWindowTokens: 128000, MaxOutputTokens: 4096},
	})
	if err != nil {
		t.Fatalf("InitializeProvider: %v", err)
	}
	conv, err := provider.OpenConversation(context.Background(), p, "conv")
	if err != nil {
		t.Fatalf("OpenConversation: %v", err)
	}
	defer func() { _ = conv.Close() }()
	if _, err := conv.Submit(context.Background(), provider.MessageRequest{
		Messages: []provider.Message{
			{Type: "user", Content: "first"},
			{Type: "assistant", Content: "answered"},
			{Type: "user", Content: "second"},
		},
		ThinkingLevel: level,
	}, func(provider.StreamChunk) (*provider.ToolResult, error) { return nil, nil }); err != nil {
		t.Fatalf("Submit: %v", err)
	}
	return <-bodies
}

func assistantMessage(t *testing.T, body map[string]any) map[string]any {
	t.Helper()
	msgs, _ := body["messages"].([]any)
	for _, m := range msgs {
		if mm, ok := m.(map[string]any); ok && mm["role"] == "assistant" {
			return mm
		}
	}
	t.Fatalf("no assistant message in %v", body["messages"])
	return nil
}

// TestEndpointSendsTheReasoningLevelsItDeclares: a proxy or router whose model
// list says nothing about reasoning still takes reasoning_effort when the
// endpoint declares its levels, and a level outside them is not sent. Without
// the declaration, nothing is sent — the endpoint's divergences are unknown.
func TestEndpointSendsTheReasoningLevelsItDeclares(t *testing.T) {
	userpathstest.Isolate(t)
	srv, bodies := chatServer(t)
	syncInstances(t, map[string]Instance{
		"declared": {BaseURL: srv.URL + "/v1", ReasoningLevels: []string{"low", "high"}},
		"plain":    {BaseURL: srv.URL + "/v1"},
	})

	if got := submitTurn(t, "declared", "high", bodies)["reasoning_effort"]; got != "high" {
		t.Errorf("declared level: reasoning_effort = %v, want high", got)
	}
	if got, ok := submitTurn(t, "declared", "max", bodies)["reasoning_effort"]; ok {
		t.Errorf("undeclared level: reasoning_effort = %v, want it omitted", got)
	}
	if got, ok := submitTurn(t, "plain", "high", bodies)["reasoning_effort"]; ok {
		t.Errorf("no declaration: reasoning_effort = %v, want it omitted", got)
	}

	info, _ := provider.GetProviderInfo(RegisteredName("declared"))
	if info.ThinkingLevels == nil || !slices.Equal(info.ThinkingLevels("proxied-model"), []string{"low", "high"}) {
		t.Errorf("the picker is not offered the declared levels")
	}
}

// TestEndpointReplaysReasoningAsDeclared: an endpoint relaying a model that
// requires its reasoning back (DeepSeek's thinking mode 400s without it)
// declares the field, and every earlier assistant message carries it.
func TestEndpointReplaysReasoningAsDeclared(t *testing.T) {
	userpathstest.Isolate(t)
	srv, bodies := chatServer(t)
	syncInstances(t, map[string]Instance{
		"replay": {BaseURL: srv.URL + "/v1", ReasoningReplay: &ReasoningReplay{Field: "reasoning_content", Required: true}},
		"plain":  {BaseURL: srv.URL + "/v1"},
	})

	if got, ok := assistantMessage(t, submitTurn(t, "replay", "", bodies))["reasoning_content"]; !ok || got != "" {
		t.Errorf("declared replay: reasoning_content = %v (present %v), want the empty placeholder", got, ok)
	}
	if got, ok := assistantMessage(t, submitTurn(t, "plain", "", bodies))["reasoning_content"]; ok {
		t.Errorf("no declaration: reasoning_content = %v, want it absent", got)
	}
}

// TestReasoningSettingsSurviveTheAccountsFile: the declarations are kept
// through prepareSettings and read back from accounts.json, so a hand-written
// account and one saved through the UI behave alike.
func TestReasoningSettingsSurviveTheAccountsFile(t *testing.T) {
	settings, err := prepareSettings(map[string]any{
		"baseURL":         "https://router.test/v1",
		"reasoningLevels": []any{"low", "high"},
		"reasoningReplay": map[string]any{"field": "reasoning_content", "required": true, "placeholder": " "},
	})
	if err != nil {
		t.Fatalf("prepareSettings: %v", err)
	}
	raw, _ := json.Marshal(settings)
	var roundTripped map[string]any
	_ = json.Unmarshal(raw, &roundTripped)
	inst := instanceFromEntry(core.AccountEntry{Settings: roundTripped})
	if !slices.Equal(inst.ReasoningLevels, []string{"low", "high"}) {
		t.Errorf("ReasoningLevels = %v", inst.ReasoningLevels)
	}
	if inst.ReasoningReplay == nil || *inst.ReasoningReplay != (ReasoningReplay{Field: "reasoning_content", Required: true, Placeholder: " "}) {
		t.Errorf("ReasoningReplay = %+v", inst.ReasoningReplay)
	}

	if _, err := prepareSettings(map[string]any{"baseURL": "https://router.test/v1", "reasoningLevels": []any{"low", ""}}); err == nil {
		t.Error("an empty reasoning level was accepted")
	}
	if _, err := prepareSettings(map[string]any{"baseURL": "https://router.test/v1", "reasoningReplay": map[string]any{"required": true}}); err == nil {
		t.Error("a replay with no field was accepted")
	}
}
