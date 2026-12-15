//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"context"
	"encoding/json"
	"errors"

	"juggler/cmd/juggler/doctor"
	"juggler/cmd/juggler/msg"
)

// heavyServerTokens is the size of a server's tool definitions past which the
// doctor says so: every turn sends them, and a server this large is often one
// whose tools are mostly unused. It matches the warning Claude Code gives.
const heavyServerTokens = 25_000

// The MCP check. The manager is process-global, so it registers once here; in
// `juggler doctor`, with no server running, manager is nil and only the config
// is checked. It reads the servers as the manager holds them and asks it to do
// nothing — a Reconcile would start, stop and restart servers. As the manager
// holds the servers of whichever project reconciled last, only those this
// project's config names are reported.
func init() {
	doctor.Register(doctor.Check{ID: "mcp", Run: func(_ context.Context, env doctor.Env) []doctor.Finding {
		desired, cfgErr := loadMergedConfig(env.Project)
		var servers []ServerStatus
		if manager != nil && cfgErr == nil {
			for _, s := range manager.ListServers() {
				if _, ok := desired[s.Name]; ok {
					servers = append(servers, s)
				}
			}
		}
		return doctorFindings(servers, cfgErr)
	}})
}

// doctorFindings reports a config that will not load and each server that is
// not working or is costly. A JSON syntax error is left to the config check,
// which reports the file and position.
//
// A server's own error is never quoted: it carries the tail of the server's
// stderr and, for a remote one, the URL it dialled, either of which can hold
// a token. /mcp shows it to the user.
func doctorFindings(servers []ServerStatus, cfgErr error) []doctor.Finding {
	var out []doctor.Finding
	var syn *json.SyntaxError
	if cfgErr != nil && !errors.As(cfgErr, &syn) {
		out = append(out, doctor.Finding{
			ID:       "mcp.config",
			Severity: doctor.SeverityError,
			Title:    msg.New("The MCP configuration can't be loaded, so no MCP server starts"),
			Detail:   msg.New("Error: {error}", "error", cfgErr.Error()),
			Fix:      &doctor.FixHint{Kind: "edit-file", Description: msg.New("Correct mcp.json, or open Settings → MCP servers")},
		})
	}
	enabled := 0
	for _, s := range servers {
		if !s.Enabled {
			continue
		}
		enabled++
		id := "mcp.server:" + s.Name
		switch s.Status {
		case statusFailed:
			out = append(out, doctor.Finding{
				ID: id, Severity: doctor.SeverityError,
				Title: msg.New("MCP server {server} failed to start", "server", s.Name),
				Fix:   &doctor.FixHint{Kind: "advice", Description: msg.New("Run /mcp to see its error and log and restart it, or turn it off")},
			})
		case statusUnauthorized:
			out = append(out, doctor.Finding{
				ID: id, Severity: doctor.SeverityWarn,
				Title: msg.New("MCP server {server} needs you to sign in", "server", s.Name),
				Fix:   &doctor.FixHint{Kind: "setting", Description: msg.New("Sign in from Settings → MCP servers")},
			})
		case statusUntrusted:
			out = append(out, doctor.Finding{
				ID: id, Severity: doctor.SeverityWarn,
				Title:  msg.New("MCP server {server} comes from this project and is waiting for you to trust it", "server", s.Name),
				Detail: msg.New("It won't start until you do. Check what it runs before trusting it."),
				Fix:    &doctor.FixHint{Kind: "setting", Description: msg.New("Trust it or turn it off in Settings → MCP servers")},
			})
		case statusRunning:
			if s.SchemaTokens > heavyServerTokens {
				out = append(out, doctor.Finding{
					ID: id, Severity: doctor.SeverityWarn,
					Title: msg.New("MCP server {server} adds about {tokens} tokens to every turn ({count, plural, one {# tool} other {# tools}})",
						"server", s.Name, "tokens", s.SchemaTokens, "count", s.ToolCount),
					Fix: &doctor.FixHint{Kind: "setting", Description: msg.New("Turn off the tools you don't use, or the server, in Settings → MCP servers")},
				})
			}
		}
	}
	if len(out) == 0 && enabled > 0 {
		out = append(out, doctor.Finding{
			ID: "mcp.ok", Severity: doctor.SeverityOK,
			Title: msg.New("{count, plural, one {# MCP server is healthy} other {All # MCP servers are healthy}}", "count", enabled),
		})
	}
	return out
}
