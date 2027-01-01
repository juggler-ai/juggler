//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// In-process MCP server for the claudecode provider. Handles the JSONRPC
// methods the CLI invokes via stdio control_request{subtype:mcp_message}:
// initialize, tools/list, tools/call. initialize and tools/list are
// synchronous; tools/call is asynchronous — we surface the call to the
// worker via the existing StructuredStreamCallback path and respond later
// when the worker hands back the tool-result on the next StreamMessage
// invocation.

package claudecode

import (
	"encoding/json"
	"fmt"

	"juggler/cmd/juggler/providers/mcptool"
	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/jlog"
)

// mcpServerName is the name we register our in-process server under in
// the --mcp-config JSON. The CLI uses it to disambiguate which server a
// given mcp_message belongs to.
const mcpServerName = "juggler"

// mcpToolDef is the tools/list entry the CLI reads: name, description,
// inputSchema, and the `_meta` annotations the CLI reads
// (maxResultSizeCharsKey).
type mcpToolDef = mcptool.Tool

// maxResultSizeCharsKey is the tools/list annotation by which a tool tells the
// CLI how many characters of its text result to keep in the conversation.
// Without it the CLI keeps at most 50,000 and writes anything longer to a file
// under ~/.claude/projects/<slug>/<session>/tool-results/, handing the model
// only that path: a folder outside the project, which a sub-agent may not read
// and the main agent must ask to.
const maxResultSizeCharsKey = "anthropic/maxResultSizeChars"

// cliMaxResultSizeChars is the limit every Juggler tool declares: the most the
// CLI accepts. Juggler already cuts each result to its own per-model budget
// (Conversation#truncationBudget, at most 200,000 characters) and names a
// saved copy when it does, so the CLI keeping whatever arrives leaves that
// budget, as with every other provider, as the one limit on what the model
// sees. Error results and images are outside it: the CLI cuts a long error to
// its head and tail, and bounds image data by MAX_MCP_OUTPUT_TOKENS.
const cliMaxResultSizeChars = 500000

// toolDefsToMCPList converts the provider's tool definitions into the
// MCP-spec tools/list payload. Field names map 1:1 except inputSchema
// (camelCase on the wire, since MCP follows JSONRPC convention).
//
// Tool names are advertised UNPREFIXED. The CLI adds the
// `mcp__<server-name>__` prefix itself when exposing tools to the LLM,
// based on the server name in --mcp-config. Prefixing on our side too
// would produce names like `mcp__juggler__mcp__juggler__bash` and the
// CLI reports "Unknown tool" when the LLM tries to call them.
//
// A tool whose schema is malformed is dropped from the payload and named in
// the log rather than failing the whole list (mcptool.List).
func toolDefsToMCPList(tools []provider.ToolDefinition) ([]json.RawMessage, error) {
	list, withheld := mcptool.List(tools, map[string]any{maxResultSizeCharsKey: cliMaxResultSizeChars})
	for _, w := range withheld {
		jlog.Info("[claudecode] tool %q withheld from tools/list: %s", w.Name, w.Reason)
	}
	out := make([]json.RawMessage, 0, len(list))
	for _, def := range list {
		raw, err := json.Marshal(def)
		if err != nil {
			return nil, fmt.Errorf("marshal tool %q: %w", def.Name, err)
		}
		out = append(out, raw)
	}
	return out, nil
}

// mcpInitializeResult is the canonical initialize response we send back
// when the CLI handshakes against our in-process server. The protocol
// version matches MCP 2024-11-05 (the version Claude Code's CLI accepts).
func mcpInitializeResult() MCPInitializeResult {
	return MCPInitializeResult{
		ProtocolVersion: "2024-11-05",
		Capabilities: map[string]any{
			"tools": map[string]any{"listChanged": false},
		},
		ServerInfo: MCPServerInfo{
			Name:    mcpServerName,
			Version: "1.0.0",
		},
	}
}

// jsonrpcSuccess wraps a result payload in a JSONRPC 2.0 success envelope
// matching the originating ID. Caller marshals the returned envelope into
// the control_response.response.mcp_response field.
func jsonrpcSuccess(id json.RawMessage, result any) (json.RawMessage, error) {
	resBytes, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	env := JSONRPCMessage{JSONRPC: "2.0", ID: id, Result: resBytes}
	return json.Marshal(env)
}

// jsonrpcFailure wraps an error in a JSONRPC 2.0 error envelope. The CLI
// will surface this to the LLM as a tool failure (treated like IsError
// content for tools/call, or just a method failure for tools/list etc.).
func jsonrpcFailure(id json.RawMessage, code int, message string) (json.RawMessage, error) {
	env := JSONRPCMessage{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &JSONRPCError{Code: code, Message: message},
	}
	return json.Marshal(env)
}

// mcpToolsCallSuccess builds the JSONRPC envelope for a successful
// tools/call response (mcptool.Result); the CLI uses IsError to decide whether
// to surface it as a failed tool to the LLM.
func mcpToolsCallSuccess(id json.RawMessage, content string, parts []provider.MediaPart, isError bool) (json.RawMessage, error) {
	return jsonrpcSuccess(id, mcptool.Result(content, parts, isError))
}
