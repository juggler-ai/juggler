//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestApplyOptionsSetsEachInIDOrder(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	s := newSession(tr, "sess-42")

	errCh := make(chan error, 1)
	go func() {
		errCh <- s.applyOptions(context.Background(), map[string]string{
			"thought_level": "low",
			"model":         "big-model",
		})
	}()

	want := []setConfigOptionParams{
		{SessionID: "sess-42", ConfigID: "model", Value: "big-model"},
		{SessionID: "sess-42", ConfigID: "thought_level", Value: "low"},
	}
	for _, w := range want {
		m := fa.readMsg(t)
		if m.Method != "session/set_config_option" {
			t.Fatalf("call = %q, want session/set_config_option", m.Method)
		}
		var got setConfigOptionParams
		if err := json.Unmarshal(m.Params, &got); err != nil {
			t.Fatalf("decode set_config_option params: %v", err)
		}
		if got != w {
			t.Fatalf("set_config_option params = %+v, want %+v", got, w)
		}
		fa.writeResult(t, m.ID, configOptionsResult{ConfigOptions: []configOption{
			selectOption(t, w.ConfigID, "", w.Value, w.Value),
		}})
	}

	if err := <-errCh; err != nil {
		t.Fatalf("applyOptions error: %v", err)
	}
	if _, ok := findOption(s.options(), "thought_level"); !ok {
		t.Fatalf("the agent's reply should replace the session's options, got %+v", s.options())
	}
}

func TestApplyOptionsFailsOnRejectedOption(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	s := newSession(tr, "sess-42")

	errCh := make(chan error, 1)
	go func() {
		errCh <- s.applyOptions(context.Background(), map[string]string{"model": "no-such-model"})
	}()

	m := fa.readMsg(t)
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32602, Message: "Unknown model ID: no-such-model"}})

	err := <-errCh
	var re *rpcError
	if !errors.As(err, &re) || re.Code != -32602 {
		t.Fatalf("error = %v, want the agent's -32602", err)
	}
	if !strings.Contains(err.Error(), `model="no-such-model"`) || !strings.Contains(err.Error(), "Unknown model ID") {
		t.Fatalf("error %q should name the option and carry the agent's message", err)
	}
}

// TestApplyOptionsSetsTheModelFirst: the levels an agent offers depend on its
// model, so the model is set before the options that follow it.
func TestApplyOptionsSetsTheModelFirst(t *testing.T) {
	tr, _ := startTransport(t, newRecordingHandler())
	s := newSession(tr, "s1")
	s.setOptions([]configOption{selectOption(t, "zmodel", categoryModel, "a", "a", "b")})

	got := s.optionOrder(map[string]string{"alpha": "1", "zmodel": "b", "mid": "2"})
	if want := []string{"zmodel", "alpha", "mid"}; !slices.Equal(got, want) {
		t.Fatalf("order = %v, want %v", got, want)
	}
}

// TestSelectModelKeepsEachModelsReasoningDefault: a turn on another model
// switches the session's model, and a turn with no level of its own returns to
// what the agent chose for the model it is on, not to the first model's.
func TestSelectModelKeepsEachModelsReasoningDefault(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	s := newSession(tr, "s1")
	s.setOptions([]configOption{
		selectOption(t, "model", categoryModel, "flash", "flash", "opus"),
		selectOption(t, "effort", categoryThoughtLevel, "high", "low", "high"),
	})
	s.modelDefault, s.thoughtDefault = "flash", "high"

	// switchTo runs selectModel(ask) and answers the agent's call, which must
	// select want, as the agent does: with that model and its own level.
	switchTo := func(ask, want, effort string) chan error {
		out := make(chan error, 1)
		go func() { out <- s.selectModel(context.Background(), ask) }()
		m := fa.readMsg(t)
		var got setConfigOptionParams
		if err := json.Unmarshal(m.Params, &got); err != nil || got.ConfigID != "model" || got.Value != want {
			t.Fatalf("call = %s %s, want model=%s", m.Method, m.Params, want)
		}
		fa.writeResult(t, m.ID, configOptionsResult{ConfigOptions: []configOption{
			selectOption(t, "model", categoryModel, want, "flash", "opus"),
			selectOption(t, "effort", categoryThoughtLevel, effort, "low", "medium", "high"),
		}})
		return out
	}

	if err := <-switchTo("opus", "opus", "medium"); err != nil {
		t.Fatalf("select opus: %v", err)
	}
	if s.thoughtDefault != "medium" {
		t.Fatalf("thoughtDefault on opus = %q, want the agent's own choice, medium", s.thoughtDefault)
	}

	// No model of its own: back to the one the session started on, and to the
	// level that model had.
	if err := <-switchTo("", "flash", "low"); err != nil {
		t.Fatalf("select the default model: %v", err)
	}
	if s.thoughtDefault != "high" {
		t.Fatalf("thoughtDefault on flash = %q, want high", s.thoughtDefault)
	}
}

func TestSelectModelRejectsAModelTheAgentDoesNotOffer(t *testing.T) {
	tr, _ := startTransport(t, newRecordingHandler())
	s := newSession(tr, "s1")
	s.setOptions([]configOption{selectOption(t, "model", categoryModel, "flash", "flash")})

	err := s.selectModel(context.Background(), "gone")
	if err == nil || !strings.Contains(err.Error(), `"gone"`) {
		t.Fatalf("error = %v, want one naming the model", err)
	}
}
