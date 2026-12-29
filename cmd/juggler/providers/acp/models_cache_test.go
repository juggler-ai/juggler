//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"os"
	"slices"
	"sync/atomic"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

func TestSplitModelID(t *testing.T) {
	for id, want := range map[string][2]string{
		"agy":                 {"agy", ""},
		"agy/gemini-pro":      {"agy", "gemini-pro"},
		"agy/google/gemini-3": {"agy", "google/gemini-3"},
		"":                    {"", ""},
	} {
		agent, model := parseModelID(id)
		if agent != want[0] || model != want[1] {
			t.Errorf("parseModelID(%q) = %q, %q; want %q, %q", id, agent, model, want[0], want[1])
		}
	}
}

// The picker lists, under each agent, the models it was last seen to offer,
// with their reasoning levels, and never runs an agent to learn them. An
// untrusted project agent lists only its name.
func TestListModelsWithInfoListsSavedModels(t *testing.T) {
	project := isolatedConfig(t)
	agy := AgentConfig{Command: "agy", Args: []string{"acp"}}
	writeTrustedProjectConfig(t, project, map[string]AgentConfig{"agy": agy})
	saveDiscovered(modelsKey(agy), Discovery{Models: []DiscoveredModel{
		{Choice: Choice{Value: "g-pro", Name: "Gemini Pro"}, ThinkingLevels: []string{"low", "high"}, DefaultThinkingLevel: "high"},
		{Choice: Choice{Value: "g-flash"}},
	}})

	c := &Client{workingDir: project, projectRoot: project}
	models, err := c.ListModelsWithInfo(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(models))
	for _, m := range models {
		ids = append(ids, m.ID)
	}
	if want := []string{"agy", "agy/g-pro", "agy/g-flash"}; !slices.Equal(ids, want) {
		t.Fatalf("ids = %v, want %v", ids, want)
	}
	if m := models[1]; m.DisplayName != "agy · Gemini Pro" || !slices.Equal(m.ThinkingLevels, []string{"low", "high"}) || m.DefaultThinkingLevel != "high" {
		t.Errorf("g-pro = %+v", m)
	}
	if m := models[2]; m.DisplayName != "agy · g-flash" || m.ThinkingLevels != nil {
		t.Errorf("g-flash = %+v", m)
	}

	// The same command line from a project that has not been trusted.
	other := t.TempDir()
	writeProjectConfig(t, other, map[string]AgentConfig{"agy": agy})
	c = &Client{workingDir: other, projectRoot: other}
	if models, _ = c.ListModelsWithInfo(context.Background()); len(models) != 1 {
		t.Errorf("an untrusted agent listed %+v, want its name only", models)
	}
}

