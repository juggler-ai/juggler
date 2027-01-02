//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"fmt"
	"os"
)

// toolServerName is the MCP server name an agent knows Juggler's tools under.
const toolServerName = "juggler"

// toolsPrompt is what an agent is told about the server.
const toolsPrompt = "The MCP server \"" + toolServerName + "\" serves the tools of Juggler, the application the user is working in. " +
	"Prefer them over your own tools."

// mcpServer is a stdio MCP server as session/new names one.
type mcpServer struct {
	Name    string        `json:"name"`
	Command string        `json:"command"`
	Args    []string      `json:"args"`
	Env     []envVariable `json:"env"`
}

// envVariable is one environment variable of an mcpServer.
type envVariable struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// sessionServers returns a session's mcpServers. It is empty if socket is "".
// token is the one the socket asks for.
func sessionServers(socket, token string) ([]any, error) {
	if socket == "" {
		return []any{}, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("acp: locate the tool bridge: %w", err)
	}
	return []any{mcpServer{Name: toolServerName, Command: exe, Args: []string{ToolsCommand, socket}, Env: []envVariable{{Name: tokenEnv, Value: token}}}}, nil
}
