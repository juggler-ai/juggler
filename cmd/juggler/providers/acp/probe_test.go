//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// agyOptions is the configOptions list a real agent (agy acp) answered
// session/new with, trimmed to two values per option.
const agyOptions = `[
  {"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "flash",
   "options": [{"value": "flash", "name": "Flash"}, {"value": "opus", "name": "Opus"}]},
  {"id": "thought_level", "name": "Thinking Level", "category": "thought_level", "type": "select", "currentValue": "high",
   "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}]}
]`

// optsAfterOpus is the list after model=opus: that model offers no thinking level.
const optsAfterOpus = `[
  {"id": "model", "name": "Model", "type": "select", "currentValue": "opus",
   "options": [{"value": "flash", "name": "Flash"}, {"value": "opus", "name": "Opus"}]}
]`

type probeOutcome struct {
	res probeResult
	err error
}

// startProbe runs probeAgent over a fake agent and reports whether the
// transport killed the agent.
func startProbe(t *testing.T, options map[string]string) (*fakeAgentPipes, <-chan probeOutcome, *atomic.Bool) {
	t.Helper()
	fa := newFakeAgent()
	killed := &atomic.Bool{}
	tr := newTransport(fa.clientStdin, fa.clientStdout, func() { killed.Store(true) }, nil)
	tr.start(&probeHandler{tr: tr})
	t.Cleanup(func() {
		tr.close()
		fa.stop()
	})
	out := make(chan probeOutcome, 1)
	go func() {
		res, err := probeAgent(context.Background(), tr, "/tmp/work", options)
		out <- probeOutcome{res, err}
	}()
	return fa, out, killed
}

// answerProbeHandshake plays initialize + session/new, answering the latter
// with the given raw session/new result.
func answerProbeHandshake(t *testing.T, fa *fakeAgentPipes, newResult string) {
	t.Helper()
	initMsg := fa.readMsg(t)
	if initMsg.Method != "initialize" {
		t.Fatalf("first call = %q, want initialize", initMsg.Method)
	}
	fa.writeResult(t, initMsg.ID, initializeResult{ProtocolVersion: acpProtocolVersion})
	newMsg := fa.readMsg(t)
	if newMsg.Method != "session/new" {
		t.Fatalf("second call = %q, want session/new", newMsg.Method)
	}
	var np newSessionParams
	if err := json.Unmarshal(newMsg.Params, &np); err != nil || np.Cwd != "/tmp/work" {
		t.Fatalf("session/new params = %s, want cwd /tmp/work", newMsg.Params)
	}
	fa.writeResult(t, newMsg.ID, json.RawMessage(newResult))
}

// expectSetOption reads the next call and checks it sets id to value.
func expectSetOption(t *testing.T, fa *fakeAgentPipes, id, value string) rpcMessage {
	t.Helper()
	m := fa.readMsg(t)
	if m.Method != "session/set_config_option" {
		t.Fatalf("call = %q, want session/set_config_option", m.Method)
	}
	var got setConfigOptionParams
	if err := json.Unmarshal(m.Params, &got); err != nil {
		t.Fatalf("decode set_config_option params: %v", err)
	}
	if want := (setConfigOptionParams{SessionID: "s1", ConfigID: id, Value: value}); got != want {
		t.Fatalf("set_config_option params = %+v, want %+v", got, want)
	}
	return m
}

func waitProbe(t *testing.T, out <-chan probeOutcome) probeOutcome {
	t.Helper()
	select {
	case o := <-out:
		return o
	case <-time.After(2 * time.Second):
		t.Fatal("probe did not return")
		return probeOutcome{}
	}
}

// optionIDs lists each option as id=currentValue[values...].
func optionIDs(opts []probedOption) string {
	parts := make([]string, 0, len(opts))
	for _, o := range opts {
		values := make([]string, 0, len(o.Options))
		for _, v := range o.Options {
			values = append(values, v.Value)
		}
		parts = append(parts, o.ID+"="+o.CurrentValue+"["+strings.Join(values, ",")+"]")
	}
	return strings.Join(parts, " ")
}

func TestProbeReturnsSessionNewOptions(t *testing.T) {
	fa, out, killed := startProbe(t, nil)
	answerProbeHandshake(t, fa, `{"sessionId": "s1", "configOptions": `+agyOptions+`}`)

	o := waitProbe(t, out)
	if o.err != nil {
		t.Fatalf("probe error: %v", o.err)
	}
	if got, want := optionIDs(o.res.Options), "model=flash[flash,opus] thought_level=high[low,high]"; got != want {
		t.Fatalf("options = %s, want %s", got, want)
	}
	if o.res.Options[0].Name != "Model" || o.res.Options[0].Options[1].Name != "Opus" {
		t.Fatalf("names lost: %+v", o.res.Options[0])
	}
	if o.res.Rejected != nil {
		t.Fatalf("rejected = %+v, want none", o.res.Rejected)
	}
	if !killed.Load() {
		t.Fatal("agent not torn down")
	}
}

