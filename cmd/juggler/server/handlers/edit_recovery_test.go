//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"juggler/cmd/juggler/core"
)

// TestEditRecoveryStore covers the store's whole contract: a record is kept
// and read back whole, replaced by the next, gone once deleted, and belongs to
// one project — another project's store does not see it.
func TestEditRecoveryStore(t *testing.T) {
	projectA, projectB := t.TempDir(), t.TempDir()
	a, b := NewEditRecoveryAPI(func() string { return projectA }), NewEditRecoveryAPI(func() string { return projectB })
	const path = "/work/src/main.go"

	get := func(api *EditRecoveryAPI) map[string]any {
		t.Helper()
		rec := httptest.NewRecorder()
		api.HandleGet(rec, httptest.NewRequest(http.MethodGet, "/api/edit-recovery?path="+url.QueryEscape(path), nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET = %d: %s", rec.Code, rec.Body)
		}
		var body struct {
			Record map[string]any `json:"record"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Record
	}
	put := func(api *EditRecoveryAPI, text string) int {
		t.Helper()
		body, _ := json.Marshal(core.EditRecoveryRecord{Path: path, Text: text, Saved: "base\n", Hash: "h1"})
		rec := httptest.NewRecorder()
		api.HandlePut(rec, httptest.NewRequest(http.MethodPut, "/api/edit-recovery", strings.NewReader(string(body))))
		return rec.Code
	}

	if got := get(a); got != nil {
		t.Fatalf("a record before any was written: %v", got)
	}
	if code := put(a, "first\n"); code != http.StatusOK {
		t.Fatalf("PUT = %d", code)
	}
	if code := put(a, "second\n"); code != http.StatusOK {
		t.Fatalf("PUT = %d", code)
	}
	got := get(a)
	if got["text"] != "second\n" || got["saved"] != "base\n" || got["hash"] != "h1" || got["path"] != path || got["updatedAt"] == "" {
		t.Fatalf("record = %v, want the second write whole", got)
	}
	if other := get(b); other != nil {
		t.Fatalf("another project's store sees the record: %v", other)
	}

	rec := httptest.NewRecorder()
	a.HandleDelete(rec, httptest.NewRequest(http.MethodDelete, "/api/edit-recovery?path="+url.QueryEscape(path), nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d", rec.Code)
	}
	if got := get(a); got != nil {
		t.Fatalf("record after delete: %v", got)
	}
	rec = httptest.NewRecorder()
	a.HandleDelete(rec, httptest.NewRequest(http.MethodDelete, "/api/edit-recovery?path="+url.QueryEscape(path), nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE of nothing = %d, want it to succeed", rec.Code)
	}

	if code := put(a, strings.Repeat("x", maxRecoveredFileBytes+1)); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("PUT over the cap = %d, want 413", code)
	}
	if got := get(a); got != nil {
		t.Fatalf("an over-cap record was kept: %v", got["path"])
	}
}
