//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// TestLoadOptionsAnswer: "Load options" runs the agent with the form's options
// sent and answers in the shape ops-api.js acpLoadOptions documents — the
// options offered, and the one the agent refused with its reason.
func TestLoadOptionsAnswer(t *testing.T) {
	fa := newFakeAgent()
	fakeSpawn(t, fa)
	type got struct {
		ans optionsAnswer
		err error
	}
	out := make(chan got, 1)
	go func() {
		ans, err := loadOptions(context.Background(), t.TempDir(), map[string]any{
			"command": os.Args[0], // the test binary, so it resolves
			"options": map[string]any{"mode": "yolo"},
		})
		out <- got{ans, err}
	}()
	answerInit(t, fa, map[string]any{})
	m := fa.readMsg(t)
	fa.writeResult(t, m.ID, newSessionResult{SessionID: "p", ConfigOptions: []configOption{
		selectOption(t, "mode", categoryMode, "ask", "ask", "auto"),
	}})
	m = fa.readMsg(t)
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32602, Message: "mode yolo is not allowed"}})

	r := <-out
	if r.err != nil {
		t.Fatal(r.err)
	}
	raw, _ := json.Marshal(r.ans)
	const want = `{"offered":[{"id":"mode","label":"mode","value":"ask","values":[{"value":"ask","label":"ASK"},{"value":"auto","label":"AUTO"}]}],"refused":{"id":"mode","value":"yolo","reason":"mode yolo is not allowed"}}`
	if string(raw) != want {
		t.Fatalf("answer\n got %s\nwant %s", raw, want)
	}
}

// TestLoadOptionsRefusesAnUnrunnableCommand: nothing starts for a blank
// command or one that is not on PATH, and the error says which.
func TestLoadOptionsRefusesAnUnrunnableCommand(t *testing.T) {
	for cmd, want := range map[string]string{
		" ":                       "has no command configured",
		"no-such-agent-binary-q7": "not found on PATH",
	} {
		_, err := loadOptions(context.Background(), t.TempDir(), map[string]any{"command": cmd})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("command %q: err = %v, want %q", cmd, err, want)
		}
	}
}
