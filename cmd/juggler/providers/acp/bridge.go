//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"io"
	"net"
	"os"

	"juggler/internal/jlog"
)

// ToolsCommand is the MCP server subcommand: `juggler acp-tools <socket>`.
const ToolsCommand = "acp-tools"

// tokenEnv holds the token the tool socket asks for.
const tokenEnv = "JUGGLER_ACP_TOKEN" //nolint:gosec // the variable's name, not a token

// ServeTools pipes in and out to the socket named by args until either side
// ends, and returns the exit code. It first sends the socket the token in
// JUGGLER_ACP_TOKEN.
func ServeTools(args []string, in io.Reader, out io.Writer) int {
	if len(args) != 1 {
		jlog.Error("[acp] %s: want one socket, got %d arguments", ToolsCommand, len(args))
		return 2
	}
	conn, err := net.Dial("unix", args[0])
	if err != nil {
		jlog.Error("[acp] %s: reach Juggler: %v", ToolsCommand, err)
		return 1
	}
	defer func() { _ = conn.Close() }()
	if _, err := io.WriteString(conn, os.Getenv(tokenEnv)+"\n"); err != nil {
		jlog.Error("[acp] %s: send the token: %v", ToolsCommand, err)
		return 1
	}
	go func() {
		_, _ = io.Copy(conn, in)
		if u, ok := conn.(*net.UnixConn); ok {
			_ = u.CloseWrite()
		}
	}()
	if _, err := io.Copy(out, conn); err != nil {
		jlog.Debug("[acp] %s: %v", ToolsCommand, err)
		return 1
	}
	return 0
}
