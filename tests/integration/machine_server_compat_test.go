//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package integration_test

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// TestMachineServerRefusesAProjectANewerBuildSaved: a project whose manifest
// says only a newer build may write it is refused with words that name that
// build, and nothing is spawned for it or written into it.
func TestMachineServerRefusesAProjectANewerBuildSaved(t *testing.T) {
	ms, stop := startMachineServer(t)
	defer stop()

	project := newProjectDir(t)
	if err := os.MkdirAll(filepath.Join(project, ".juggler"), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"version": 99, "minReader": 99, "writtenBy": "v9.9.9", "conversationOrder": [], "activeConversationId": "", "messageHistory": []}`
	manifestPath := filepath.Join(project, ".juggler", "session.json")
	if err := os.WriteFile(manifestPath, []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}

	resp, err := ms.do(http.MethodPost, "/api/server/sessions", map[string]any{"project": project, "wait": true})
	if err != nil {
		t.Fatalf("POST /api/server/sessions: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	var refusal struct {
		Error   string `json:"error"`
		Message struct {
			Key    string         `json:"key"`
			Params map[string]any `json:"params"`
		} `json:"message"`
	}
	if err := json.Unmarshal(body, &refusal); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	if resp.StatusCode != http.StatusConflict || refusal.Message.Params["version"] != "v9.9.9" {
		t.Fatalf("opening a project a newer build saved answered %d %s; want 409 with a message naming v9.9.9", resp.StatusCode, body)
	}

	got, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != manifest {
		t.Fatalf("session.json was rewritten to %s", got)
	}
}
