//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"fmt"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/doctor"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/server/handlers"
	"juggler/internal/updatecheck"
)

// doctorToolID is the doctor tool's id on the wire. Its one operation, scan,
// answers a doctor.Report for the project the call names. /doctor calls it
// through its command's ops (callTool).
//
// It is an ordinary tool rather than ClientOnly — a command's ops go in by the
// agent's entry — and that is safe because a scan changes nothing and its
// report holds no secret: the doctor package reports a config file's faults by
// position, never by its contents.
const doctorToolID = "doctor"

// registerDoctorTool adds the doctor tool to the server's ops table.
func (s *Server) registerDoctorTool(table *ops.Table) {
	table.Register(doctorToolID, ops.Registration{
		Factory: func(scope ops.PathScope) ops.Operations { return doctorTool{s: s, scope: scope} },
	})
}

// doctorTool is the doctor tool in one project.
type doctorTool struct {
	s     *Server
	scope ops.PathScope
}

// doctorScanAnswer is the scan's answer: the report, for a client to draw in
// the viewer's language, and the same report as an English brief for the
// model (doctor.FormatForAgent), which /doctor sends as it is.
type doctorScanAnswer struct {
	doctor.Report
	Problems int    `json:"problems"`
	Agent    string `json:"agent"`
}

// Execute runs the doctor's one operation.
func (d doctorTool) Execute(ctx context.Context, operation string, _ map[string]any) (any, error) {
	if operation != "scan" {
		return nil, fmt.Errorf("unknown doctor operation: %s", operation)
	}
	rep := doctor.Run(ctx, doctor.EnvFor(d.scope.ProjectRoot()), d.s.doctorChecks()...)
	return doctorScanAnswer{Report: rep, Problems: rep.Problems(), Agent: doctor.FormatForAgent(rep)}, nil
}

// doctorChecks are the doctor checks of state this server holds: its provider
// list and its update checker. They read what the server already has and make
// no network call of their own — the provider list is the cached one, and the
// update status the checker's last answer.
func (s *Server) doctorChecks() []doctor.Check {
	return []doctor.Check{
		{ID: "providers", Run: func(context.Context, doctor.Env) []doctor.Finding {
			var def core.ModelRef
			if s.defaultModelStore != nil {
				def, _ = s.defaultModelStore.Load()
			}
			return providerFindings(s.cachedProviders(), s.providersReadyNow(), def)
		}},
		{ID: "workspaces", Run: func(context.Context, doctor.Env) []doctor.Finding {
			mgr := s.SessionManager()
			if mgr == nil {
				return nil
			}
			return workspaceFindings(mgr.ListWorkspaces())
		}},
		{ID: "extensions", Run: func(context.Context, doctor.Env) []doctor.Finding {
			if s.extensionsAPI == nil {
				return nil
			}
			return extensionFindings(s.extensionsAPI.List())
		}},
		{ID: "update", Run: func(context.Context, doctor.Env) []doctor.Finding {
			if s.updateChecker == nil {
				return nil
			}
			return updateFindings(s.updateChecker.Current())
		}},
	}
}

// providerFindings reports a setup that cannot hold a conversation, each
// provider the user set up that cannot serve a turn, and a chosen default
// model that no longer resolves. ready is false while the startup discovery
// that fills providers is still running.
func providerFindings(providers []ProviderStatus, ready bool, def core.ModelRef) []doctor.Finding {
	if !ready {
		return []doctor.Finding{{
			ID: "providers.pending", Severity: doctor.SeverityInfo,
			Title: msg.New("Providers are still being checked, so this scan leaves them out; run /doctor again in a moment to include them"),
		}}
	}
	var out []doctor.Finding
	usable := 0
	for _, p := range providers {
		if p.Available && !p.DecisionOnly {
			usable++
		}
		if !p.Credentialed || p.Available || p.Disabled {
			continue
		}
		f := doctor.Finding{
			ID:       "providers.unavailable:" + p.Name,
			Severity: doctor.SeverityWarn,
			Title:    msg.New("{provider} is set up but can't run a conversation", "provider", p.DisplayName),
			Fix:      &doctor.FixHint{Kind: "setting", Description: msg.New("Check it in Settings → Providers")},
		}
		switch {
		case p.AuthHintMessage != nil:
			f.Detail = *p.AuthHintMessage
		case p.AuthHint != "":
			f.Detail = msg.New("Reason: {reason}", "reason", p.AuthHint)
		}
		out = append(out, f)
	}
	if usable == 0 {
		out = append(out, doctor.Finding{
			ID:       "providers.none",
			Severity: doctor.SeverityError,
			Title:    msg.New("No provider can run a conversation"),
			Fix:      &doctor.FixHint{Kind: "setting", Description: msg.New("Add an API key or sign in under Settings → Providers")},
		})
	}
	if def.Provider != "" && def.Model != "" {
		if _, ok := liveModelMatchIn(providers, def.Provider, def.Model); !ok {
			out = append(out, doctor.Finding{
				ID:       "providers.default-model",
				Severity: doctor.SeverityWarn,
				Title:    msg.New("Your default model {model} isn't available", "model", def.Model),
				Detail:   msg.New("New conversations fall back to another model until it is, or until you choose a different default."),
				Fix:      &doctor.FixHint{Kind: "setting", Description: msg.New("Choose another default model in Settings → Providers")},
			})
		}
	}
	if len(out) == 0 {
		out = append(out, doctor.Finding{
			ID: "providers.ok", Severity: doctor.SeverityOK,
			Title: msg.New("{count, plural, one {# provider is ready} other {# providers are ready}}", "count", usable),
		})
	}
	return out
}

