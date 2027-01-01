//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/internal/projectpaths"
)

// testConvID is a conversation id of the shape real ones have.
const testConvID = "conv_abc123"

// fakeSpawn stands fa in for the agent process for the rest of the test.
func fakeSpawn(t *testing.T, fa *fakeAgentPipes) {
	t.Helper()
	prev := spawnAgent
	spawnAgent = func(context.Context, string, Command) (*agentProc, error) {
		return &agentProc{stdin: fa.clientStdin, stdout: fa.clientStdout, kill: fa.stop}, nil
	}
	t.Cleanup(func() { spawnAgent = prev; fa.stop() })
}

// expectSet reads the agent's next call, fails unless it sets configID to
// value, and answers it with reply.
func expectSet(t *testing.T, fa *fakeAgentPipes, configID, value string, reply []configOption) {
	t.Helper()
	m := fa.readMsg(t)
	var sp setConfigOptionParams
	if err := json.Unmarshal(m.Params, &sp); err != nil || m.Method != "session/set_config_option" || sp.ConfigID != configID || sp.Value != value {
		t.Fatalf("call = %s %s, want %s=%s", m.Method, m.Params, configID, value)
	}
	fa.writeResult(t, m.ID, configOptionsResult{ConfigOptions: reply})
}

type handshakeResult struct {
	s       *session
	resumed bool
	err     error
}

func runHandshake(tr *transport, spec AgentSpec, resumeID string) chan handshakeResult {
	out := make(chan handshakeResult, 1)
	go func() {
		s, resumed, err := handshake(context.Background(), tr, spec, "/w", resumeID)
		out <- handshakeResult{s, resumed, err}
	}()
	return out
}

func answerInit(t *testing.T, fa *fakeAgentPipes, caps map[string]any) {
	t.Helper()
	m := fa.readMsg(t)
	fa.writeResult(t, m.ID, map[string]any{"protocolVersion": 1, "agentCapabilities": caps})
}

// TestHandshakeResumesAStoredSession: an agent that serves session/resume is
// asked to carry on the stored session rather than start a new one, and the
// session's mode and model are selected again even where the agent reports
// them already set — agy is known to reset them on resume without saying.
func TestHandshakeResumesAStoredSession(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	res := runHandshake(tr, AgentSpec{Model: "pro", Modes: []string{"auto"}, instructions: "be brief"}, "old-session")
	answerInit(t, fa, map[string]any{"loadSession": true, "sessionCapabilities": map[string]any{
		"resume": map[string]any{}, "systemPrompt": map[string]any{}}})

	m := fa.readMsg(t)
	var p struct {
		SessionID    string        `json:"sessionId"`
		Cwd          string        `json:"cwd"`
		SystemPrompt *systemPrompt `json:"systemPrompt"`
	}
	if err := json.Unmarshal(m.Params, &p); err != nil || m.Method != "session/resume" || p.SessionID != "old-session" || p.Cwd != "/w" {
		t.Fatalf("call = %s %s, want session/resume of old-session in /w", m.Method, m.Params)
	}
	if p.SystemPrompt == nil || p.SystemPrompt.Content[0].Text != "be brief" {
		t.Errorf("params = %s, want the system prompt sent again", m.Params)
	}
	opts := []configOption{
		selectOption(t, "mode", categoryMode, "auto", "default", "auto"),
		selectOption(t, "model", categoryModel, "pro", "flash", "pro"),
	}
	fa.writeResult(t, m.ID, map[string]any{"configOptions": opts})
	expectSet(t, fa, "mode", "auto", opts)
	expectSet(t, fa, "model", "pro", opts)

	r := <-res
	if r.err != nil || !r.resumed || r.s.sessionID != "old-session" {
		t.Fatalf("handshake = %+v", r)
	}
}

