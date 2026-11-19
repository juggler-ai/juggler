//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"errors"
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
