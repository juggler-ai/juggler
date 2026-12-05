//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"juggler/internal/userpaths/userpathstest"
)

// writeDocForTest writes a document into the config directory, as a newer
// build would have left it.
func writeDocForTest(t *testing.T, path, doc string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
}

// readDocForTest parses the JSON document at path into a generic map.
func readDocForTest(t *testing.T, path string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return raw
}

// Settings a newer build saved survive this build changing a setting: at the
// top level, and inside a section this build also knows. Otherwise opening an
// older Juggler for an afternoon quietly resets them for the newer one.
func TestSettingsKeepWhatANewerBuildWrote(t *testing.T) {
	userpathstest.Isolate(t)
	writeDocForTest(t, globalSettingsPath(), `{
  "updates": {"fromTheFuture": 1},
  "futureSection": {"kept": true}
}`)

	if _, err := UpdateGlobalSettings(func(gs *GlobalSettings) bool {
		gs.UILocale = "fr"
		return true
	}); err != nil {
		t.Fatalf("UpdateGlobalSettings: %v", err)
	}

	raw := readDocForTest(t, globalSettingsPath())
	if raw["uiLocale"] != "fr" {
		t.Fatalf("settings = %v, want this build's change", raw)
	}
	if future, _ := raw["futureSection"].(map[string]any); future["kept"] != true {
		t.Fatalf("settings = %v, want the unknown section kept", raw)
	}
	if updates, _ := raw["updates"].(map[string]any); updates["fromTheFuture"] != float64(1) {
		t.Fatalf("settings = %v, want the unknown key inside a known section kept", raw)
	}
}

// Accounts a newer build saved keep what this build does not know, in the
// document and inside each account.
func TestAccountsKeepWhatANewerBuildWrote(t *testing.T) {
	userpathstest.Isolate(t)
	writeDocForTest(t, AccountsPath(), `{
  "version": 1,
  "futureTop": 1,
  "accounts": {"a": {"type": "openai-compatible", "futureField": 2}}
}`)

	if err := UpdateAccounts(func(f *AccountsFile) error {
		a := f.Accounts["a"]
		a.DisplayName = "Renamed"
		f.Accounts["a"] = a
		return nil
	}); err != nil {
		t.Fatalf("UpdateAccounts: %v", err)
	}

	raw := readDocForTest(t, AccountsPath())
	if raw["futureTop"] != float64(1) {
		t.Fatalf("accounts.json = %v, want the unknown key kept", raw)
	}
	a, _ := raw["accounts"].(map[string]any)["a"].(map[string]any)
	if a["displayName"] != "Renamed" || a["futureField"] != float64(2) {
		t.Fatalf("account = %v, want this build's change and the unknown field", a)
	}
}

// An accounts document a newer build saved in a format of its own is refused,
// not rewritten in this build's.
func TestAccountsFromANewerFormatAreNotRewritten(t *testing.T) {
	userpathstest.Isolate(t)
	doc := `{"version": 99, "accounts": {}}`
	writeDocForTest(t, AccountsPath(), doc)

	if err := UpdateAccounts(func(f *AccountsFile) error {
		f.Accounts["b"] = AccountEntry{Type: "openai-compatible"}
		return nil
	}); err == nil {
		t.Fatal("UpdateAccounts rewrote an accounts.json from a newer format")
	}
	got, err := os.ReadFile(AccountsPath())
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != doc {
		t.Fatalf("accounts.json = %s, want it untouched", got)
	}
}
