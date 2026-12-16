//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/projectenv"
)

// A committed mcp.json names the token's variable, and the token itself lives
// in the project's git-excluded env.local.json. The header that reaches the
// server is the expanded one.
func TestHeaderTokenComesFromProjectEnv(t *testing.T) {
	ts := newHTTPFakeServer(t, "Bearer sekret")
	writeGlobalConfig(t, map[string]ServerConfig{
		"remote": {Transport: "http", URL: ts.URL, Headers: map[string]string{"Authorization": "Bearer ${MCP_TEST_TOKEN}"}},
	})
	project := t.TempDir()
	if err := projectenv.Write(project, projectenv.ScopeLocal, map[string]string{"MCP_TEST_TOKEN": "sekret"}); err != nil {
		t.Fatal(err)
	}

	m := startManager(t, NewManager())
	m.Reconcile(project)
	if !waitFor(t, 15*time.Second, func() bool { return statusOf(m, "remote").Status == statusRunning }) {
		t.Fatalf("server with a ${VAR} token never connected: %+v", statusOf(m, "remote"))
	}
	stopAndWait(t, m, "remote")
}

// An unset variable fails the start, naming the variable, rather than sending
// "Bearer " and reporting refused credentials.
func TestUnsetVariableFailsTheStart(t *testing.T) {
	ts := newHTTPFakeServer(t, "Bearer sekret")
	writeGlobalConfig(t, map[string]ServerConfig{
		"remote": {Transport: "http", URL: ts.URL, Headers: map[string]string{"Authorization": "Bearer ${MCP_TEST_UNSET_TOKEN}"}},
	})
	m := startManager(t, NewManager())
	m.Reconcile(t.TempDir())
	if !waitFor(t, 15*time.Second, func() bool {
		s := statusOf(m, "remote")
		return s.Status != statusStarting && s.Status != statusStopped
	}) {
		t.Fatalf("never settled: %+v", statusOf(m, "remote"))
	}
	if s := statusOf(m, "remote"); s.Status != statusFailed || !strings.Contains(s.Error, "MCP_TEST_UNSET_TOKEN") {
		t.Fatalf("want failed naming MCP_TEST_UNSET_TOKEN, got %+v", s)
	}
}

func TestExpandConfig(t *testing.T) {
	t.Setenv("MCP_TEST_FROM_PROCESS", "proc")
	cfg := ServerConfig{
		URL:     "https://${MCP_TEST_HOST:-example.com}/mcp",
		Headers: map[string]string{"X-A": "${MCP_TEST_FROM_PROCESS}", "X-Literal": "$HOME and $${x"},
		Args:    []string{"--key=${MCP_TEST_FROM_PROCESS}"},
	}
	got, err := expandConfig(cfg, "")
	if err != nil {
		t.Fatal(err)
	}
	if got.URL != "https://example.com/mcp" {
		t.Errorf("fallback: URL = %q", got.URL)
	}
	if got.Headers["X-A"] != "proc" || got.Args[0] != "--key=proc" {
		t.Errorf("process env: headers %v args %v", got.Headers, got.Args)
	}
	if got.Headers["X-Literal"] != "$HOME and $${x" {
		t.Errorf("a bare $ was expanded: %q", got.Headers["X-Literal"])
	}
	if cfg.Headers["X-A"] != "${MCP_TEST_FROM_PROCESS}" {
		t.Error("expansion wrote through to the caller's config")
	}
}
