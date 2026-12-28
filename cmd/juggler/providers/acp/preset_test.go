//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// TestPresetsOrder: an agent's configured options go out with its model option
// first, whatever id the agent gives it, and the rest sorted by id; a model
// chosen in the picker takes the model option's place.
func TestPresetsOrder(t *testing.T) {
	configured := map[string]string{"zz_model": "pro", "effort": "high", "mode": "plan"}
	withModel := []configOption{selectOption(t, "zz_model", categoryModel, "flash", "flash", "pro")}
	for _, tc := range []struct {
		name   string
		opts   []configOption
		picker bool
		want   []string
	}{
		{"model option leads", withModel, false, []string{"zz_model=pro", "effort=high", "mode=plan"}},
		{"picker model wins", withModel, true, []string{"effort=high", "mode=plan"}},
		{"no model option", nil, false, []string{"effort=high", "mode=plan", "zz_model=pro"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newSession(nil, "s")
			s.setOptions(tc.opts)
			var got []string
			for _, p := range s.presets(configured, tc.picker) {
				got = append(got, fmt.Sprintf("%s=%s", p.id, p.value))
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("presets = %v, want %v", got, tc.want)
			}
		})
	}
}

// TestApplyPresets: each preset is sent as configured and the agent's answer
// replaces the session's options, so the reasoning level the presets leave is
// the one a turn with none returns to; a refusal stops the run with the
// agent's own error.
func TestApplyPresets(t *testing.T) {
	start := []configOption{
		selectOption(t, "model", categoryModel, "flash", "flash", "pro"),
		selectOption(t, "effort", categoryThoughtLevel, "high", "low", "high"),
	}

	t.Run("sent in order", func(t *testing.T) {
		tr, fa := startTransport(t, newRecordingHandler())
		s := newSession(tr, "s9")
		s.setOptions(start)
		done := make(chan error, 1)
		go func() {
			done <- s.applyPresets(context.Background(), s.presets(map[string]string{"effort": "low", "model": "pro"}, false))
		}()
		expectSet(t, fa, "model", "pro", []configOption{
			selectOption(t, "model", categoryModel, "pro", "flash", "pro"),
			selectOption(t, "effort", categoryThoughtLevel, "high", "low", "high"),
		})
		expectSet(t, fa, "effort", "low", []configOption{
			selectOption(t, "model", categoryModel, "pro", "flash", "pro"),
			selectOption(t, "effort", categoryThoughtLevel, "low", "low", "high"),
		})
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if s.info().Model != "pro" || s.thoughtDefault != "low" {
			t.Fatalf("model %q, thought default %q; want the agent's answer adopted", s.info().Model, s.thoughtDefault)
		}
	})

	t.Run("refused", func(t *testing.T) {
		tr, fa := startTransport(t, newRecordingHandler())
		s := newSession(tr, "s9")
		s.setOptions(start)
		done := make(chan error, 1)
		go func() {
			done <- s.applyPresets(context.Background(), s.presets(map[string]string{"model": "ultra"}, false))
		}()
		m := fa.readMsg(t)
		fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32602, Message: "no model called ultra"}})
		err := <-done
		var re *rpcError
		if !errors.As(err, &re) || !strings.Contains(err.Error(), "model=ultra") {
			t.Fatalf("err = %v, want the agent's refusal, naming the option", err)
		}
	})
}

// TestTurnSetsTheAgentsConfiguredOptions: an agent's configured options reach
// the agent — a turn's session sets them after session/new and before its
// prompt — and a session the agent then refuses one for fails the turn.
func TestTurnSetsTheAgentsConfiguredOptions(t *testing.T) {
	spec := AgentSpec{Command: func() (Command, error) {
		return Command{Path: "agent", Options: map[string]string{"model": "pro"}}, nil
	}}
	opts := []configOption{selectOption(t, "model", categoryModel, "flash", "flash", "pro")}

	t.Run("set before the prompt", func(t *testing.T) {
		fa := newFakeAgent()
		fakeSpawn(t, fa)
		conv := newConversation(&Client{spec: spec, workingDir: t.TempDir()}, "c1")
		t.Cleanup(func() { _ = conv.Close() })
		res := submitAsync(conv, userReq("hello"), newChunkCollector().cb)
		answerInit(t, fa, map[string]any{})
		m := fa.readMsg(t)
		fa.writeResult(t, m.ID, newSessionResult{SessionID: "s", ConfigOptions: opts})
		expectSet(t, fa, "model", "pro", []configOption{selectOption(t, "model", categoryModel, "pro", "flash", "pro")})
		if m = fa.readMsg(t); m.Method != "session/prompt" {
			t.Fatalf("call = %s, want session/prompt", m.Method)
		}
		fa.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
		if r := waitResult(t, res); r.err != nil {
			t.Fatal(r.err)
		}
	})

	t.Run("refused", func(t *testing.T) {
		fa := newFakeAgent()
		fakeSpawn(t, fa)
		conv := newConversation(&Client{spec: spec, workingDir: t.TempDir()}, "c1")
		t.Cleanup(func() { _ = conv.Close() })
		res := submitAsync(conv, userReq("hello"), newChunkCollector().cb)
		answerInit(t, fa, map[string]any{})
		m := fa.readMsg(t)
		fa.writeResult(t, m.ID, newSessionResult{SessionID: "s", ConfigOptions: opts})
		m = fa.readMsg(t)
		fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32602, Message: "Unknown model ID: pro"}})
		if r := waitResult(t, res); r.err == nil || !strings.Contains(r.err.Error(), "Unknown model ID") {
			t.Fatalf("turn err = %v, want the agent's refusal", r.err)
		}
	})
}
