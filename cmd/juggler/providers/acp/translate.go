//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"encoding/json"
	"strings"
)

// An agent's request for permission is ruled on by Juggler's own approval
// rules, the ones Juggler's tools are held to on every provider: the request
// is read as the Juggler tool call it amounts to, and that call is decided as
// if the model had made it. Only three kinds have an equivalent: a command is
// a bash call, an edit of one file is a write of it, and a read of one file is
// a read of it. Anything else (a delete, a move, a fetch, an edit of several
// files, a kind the agent made up) is not translated, and goes to the user.
//
// The decision is about permission only, so the call need not be one Juggler
// could run as it stands: a write carries no content.

// ToolCall is a Juggler tool call: a tool's name and its input.
type ToolCall struct {
	Tool  string
	Input map[string]any
}

// acpToolCall is the part of an ACP tool call a translation reads: its kind,
// the files it touches, and the agent's own input to it.
type acpToolCall struct {
	Kind      string `json:"kind"`
	Locations []struct {
		Path string `json:"path"`
	} `json:"locations"`
	RawInput map[string]any `json:"rawInput"`
}

// The ACP tool kinds that have a Juggler equivalent.
const (
	toolKindExecute = "execute"
	toolKindEdit    = "edit"
	toolKindRead    = "read"
)

// StandardToolCall is the Juggler tool call an agent's tool call amounts to,
// read from ACP's own fields: the kind, the one location an edit or read
// names, and for a command rawInput.command, which is where most agents that
// report one put it, else rawInput.CommandLine, where Antigravity's `agy acp`
// puts it. It reports false for a call it cannot translate.
func StandardToolCall(toolCall []byte) (ToolCall, bool) {
	return TranslateToolCall(toolCall, []string{"command", "CommandLine"}, "")
}

// TranslateToolCall is StandardToolCall for an agent that names its input's
// fields its own way: commandFields are the rawInput fields that may hold a
// command, the first one that does winning, and pathField, when not "", the
// rawInput field holding the path a call with no location touches.
func TranslateToolCall(toolCall []byte, commandFields []string, pathField string) (ToolCall, bool) {
	var tc acpToolCall
	if err := json.Unmarshal(toolCall, &tc); err != nil {
		return ToolCall{}, false
	}
	switch strings.ToLower(tc.Kind) {
	case toolKindExecute:
		for _, field := range commandFields {
			if command, _ := tc.RawInput[field].(string); strings.TrimSpace(command) != "" {
				return ToolCall{Tool: "bash", Input: map[string]any{"command": command}}, true
			}
		}
		return ToolCall{}, false
	case toolKindEdit:
		path, ok := tc.onePath(pathField)
		if !ok {
			return ToolCall{}, false
		}
		return ToolCall{Tool: "write", Input: map[string]any{"file_path": path, "content": ""}}, true
	case toolKindRead:
		path, ok := tc.onePath(pathField)
		if !ok {
			return ToolCall{}, false
		}
		return ToolCall{Tool: "read", Input: map[string]any{"file_path": path}}, true
	default:
		return ToolCall{}, false
	}
}

// onePath is the single file the call touches: its one location, else the
// agent's own path field. Several locations are not one file.
func (tc acpToolCall) onePath(pathField string) (string, bool) {
	switch len(tc.Locations) {
	case 0:
	case 1:
		path := strings.TrimSpace(tc.Locations[0].Path)
		return path, path != ""
	default:
		return "", false
	}
	if pathField == "" {
		return "", false
	}
	path, _ := tc.RawInput[pathField].(string)
	path = strings.TrimSpace(path)
	return path, path != ""
}
