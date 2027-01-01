//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package mcptool holds the payloads a provider sends when it serves Juggler's
// tools to an agent over MCP: the tools/list entries and the tools/call result.
// A provider whose agent runs its own loop (the Claude Code CLI, an ACP agent)
// offers Juggler's tools this way, and each such provider answers a call once
// the worker has run the tool through its usual approval path.
//
// Only the payloads live here. How a call is held until the worker answers it,
// and how the answer is paired with the call, differ with what the agent's wire
// carries, and stay with each provider.
package mcptool

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"

	"juggler/cmd/juggler/providers/provider"
)

// Tool is one entry of a tools/list result. Meta carries the annotations a
// particular agent reads, such as the Claude Code CLI's result-size limit.
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
	Meta        map[string]any  `json:"_meta,omitempty"`
}

// Withheld names a tool List left out, and why.
type Withheld struct {
	Name, Reason string
}

// List converts tool definitions into tools/list entries, each carrying meta.
//
// A tool whose schema fails ValidateInputSchema is left out and returned in
// withheld rather than failing the whole list. An agent rejects a malformed
// tools/list wholesale, so one bad schema would otherwise cost the model every
// tool it has, and the failure would surface far from the definition at fault.
// The caller logs the withheld names, which is where a diagnosis starts.
func List(tools []provider.ToolDefinition, meta map[string]any) (list []Tool, withheld []Withheld) {
	list = make([]Tool, 0, len(tools))
	for _, t := range tools {
		if reason := ValidateInputSchema(t.InputSchema); reason != "" {
			withheld = append(withheld, Withheld{Name: t.Name, Reason: reason})
			continue
		}
		list = append(list, Tool{
			Name:        t.Name,
			Description: t.Description,
			InputSchema: t.InputSchema,
			Meta:        meta,
		})
	}
	return list, withheld
}

// ValidateInputSchema reports why an inputSchema is unusable as an MCP
// parameter schema, or "" when it is well-formed. Tool parameters are always
// passed as a named object, so the root must be an object schema: anything
// else is refused downstream, where the error names neither the tool nor the
// missing keyword.
//
// The check is deliberately narrow: it rejects only what is unambiguously
// broken, so a tool is never withheld over a stylistic quibble. `properties`
// may legitimately be absent on a no-argument tool; when present it must be an
// object. Stricter house rules (properties always declared, every `required`
// name present in them) belong in the extension test suite, which owns every
// definition and can fail the build instead of a live turn.
func ValidateInputSchema(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "no inputSchema declared"
	}
	var schema struct {
		Type       string          `json:"type"`
		Properties json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		return fmt.Sprintf("inputSchema is not a JSON object: %v", err)
	}
	if schema.Type != "object" {
		if schema.Type == "" {
			return `inputSchema has no "type" (want "object")`
		}
		return fmt.Sprintf("inputSchema type is %q, want \"object\"", schema.Type)
	}
	if len(schema.Properties) > 0 && !bytes.HasPrefix(bytes.TrimSpace(schema.Properties), []byte("{")) {
		return "inputSchema properties is not a JSON object"
	}
	return ""
}

// CallResult is a tools/call result. The agent hands Content to its model as
// the tool's output; IsError marks it a failed call. Each Content entry is a
// TextBlock or an ImageBlock.
type CallResult struct {
	Content []any `json:"content"`
	IsError bool  `json:"isError,omitempty"`
}

// TextBlock is a text block in a tools/call result.
type TextBlock struct {
	Type string `json:"type"` // "text"
	Text string `json:"text"`
}

// ImageBlock is an image block in a tools/call result: base64 bytes keyed by
// MIME type.
type ImageBlock struct {
	Type     string `json:"type"` // "image"
	Data     string `json:"data"`
	MimeType string `json:"mimeType"`
}

// Result builds a tools/call result from a tool's text and the media parts the
// worker attached to it. The text always comes first; each image part with
// resolved bytes follows it as an image block, and a part whose asset was
// missing has no bytes and is skipped.
func Result(text string, parts []provider.MediaPart, isError bool) CallResult {
	blocks := []any{TextBlock{Type: "text", Text: text}}
	for _, part := range parts {
		if part.Type != provider.MediaTypeImage || len(part.Data) == 0 {
			continue
		}
		blocks = append(blocks, ImageBlock{
			Type:     "image",
			Data:     base64.StdEncoding.EncodeToString(part.Data),
			MimeType: part.Mime,
		})
	}
	return CallResult{Content: blocks, IsError: isError}
}
