//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"strings"
	"testing"
)

type discoverOutcome struct {
	d   Discovery
	err error
}

// startDiscover runs Discover with options against a fake agent standing in
// for the spawned process.
func startDiscover(t *testing.T, spec AgentSpec, options map[string]string) (*fakeAgentPipes, <-chan discoverOutcome) {
	t.Helper()
	fa := newFakeAgent()
	fakeSpawn(t, fa)
	if spec.Command == nil {
		spec.Command = func() (Command, error) { return Command{Path: "agent"}, nil }
	}
	done := make(chan discoverOutcome, 1)
	go func() {
		d, err := Discover(context.Background(), spec, "/home", options)
		done <- discoverOutcome{d, err}
	}()
	return fa, done
}

// answerDiscoverHandshake plays initialize (with session/close and image
// support) and answers session/new with opts.
func answerDiscoverHandshake(t *testing.T, fa *fakeAgentPipes, opts []configOption) {
	t.Helper()
	initMsg := fa.readMsg(t)
	fa.writeResult(t, initMsg.ID, map[string]any{
		"protocolVersion": 1,
		"agentCapabilities": map[string]any{
			"promptCapabilities":  map[string]any{"image": true},
			"sessionCapabilities": map[string]any{"close": map[string]any{}},
		},
	})
	newMsg := fa.readMsg(t)
	fa.writeResult(t, newMsg.ID, newSessionResult{SessionID: "probe", ConfigOptions: opts})
}

// expectClose reads the next call, fails unless it is session/close, and
// answers it.
func expectClose(t *testing.T, fa *fakeAgentPipes) {
	t.Helper()
	m := fa.readMsg(t)
	if m.Method != "session/close" {
		t.Fatalf("call = %s, want session/close", m.Method)
	}
	fa.writeResult(t, m.ID, map[string]any{})
}

// TestDiscoverLearnsEveryModelsLevels: one probe session lists the models the
// agent offers and, by selecting each in turn, the reasoning levels each takes
// — then puts the agent's own model back and closes the session, so the probe
// leaves nothing changed behind it.
func TestDiscoverLearnsEveryModelsLevels(t *testing.T) {
	fa, done := startDiscover(t, AgentSpec{}, nil)
	model := func(cur string) configOption { return selectOption(t, "model", categoryModel, cur, "flash", "pro") }
	answerDiscoverHandshake(t, fa, []configOption{
		model("flash"),
		selectOption(t, "thought_level", categoryThoughtLevel, "high", "low", "high"),
	})

	expectSet(t, fa, "model", "pro", []configOption{
		model("pro"),
		selectOption(t, "thought_level", categoryThoughtLevel, "xhigh", "low", "high", "xhigh"),
	})
	expectSet(t, fa, "model", "flash", []configOption{
		model("flash"),
		selectOption(t, "thought_level", categoryThoughtLevel, "high", "low", "high"),
	})
	expectClose(t, fa)

	r := <-done
	if r.err != nil {
		t.Fatalf("Discover: %v", r.err)
	}
	if !r.d.Images || len(r.d.Models) != 2 || r.d.Rejected != nil {
		t.Fatalf("discovery = %+v", r.d)
	}
	flash, pro := r.d.Models[0], r.d.Models[1]
	if flash.Value != "flash" || strings.Join(flash.ThinkingLevels, ",") != "low,high" || flash.DefaultThinkingLevel != "high" {
		t.Fatalf("flash = %+v", flash)
	}
	if pro.Value != "pro" || pro.Name != "PRO" || strings.Join(pro.ThinkingLevels, ",") != "low,high,xhigh" || pro.DefaultThinkingLevel != "xhigh" {
		t.Fatalf("pro = %+v", pro)
	}
}

