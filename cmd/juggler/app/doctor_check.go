//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package app

import (
	"context"

	"juggler/cmd/juggler/doctor"
	"juggler/cmd/juggler/msg"
	"juggler/internal/enginehost"
)

// engineCheckID is the engine check's id, which `juggler doctor` leaves out
// of its checks because its own table reports the same probes in full.
const engineCheckID = "engine"

// The engine-host probes live in this package, so their check registers here.
func init() {
	doctor.Register(doctor.Check{
		ID: engineCheckID,
		Run: func(context.Context, doctor.Env) []doctor.Finding {
			return engineFindings(gatherEngineDiagnostics())
		},
	})
}

// engineFindings is the testable core of the engine check: which host the
// ladder would choose with snapshot d, and whether anything backs it.
func engineFindings(d engineDiagnostics) []doctor.Finding {
	mode, reason, err := enginehost.Choose(d.goos, func(k string) string {
		if k == enginehost.EnvVar {
			return d.forcedHostMode
		}
		return ""
	}, func() enginehost.NodeInfo { return d.node }, d.displayAvailable())
	if err != nil {
		return []doctor.Finding{{
			ID:       "engine.host",
			Severity: doctor.SeverityError,
			Title:    msg.New("No engine host can run: {error}", "error", err.Error()),
			Fix: &doctor.FixHint{Kind: "advice",
				Description: msg.New("Run `juggler doctor` in a terminal for the install options")},
		}}
	}
	if mode == enginehost.ModeWebview && d.goos == "linux" && !d.displayAvailable() && !d.host.HasXvfb {
		return []doctor.Finding{{
			ID:       "engine.host",
			Severity: doctor.SeverityError,
			Title:    msg.New("The engine needs a display, Node.js or Xvfb, and this host has none"),
			Fix: &doctor.FixHint{Kind: "advice",
				Description: msg.New("Run `juggler doctor` in a terminal for the install options")},
		}}
	}
	return []doctor.Finding{{
		ID:       "engine.host",
		Severity: doctor.SeverityOK,
		Title:    msg.New("Engine host: {mode} ({reason})", "mode", mode.String(), "reason", reason),
	}}
}
