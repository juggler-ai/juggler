//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"

	"juggler/cmd/juggler/gitcmd"
	"juggler/cmd/juggler/msg"
)

// The external tools Juggler needs on PATH. Node is the engine check's
// (app/doctor_check.go), and a provider's own CLI is that provider's readiness
// check, reported by the server's provider check.
func init() {
	Register(Check{ID: "git", Run: func(context.Context, Env) []Finding {
		return gitFindings(gitcmd.Available())
	}})
}

// gitFindings reports whether git can run, missing being gitcmd.Available's
// answer.
func gitFindings(missing error) []Finding {
	if missing == nil {
		return []Finding{{ID: "git.available", Severity: SeverityOK, Title: msg.New("Git is installed")}}
	}
	return []Finding{{
		ID:       "git.missing",
		Severity: SeverityWarn,
		Title:    msg.New("Git can't run: {reason}", "reason", missing.Error()),
		Detail:   gitcmd.MissingMessage(),
	}}
}