// TestDiscoverSetsOptionsBeforeReading: the options a probe is given are set
// as a turn sets them, model first, and the options it reports are the ones
// the agent offers after them — the reasoning levels of the model chosen, not
// of the one the session opened on. The session is then put back on the model
// it opened on.
func TestDiscoverSetsOptionsBeforeReading(t *testing.T) {
	fa, done := startDiscover(t, AgentSpec{}, map[string]string{"effort": "low", "model": "pro"})
	model := func(cur string) configOption { return selectOption(t, "model", categoryModel, cur, "flash", "pro") }
	answerDiscoverHandshake(t, fa, []configOption{
		model("flash"),
		selectOption(t, "effort", categoryThoughtLevel, "high", "low", "high"),
	})

	// "effort" sorts before "model", so this is the model-first order.
	expectSet(t, fa, "model", "pro", []configOption{
		model("pro"),
		selectOption(t, "effort", categoryThoughtLevel, "xhigh", "low", "xhigh"),
	})
	onPro := []configOption{model("pro"), selectOption(t, "effort", categoryThoughtLevel, "low", "low", "xhigh")}
	expectSet(t, fa, "effort", "low", onPro)
	// Stepping through the models: flash, then pro, then back to flash.
	expectSet(t, fa, "model", "flash", []configOption{
		model("flash"),
		selectOption(t, "effort", categoryThoughtLevel, "high", "low", "high"),
	})
	expectSet(t, fa, "model", "pro", onPro)
	expectSet(t, fa, "model", "flash", nil)
	expectClose(t, fa)

	r := <-done
	if r.err != nil {
		t.Fatalf("Discover: %v", r.err)
	}
	if len(r.d.Options) != 2 {
		t.Fatalf("options = %+v", r.d.Options)
	}
	m, effort := r.d.Options[0], r.d.Options[1]
	if m.ID != "model" || m.Current != "pro" || len(m.Values) != 2 {
		t.Fatalf("model option = %+v", m)
	}
	if effort.ID != "effort" || effort.Current != "low" || len(effort.Values) != 2 || effort.Values[1].Value != "xhigh" {
		t.Fatalf("effort option = %+v, want pro's levels with low selected", effort)
	}
}

// TestDiscoverReportsRejectedOption: an option the agent refuses ends the
// probe with the agent's message and the options as they stood — not an
// error — and nothing after it is sent.
func TestDiscoverReportsRejectedOption(t *testing.T) {
	fa, done := startDiscover(t, AgentSpec{}, map[string]string{"model": "nope", "zeta": "x"})
	answerDiscoverHandshake(t, fa, []configOption{selectOption(t, "model", categoryModel, "flash", "flash", "pro")})

	m := fa.readMsg(t)
	if m.Method != "session/set_config_option" {
		t.Fatalf("call = %s, want session/set_config_option", m.Method)
	}
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32602, Message: "unknown model nope"}})
	expectClose(t, fa)

	r := <-done
	if r.err != nil {
		t.Fatalf("Discover: %v", r.err)
	}
	if r.d.Rejected == nil || r.d.Rejected.ID != "model" || r.d.Rejected.Value != "nope" || r.d.Rejected.Message != "unknown model nope" {
		t.Fatalf("rejected = %+v", r.d.Rejected)
	}
	if len(r.d.Options) != 1 || r.d.Options[0].Current != "flash" || len(r.d.Models) != 0 {
		t.Fatalf("discovery = %+v", r.d)
	}
}

// TestDiscoverReportsAuthRequired: a probe of a signed-out agent says so, as
// the sign-in problem it is — and, being only a probe, never tells the
// provider its login lapsed: only a real turn is evidence enough to disable it.
func TestDiscoverReportsAuthRequired(t *testing.T) {
	lapsed := false
	fa, done := startDiscover(t, AgentSpec{AuthRequired: func() { lapsed = true }}, nil)
	initMsg := fa.readMsg(t)
	fa.writeResult(t, initMsg.ID, initializeResult{ProtocolVersion: 1})
	newMsg := fa.readMsg(t)
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: newMsg.ID, Error: &rpcError{Code: -32000, Message: "Authentication required"}})
	if r := <-done; r.err == nil || !IsAuthRequired(r.err) {
		t.Fatalf("err = %v, want an auth-required error", r.err)
	}
	if lapsed {
		t.Fatal("a probe told the provider its login lapsed")
	}
}