// TestHandshakeSystemPrompt: instructions go in the standard field, else in a
// known agent's own, else ahead of the first prompt. An agent's own field is
// sent to a new session only.
func TestHandshakeSystemPrompt(t *testing.T) {
	const (
		standard = `"systemPrompt":{"mode":"append"`
		own      = `"_meta":{"antigravity":{"systemPrompt":{"append":"be brief"}}}`
	)
	ownCaps := map[string]any{"antigravity": map[string]any{"systemPrompt": map[string]any{"append": true}}}
	resume := map[string]any{"resume": map[string]any{}}
	for _, c := range []struct {
		name     string
		caps     map[string]any
		resumeID string
		want     string
		preamble string
	}{
		{name: "the standard field wins", want: standard, caps: map[string]any{
			"_meta": ownCaps, "sessionCapabilities": map[string]any{"systemPrompt": map[string]any{}}}},
		{name: "a known agent's own field", caps: map[string]any{"_meta": ownCaps}, want: own},
		{name: "neither", caps: map[string]any{}, preamble: "be brief"},
		{name: "a carried-on session keeps what it has", resumeID: "old",
			caps: map[string]any{"_meta": ownCaps, "sessionCapabilities": resume}},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr, fa := startTransport(t, newRecordingHandler())
			res := runHandshake(tr, AgentSpec{instructions: "be brief"}, c.resumeID)
			answerInit(t, fa, c.caps)
			m := fa.readMsg(t)
			for _, field := range []string{standard, own} {
				if got := strings.Contains(string(m.Params), field); got != (field == c.want) {
					t.Errorf("%s = %s, holds %s = %v", m.Method, m.Params, field, got)
				}
			}
			fa.writeResult(t, m.ID, map[string]any{"sessionId": "s1"})
			if r := <-res; r.err != nil || r.s.preamble != c.preamble {
				t.Fatalf("handshake = %+v, want preamble %q", r, c.preamble)
			}
		})
	}
}

// TestHandshakeLoadsWhereResumeIsMissing: an agent with session/load and no
// session/resume is asked to load the stored session.
func TestHandshakeLoadsWhereResumeIsMissing(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	res := runHandshake(tr, AgentSpec{}, "old")
	answerInit(t, fa, map[string]any{"loadSession": true})
	m := fa.readMsg(t)
	if m.Method != "session/load" {
		t.Fatalf("call = %s, want session/load", m.Method)
	}
	fa.writeResult(t, m.ID, map[string]any{})
	if r := <-res; r.err != nil || !r.resumed || r.s.sessionID != "old" {
		t.Fatalf("handshake = %+v", r)
	}
}

// TestHandshakeStartsAfreshWhenTheSessionIsGone: a stored session the agent no
// longer has, or an agent that can carry on none, starts a new session.
func TestHandshakeStartsAfreshWhenTheSessionIsGone(t *testing.T) {
	t.Run("not found", func(t *testing.T) {
		tr, fa := startTransport(t, newRecordingHandler())
		res := runHandshake(tr, AgentSpec{}, "gone")
		answerInit(t, fa, map[string]any{"loadSession": true})
		m := fa.readMsg(t)
		fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: m.ID, Error: &rpcError{Code: -32002, Message: "Session not found: gone"}})
		m = fa.readMsg(t)
		if m.Method != "session/new" {
			t.Fatalf("call = %s, want session/new", m.Method)
		}
		fa.writeResult(t, m.ID, newSessionResult{SessionID: "fresh"})
		if r := <-res; r.err != nil || r.resumed || r.s.sessionID != "fresh" {
			t.Fatalf("handshake = %+v", r)
		}
	})
	t.Run("agent cannot load", func(t *testing.T) {
		tr, fa := startTransport(t, newRecordingHandler())
		res := runHandshake(tr, AgentSpec{}, "old")
		answerInit(t, fa, map[string]any{})
		m := fa.readMsg(t)
		if m.Method != "session/new" {
			t.Fatalf("call = %s, want session/new", m.Method)
		}
		fa.writeResult(t, m.ID, newSessionResult{SessionID: "fresh"})
		if r := <-res; r.err != nil || r.resumed {
			t.Fatalf("handshake = %+v", r)
		}
	})
}

