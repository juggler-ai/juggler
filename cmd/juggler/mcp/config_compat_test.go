//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// Saving MCP servers keeps what this build does not know — a key beside
// mcpServers, a field inside a server it keeps — and still removes the servers
// it was told to remove.
func TestConfigFileKeepsWhatANewerBuildWrote(t *testing.T) {
	path := filepath.Join(t.TempDir(), mcpFileName)
	if err := os.WriteFile(path, []byte(`{
  "futureTop": true,
  "mcpServers": {
    "kept": {"command": "old", "futureField": 1},
    "removed": {"command": "gone"}
  }
}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := writeConfigFile(path, map[string]ServerConfig{"kept": {Command: "new"}}); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var raw struct {
		FutureTop  bool                      `json:"futureTop"`
		MCPServers map[string]map[string]any `json:"mcpServers"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("parse %s: %v", data, err)
	}
	if !raw.FutureTop {
		t.Fatalf("mcp.json = %s, want the unknown top-level key kept", data)
	}
	kept := raw.MCPServers["kept"]
	if kept["command"] != "new" || kept["futureField"] != float64(1) {
		t.Fatalf("server = %v, want this build's change and the unknown field", kept)
	}
	if _, ok := raw.MCPServers["removed"]; ok {
		t.Fatalf("mcp.json = %s, want the removed server gone", data)
	}
}