// workspaceFindings reports each open workspace on this machine whose folder
// has gone: every conversation bound to it refuses to run until it is closed
// or the folder is back.
func workspaceFindings(rows []core.Workspace) []doctor.Finding {
	var out []doctor.Finding
	for _, w := range rows {
		if !w.IsReady() || w.Available || w.OpenError() != nil {
			continue
		}
		out = append(out, doctor.Finding{
			ID:       "workspaces.missing:" + w.ID,
			Severity: doctor.SeverityWarn,
			Title:    msg.New("Workspace {name} is missing its folder", "name", w.Name()),
			Detail:   msg.New("Conversations in it can't run until the folder is back or the workspace is closed."),
			Path:     w.Root,
			Fix:      &doctor.FixHint{Kind: "setting", Description: msg.New("Close the workspace from its menu in the conversation list")},
		})
	}
	return out
}

// extensionFindings reports each extension whose manifest the server refused,
// which loads none of its capabilities, and each one with an advisory.
func extensionFindings(exts []handlers.Extension) []doctor.Finding {
	var out []doctor.Finding
	for _, e := range exts {
		name := e.Manifest.Name
		if name == "" {
			name = e.Manifest.ID
		}
		if name == "" {
			name = e.ManifestPath
		}
		if e.Error != "" {
			out = append(out, doctor.Finding{
				ID:       "extensions.broken:" + e.ManifestPath,
				Severity: doctor.SeverityError,
				Title:    msg.New("Extension {name} doesn't load", "name", name),
				Detail:   msg.New("Error: {error}", "error", e.Error),
				Path:     e.ManifestPath,
				Fix:      &doctor.FixHint{Kind: "edit-file", Description: msg.New("Correct its manifest, or remove the extension")},
			})
			continue
		}
		key := e.Manifest.ID
		if key == "" {
			key = e.ManifestPath
		}
		for i, w := range e.Warnings {
			out = append(out, doctor.Finding{
				ID:       fmt.Sprintf("extensions.warning:%s#%d", key, i),
				Severity: doctor.SeverityWarn,
				Title:    msg.New("Extension {name}: {warning}", "name", name, "warning", w),
				Path:     e.ManifestPath,
			})
		}
	}
	return out
}

// updateFindings reports a newer release, from the checker's last answer as it
// stands. It makes no check of its own, so before any answer — offline, update
// checks turned off, or the first not yet back — it says nothing: the status
// then names this build's version alone and no latest to compare it with.
func updateFindings(st updatecheck.Status) []doctor.Finding {
	if st.Unpublished || st.CurrentVersion == "" || st.LatestVersion == "" {
		return nil
	}
	if !st.UpdateAvailable {
		return []doctor.Finding{{
			ID: "update.current", Severity: doctor.SeverityOK,
			Title: msg.New("Juggler {version} is the latest release", "version", st.CurrentVersion),
		}}
	}
	f := doctor.Finding{
		ID:       "update.available",
		Severity: doctor.SeverityWarn,
		Title: msg.New("Juggler {latest} is available (this is {current})",
			"latest", st.LatestVersion, "current", st.CurrentVersion),
	}
	if st.Notice != nil && st.Notice.Severity == "required" {
		f.Severity = doctor.SeverityError
	}
	if st.ManagedBy != "" {
		f.Fix = &doctor.FixHint{Kind: "advice", Description: msg.New("Update it with {manager}", "manager", st.ManagedBy)}
	} else {
		f.Fix = &doctor.FixHint{Kind: "setting", Description: msg.New("Update from Settings → Updates")}
	}
	return []doctor.Finding{f}
}
