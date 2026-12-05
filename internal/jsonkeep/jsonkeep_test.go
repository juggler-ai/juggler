//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package jsonkeep

import (
	"encoding/json"
	"reflect"
	"testing"
)

type inner struct {
	Name string `json:"name,omitempty"`
}

type embedded struct {
	Flat string `json:"flat,omitempty"`
}

type doc struct {
	embedded
	Known   string           `json:"known,omitempty"`
	Section inner            `json:"section"`
	Ptr     *inner           `json:"ptr,omitempty"`
	Entries map[string]inner `json:"entries,omitempty"`
	List    []inner          `json:"list,omitempty"`
	Skipped string           `json:"-"`
}

func keep(t *testing.T, prev string, v doc) map[string]any {
	t.Helper()
	next, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	out, err := Keep[doc]([]byte(prev), next)
	if err != nil {
		t.Fatalf("Keep: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("Keep wrote %s: %v", out, err)
	}
	return got
}

func TestKeepPutsBackWhatTheTypeDoesNotDescribe(t *testing.T) {
	got := keep(t, `{
  "unknown": 1,
  "section": {"name": "old", "unknownInside": 2},
  "ptr": {"unknownInPtr": 3},
  "entries": {"a": {"unknownInEntry": 4}},
  "-": "a key literally named dash"
}`, doc{Section: inner{Name: "new"}, Ptr: &inner{}, Entries: map[string]inner{"a": {Name: "x"}}})

	want := map[string]any{
		"unknown": float64(1),
		"section": map[string]any{"name": "new", "unknownInside": float64(2)},
		"ptr":     map[string]any{"unknownInPtr": float64(3)},
		"entries": map[string]any{"a": map[string]any{"name": "x", "unknownInEntry": float64(4)}},
		"-":       "a key literally named dash",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Keep = %v\nwant %v", got, want)
	}
}

func TestKeepLeavesThisBuildsDecisionsAlone(t *testing.T) {
	got := keep(t, `{
  "known": "removed by this build",
  "flat": "removed too, through the embedded struct",
  "Section": {"name": "matched case-insensitively"},
  "entries": {"gone": {"name": "deleted entry"}},
  "list": [{"name": "old", "unknownInList": 1}]
}`, doc{List: []inner{{Name: "new"}}})

	want := map[string]any{
		"section": map[string]any{},
		"list":    []any{map[string]any{"name": "new"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Keep = %v\nwant %v", got, want)
	}
}

func TestKeepWithNothingToKeepIsNext(t *testing.T) {
	next := []byte(`{"known":"k","section":{}}` + "\n")
	for _, prev := range []string{"", "  ", "not json", `["an array"]`, `{"known":"other"}`} {
		out, err := Keep[doc]([]byte(prev), next)
		if err != nil || string(out) != string(next) {
			t.Fatalf("Keep(%q) = %q, %v; want next unchanged", prev, out, err)
		}
	}
}
