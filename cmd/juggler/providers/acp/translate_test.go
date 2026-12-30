//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"encoding/json"
	"reflect"
	"testing"
)

// What an agent asks permission for is ruled on as the Juggler tool call it
// amounts to, by ACP's standard fields; what has no Juggler equivalent is not
// translated, and goes to the user.
func TestStandardToolCall(t *testing.T) {
	tests := []struct {
		name     string
		toolCall string
		want     ToolCall
		wantOK   bool
	}{
		{
			name:     "command",
			toolCall: `{"toolCallId":"c1","kind":"execute","title":"git status","rawInput":{"command":"git status"}}`,
			want:     ToolCall{Tool: "bash", Input: map[string]any{"command": "git status"}},
			wantOK:   true,
		},
		{
			// Antigravity's `agy acp` names the field CommandLine.
			name:     "command as CommandLine",
			toolCall: `{"toolCallId":"c4","kind":"execute","title":"touch a","rawInput":{"CommandLine":"touch a"}}`,
			want:     ToolCall{Tool: "bash", Input: map[string]any{"command": "touch a"}},
			wantOK:   true,
		},
		{
			name:     "edit",
			toolCall: `{"toolCallId":"c2","kind":"edit","title":"Write a.go","locations":[{"path":"/p/a.go"}]}`,
			want:     ToolCall{Tool: "write", Input: map[string]any{"file_path": "/p/a.go", "content": ""}},
			wantOK:   true,
		},
		{
			name:     "read",
			toolCall: `{"toolCallId":"c3","kind":"read","locations":[{"path":"/p/a.go","line":3}]}`,
			want:     ToolCall{Tool: "read", Input: map[string]any{"file_path": "/p/a.go"}},
			wantOK:   true,
		},
		{name: "command with none given", toolCall: `{"kind":"execute","title":"something"}`},
		{name: "edit of no path", toolCall: `{"kind":"edit","title":"Write"}`},
		{name: "an edit of two files", toolCall: `{"kind":"edit","locations":[{"path":"/p/a"},{"path":"/p/b"}]}`},
		{name: "delete", toolCall: `{"kind":"delete","locations":[{"path":"/p/a.go"}]}`},
		{name: "fetch", toolCall: `{"kind":"fetch","title":"https://example.com"}`},
		{name: "no kind", toolCall: `{"title":"mystery"}`},
		{name: "not json", toolCall: `nope`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := StandardToolCall(json.RawMessage(tc.toolCall))
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v (got %+v)", ok, tc.wantOK, got)
			}
			if ok && !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}
