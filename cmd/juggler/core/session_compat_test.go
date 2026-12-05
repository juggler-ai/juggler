//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A project saved by a build whose format this one cannot write is refused,
// and its manifest is left exactly as it was.
//
// The failure this guards against is the quiet one: an older Juggler opens the
// project, decides the manifest is invalid, and replaces it with an empty one,
// losing tab order, workspaces, boards and history for the newer build too.
func TestSessionWrittenByNewer_RefusedAndUntouched(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".juggler"), 0o755); err != nil {
		t.Fatalf("mkdir .juggler: %v", err)
	}
	manifest := `{
  "version": 99,
  "minReader": 99,
  "writtenBy": "9.9.9",
  "conversationOrder": ["conv_elsewhere"],
  "activeConversationId": "conv_elsewhere",
  "messageHistory": [],
  "somethingFromTheFuture": true
}`
	writeManifest(t, dir, manifest)

	m, err := NewSessionManagerForPath(dir)
	if err == nil {
		m.Shutdown()
		t.Fatal("NewSessionManagerForPath opened a project only a newer build can write")
	}

	got, readErr := os.ReadFile(filepath.Join(dir, ".juggler", "session.json"))
	if readErr != nil {
		t.Fatalf("read session.json: %v", readErr)
	}
	if !bytes.Equal(got, []byte(manifest)) {
		t.Fatalf("session.json was rewritten:\n%s\nwant it untouched:\n%s", got, manifest)
	}

	var newer *WrittenByNewerError
	if !errors.As(err, &newer) {
		t.Fatalf("err = %v, want a *WrittenByNewerError", err)
	}
	if newer.WrittenBy != "9.9.9" || newer.MinReader != 99 || newer.Format != sessionFormat {
		t.Fatalf("err = %+v, want the writer, the format it needs and ours", newer)
	}
}

// A newer build that only added things leaves minReader alone, and this build
// opens and saves its project as usual — keeping the newer build's keys and
// its format number, so the newer build finds its project as it left it.
func TestSessionWrittenByNewer_AdditiveOpens(t *testing.T) {
	store, dir := newStoreForTest(t)
	writeManifest(t, dir, `{
  "version": 99,
  "minReader": 5,
  "writtenBy": "9.9.9",
  "conversationOrder": [],
  "activeConversationId": "",
  "messageHistory": [],
  "somethingFromTheFuture": true
}`)

	m, err := NewSessionManagerForPath(dir)
	if err != nil {
		t.Fatalf("NewSessionManagerForPath refused an additive newer project: %v", err)
	}
	m.Shutdown()

	sess := loadFresh(t, dir)
	if err := store.Save(sess); err != nil {
		t.Fatalf("Save: %v", err)
	}
	raw := readManifest(t, dir)
	if raw["version"] != float64(99) || raw["minReader"] != float64(5) {
		t.Fatalf("saved manifest = %v, want version 99 and minReader 5 kept", raw)
	}
	if raw["writtenBy"] != Version {
		t.Fatalf("writtenBy = %v, want this build, %q", raw["writtenBy"], Version)
	}
	if raw["somethingFromTheFuture"] != true {
		t.Fatalf("saved manifest = %v, want the newer build's key kept", raw)
	}
}

// A manifest from before the stamp existed opens, and its first save stamps it.
func TestSessionWrittenByNewer_UnstampedOpensAndIsStamped(t *testing.T) {
	store, dir := newStoreForTest(t)
	writeManifest(t, dir, `{"version": 5, "conversationOrder": [], "activeConversationId": "", "messageHistory": []}`)

	sess := loadFresh(t, dir)
	if err := store.Save(sess); err != nil {
		t.Fatalf("Save: %v", err)
	}
	raw := readManifest(t, dir)
	if raw["version"] != float64(sessionFormat) || raw["minReader"] != float64(sessionMinReader) || raw["writtenBy"] != Version {
		t.Fatalf("saved manifest = %v, want it stamped with this build's format", raw)
	}
}

func readManifest(t *testing.T, dir string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, ".juggler", "session.json"))
	if err != nil {
		t.Fatalf("read session.json: %v", err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("parse session.json: %v", err)
	}
	return raw
}