// The settings form's "Load options" sends empty args and env, where the
// acp.json the form saves leaves them out. Both describe one command line, so
// the models Load options saves are the ones the saved agent lists.
func TestModelsKeyIgnoresEmptyArgsAndEnv(t *testing.T) {
	probed, err := coerceAgentConfig(map[string]any{
		"command": "agy", "args": []any{}, "env": map[string]any{}, "options": map[string]any{"model": "pro"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var saved AgentConfig
	if err := json.Unmarshal([]byte(`{"command":"agy","enabled":true}`), &saved); err != nil {
		t.Fatal(err)
	}
	if modelsKey(probed) != modelsKey(saved) {
		t.Fatalf("Load options saves under %s; the saved agent lists %s", modelsKey(probed), modelsKey(saved))
	}
}

// A session names every model but knows the levels of its own only; the
// others keep the levels saved before. The hook hears a change, and not a
// save that changes nothing.
func TestSaveSessionInfoKeepsOtherModelsLevels(t *testing.T) {
	isolatedConfig(t)
	var heard atomic.Int32
	SetModelsChangedHook(func() { heard.Add(1) })
	t.Cleanup(func() { SetModelsChangedHook(nil) })

	const key = "k"
	saveDiscovered(key, Discovery{Models: []DiscoveredModel{
		{Choice: Choice{Value: "a"}, ThinkingLevels: []string{"low", "high"}, DefaultThinkingLevel: "low"},
		{Choice: Choice{Value: "b"}, ThinkingLevels: []string{"high"}, DefaultThinkingLevel: "high"},
	}})
	info := SessionInfo{
		Models: []Choice{{Value: "b"}, {Value: "a"}, {Value: "c", Name: "New"}},
		Model:  "b", ThinkingLevels: []string{"medium"}, DefaultThinkingLevel: "medium",
	}
	saveSessionInfo(key, info)
	want := []savedModel{
		{Value: "b", ThinkingLevels: []string{"medium"}, DefaultThinkingLevel: "medium"},
		{Value: "a", ThinkingLevels: []string{"low", "high"}, DefaultThinkingLevel: "low"},
		{Value: "c", Name: "New"},
	}
	if got := savedModels(key); !slices.EqualFunc(got, want, func(x, y savedModel) bool {
		return x.Value == y.Value && x.Name == y.Name && slices.Equal(x.ThinkingLevels, y.ThinkingLevels) && x.DefaultThinkingLevel == y.DefaultThinkingLevel
	}) {
		t.Fatalf("saved = %+v, want %+v", got, want)
	}
	if n := heard.Load(); n != 2 {
		t.Fatalf("hook heard %d changes, want 2", n)
	}
	saveSessionInfo(key, info)
	if n := heard.Load(); n != 2 {
		t.Fatalf("a save that changed nothing reached the hook (%d)", n)
	}
}

// A conversation switched to another of its agent's models carries on in the
// same session, which selects the model before the next prompt; it cannot
// switch to another agent, or back to an agent's own name.
func TestSwitchModelSelectsInTheLiveSession(t *testing.T) {
	project := isolatedConfig(t)
	writeTrustedProjectConfig(t, project, map[string]AgentConfig{"agy": {Command: os.Args[0]}})
	p, err := NewClient(provider.Config{Model: "agy/flash", ProjectPath: project})
	if err != nil {
		t.Fatal(err)
	}
	fa := newFakeAgent()
	fakeSpawn(t, fa)
	conv := newConversation(p.(*Client), "c1")
	t.Cleanup(func() { _ = conv.Close() })

	res := submitAsync(conv, userReq("one"), newChunkCollector().cb)
	answerInit(t, fa, map[string]any{})
	m := fa.readMsg(t)
	fa.writeResult(t, m.ID, newSessionResult{SessionID: "s", ConfigOptions: []configOption{
		selectOption(t, "model", categoryModel, "flash", "flash", "pro"),
	}})
	if m = fa.readMsg(t); m.Method != "session/prompt" {
		t.Fatalf("call = %s, want the first prompt", m.Method)
	}
	fa.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
	if r := waitResult(t, res); r.err != nil {
		t.Fatal(r.err)
	}

	for _, refused := range []string{"other/pro", "agy"} {
		if conv.SwitchModel(refused) {
			t.Errorf("switched to %q", refused)
		}
	}
	if !conv.SwitchModel("agy/pro") {
		t.Fatal("refused another of the agent's models")
	}
	res = submitAsync(conv, userReq("two"), newChunkCollector().cb)
	expectSet(t, fa, "model", "pro", []configOption{selectOption(t, "model", categoryModel, "pro", "flash", "pro")})
	if m = fa.readMsg(t); m.Method != "session/prompt" {
		t.Fatalf("call = %s, want the second prompt in the same session", m.Method)
	}
	fa.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
	if r := waitResult(t, res); r.err != nil {
		t.Fatal(r.err)
	}
}

// A model chosen in the picker ("<agent>/<model>") is the one the session
// runs, even where the agent's configured options name another; and the
// models the session offers are saved for the picker.
func TestPickerModelWinsAndSessionSavesModels(t *testing.T) {
	project := isolatedConfig(t)
	agy := AgentConfig{Command: os.Args[0], Options: map[string]string{"model": "flash"}}
	writeTrustedProjectConfig(t, project, map[string]AgentConfig{"agy": agy})
	p, err := NewClient(provider.Config{Model: "agy/pro", ProjectPath: project})
	if err != nil {
		t.Fatal(err)
	}

	fa := newFakeAgent()
	fakeSpawn(t, fa)
	conv := newConversation(p.(*Client), "c1")
	t.Cleanup(func() { _ = conv.Close() })
	res := submitAsync(conv, userReq("hello"), newChunkCollector().cb)
	answerInit(t, fa, map[string]any{})
	m := fa.readMsg(t)
	fa.writeResult(t, m.ID, newSessionResult{SessionID: "s", ConfigOptions: []configOption{
		selectOption(t, "model", categoryModel, "flash", "flash", "pro"),
	}})
	expectSet(t, fa, "model", "pro", []configOption{selectOption(t, "model", categoryModel, "pro", "flash", "pro")})
	if m = fa.readMsg(t); m.Method != "session/prompt" {
		t.Fatalf("call = %s %s, want session/prompt: the configured model overrode the picker's", m.Method, m.Params)
	}
	fa.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
	if r := waitResult(t, res); r.err != nil {
		t.Fatal(r.err)
	}

	got := savedModels(modelsKey(agy))
	if len(got) != 2 || got[0].Value != "flash" || got[1].Value != "pro" {
		t.Fatalf("saved models = %+v, want flash and pro", got)
	}
}