// TestStoredSessionBelongsToItsAgentAndTree: a stored session is offered back
// only to the same provider and agent, in the same tree; per thread.
func TestStoredSessionBelongsToItsAgentAndTree(t *testing.T) {
	project := t.TempDir()
	if err := os.MkdirAll(filepath.Join(projectpaths.StateDir(project), core.BuildDirName("chat", testConvID)), 0o755); err != nil {
		t.Fatal(err)
	}
	key := sessionKey{Provider: "antigravity", Agent: "agy", WorkingDir: project}
	storeSession(project, testConvID, "", key, "s-root")
	storeSession(project, testConvID, "child", key, "s-child")

	if got := storedSession(project, testConvID, "", key); got != "s-root" {
		t.Fatalf("root = %q", got)
	}
	if got := storedSession(project, testConvID, "child", key); got != "s-child" {
		t.Fatalf("child = %q", got)
	}
	other := key
	other.WorkingDir = t.TempDir()
	if got := storedSession(project, testConvID, "", other); got != "" {
		t.Fatalf("another tree got %q", got)
	}
	other = key
	other.Agent = "gemini"
	if got := storedSession(project, testConvID, "", other); got != "" {
		t.Fatalf("another agent got %q", got)
	}
	if got := storedSession(project, "conv_other", "", key); got != "" {
		t.Fatalf("another conversation got %q", got)
	}
}

// TestCloseDuringAHandshakeReturns: closing a conversation whose agent never
// answers its handshake ends that handshake rather than waiting on it — the
// conversation's actor would otherwise be stuck for good behind a wedged agent.
func TestCloseDuringAHandshakeReturns(t *testing.T) {
	fa := newFakeAgent()
	fakeSpawn(t, fa)
	spec := AgentSpec{Command: func() (Command, error) { return Command{Path: "agy"}, nil }}
	conv := newConversation(&Client{spec: spec, workingDir: t.TempDir()}, "c1")
	res := submitAsync(conv, userReq("hello"), newChunkCollector().cb)
	if m := fa.readMsg(t); m.Method != "initialize" {
		t.Fatalf("call = %s, want initialize", m.Method)
	}
	closed := make(chan struct{})
	go func() { _ = conv.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("Close waited on a handshake the agent never answered")
	}
	if r := waitResult(t, res); r.err == nil {
		t.Fatal("the turn succeeded with no agent")
	}
}

// TestConversationResumesAcrossARestart: a thread's session outlives the
// process — a new conversation handle for the same conversation, as a restarted
// server opens, carries on the session the last one made.
func TestConversationResumesAcrossARestart(t *testing.T) {
	project := t.TempDir()
	if err := os.MkdirAll(filepath.Join(projectpaths.StateDir(project), core.BuildDirName("chat", testConvID)), 0o755); err != nil {
		t.Fatal(err)
	}
	spec := AgentSpec{Provider: "antigravity", Agent: "agy", Command: func() (Command, error) { return Command{Path: "agy"}, nil }}
	client := &Client{spec: spec, workingDir: project, projectRoot: project}

	// First run: a new session.
	fa := newFakeAgent()
	fakeSpawn(t, fa)
	conv := newConversation(client, testConvID)
	res := submitAsync(conv, userReq("hello"), newChunkCollector().cb)
	answerInit(t, fa, map[string]any{"sessionCapabilities": map[string]any{"resume": map[string]any{}}})
	m := fa.readMsg(t)
	fa.writeResult(t, m.ID, newSessionResult{SessionID: "first"})
	m = fa.readMsg(t)
	fa.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
	if r := waitResult(t, res); r.err != nil {
		t.Fatal(r.err)
	}
	_ = conv.Close()

	// Second run: the same conversation resumes it.
	fa2 := newFakeAgent()
	fakeSpawn(t, fa2)
	conv2 := newConversation(client, testConvID)
	t.Cleanup(func() { _ = conv2.Close() })
	res = submitAsync(conv2, userReq("again"), newChunkCollector().cb)
	answerInit(t, fa2, map[string]any{"sessionCapabilities": map[string]any{"resume": map[string]any{}}})
	m = fa2.readMsg(t)
	var p struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(m.Params, &p); err != nil || m.Method != "session/resume" || p.SessionID != "first" {
		t.Fatalf("call = %s %s, want session/resume of first", m.Method, m.Params)
	}
	fa2.writeResult(t, m.ID, map[string]any{})
	m = fa2.readMsg(t)
	fa2.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
	if r := waitResult(t, res); r.err != nil {
		t.Fatal(r.err)
	}
}