func TestProbeReturnsListAfterAppliedOptions(t *testing.T) {
	fa, out, killed := startProbe(t, map[string]string{"model": "opus"})
	answerProbeHandshake(t, fa, `{"sessionId": "s1", "configOptions": `+agyOptions+`}`)
	m := expectSetOption(t, fa, "model", "opus")
	// A notification between call and reply must not disturb the probe.
	fa.writeNotification(t, "session/update", map[string]any{"sessionId": "s1", "update": map[string]any{"sessionUpdate": "config_option_update"}})
	fa.writeResult(t, m.ID, json.RawMessage(`{"configOptions": `+optsAfterOpus+`}`))

	o := waitProbe(t, out)
	if o.err != nil {
		t.Fatalf("probe error: %v", o.err)
	}
	if got, want := optionIDs(o.res.Options), "model=opus[flash,opus]"; got != want {
		t.Fatalf("options = %s, want %s", got, want)
	}
	if !killed.Load() {
		t.Fatal("agent not torn down")
	}
}

func TestProbeRejectedOptionReturnsListAndRejection(t *testing.T) {
	fa, out, killed := startProbe(t, map[string]string{"model": "opus", "thought_level": "high", "zz": "never-sent"})
	answerProbeHandshake(t, fa, `{"sessionId": "s1", "configOptions": `+agyOptions+`}`)
	m := expectSetOption(t, fa, "model", "opus")
	fa.writeResult(t, m.ID, json.RawMessage(`{"configOptions": `+optsAfterOpus+`}`))
	m = expectSetOption(t, fa, "thought_level", "high")
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32602, Message: `Thinking level "high" is not offered`}})

	o := waitProbe(t, out)
	if o.err != nil {
		t.Fatalf("a rejection is a result, not an error: %v", o.err)
	}
	want := rejectedOption{ID: "thought_level", Value: "high", Message: `Thinking level "high" is not offered`}
	if o.res.Rejected == nil || *o.res.Rejected != want {
		t.Fatalf("rejected = %+v, want %+v", o.res.Rejected, want)
	}
	if got, want := optionIDs(o.res.Options), "model=opus[flash,opus]"; got != want {
		t.Fatalf("options = %s, want the list before the rejection, %s", got, want)
	}
	if !killed.Load() {
		t.Fatal("agent not torn down")
	}
	select {
	case extra, ok := <-fa.inbox:
		if ok {
			t.Fatalf("sent %q after the rejection", extra.Method)
		}
	default:
	}
}

func TestProbeAgentWithoutConfigOptions(t *testing.T) {
	fa, out, _ := startProbe(t, nil)
	answerProbeHandshake(t, fa, `{"sessionId": "s1"}`)

	o := waitProbe(t, out)
	if o.err != nil {
		t.Fatalf("probe error: %v", o.err)
	}
	b, err := json.Marshal(o.res)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if string(b) != `{"options":[]}` {
		t.Fatalf("result = %s, want an empty list", b)
	}
}

func TestProbeHandshakeFailureIsAnErrorAndTearsDown(t *testing.T) {
	fa, out, killed := startProbe(t, nil)
	initMsg := fa.readMsg(t)
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: initMsg.ID, Error: &rpcError{Code: -32000, Message: "auth required"}})

	o := waitProbe(t, out)
	if o.err == nil || !strings.Contains(o.err.Error(), "auth required") {
		t.Fatalf("error = %v, want the agent's initialize failure", o.err)
	}
	if !killed.Load() {
		t.Fatal("agent not torn down")
	}
}

func TestDescribeOptionsKeepsOnlyUsableSelects(t *testing.T) {
	flag := configOption{ID: "flag", Type: "boolean", CurrentValue: json.RawMessage(`true`)}
	noID := configOption{Name: "no id", Type: "select"}
	grouped := configOption{
		ID: "mode", Type: "select", CurrentValue: json.RawMessage(`"default"`),
		Options: json.RawMessage(`[{"group": "g", "options": [{"value": "default"}, {"value": ""}]}]`),
	}
	bare := configOption{ID: "bare", Type: "select"}

	got := describeOptions([]configOption{flag, noID, grouped, bare})
	if s := optionIDs(got); s != "mode=default[default] bare=[]" {
		t.Fatalf("options = %s", s)
	}
	if empty := describeOptions(nil); empty == nil || len(empty) != 0 {
		t.Fatalf("describeOptions(nil) = %#v, want an empty list", empty)
	}
}

func TestProbeOptionsOpRejectsMissingCommand(t *testing.T) {
	o := &operations{}
	for _, params := range []map[string]any{
		{"command": "  "},
		{"command": "definitely-not-a-real-binary-xyz"},
	} {
		if _, err := o.Execute(context.Background(), "probeOptions", params); err == nil {
			t.Fatalf("probeOptions(%v) should error", params)
		}
	}
}
