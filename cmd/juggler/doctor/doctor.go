//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package doctor checks a Juggler installation for problems that would
// otherwise go unnoticed: config files that fail to parse and are silently
// treated as empty, quarantined leftovers, missing tools, several installed
// copies, broken skills, hooks and commands, unhealthy providers and MCP
// servers, prunable worktrees, oversized instruction files and folders.
//
// Every check is read-only. A Finding may carry a FixHint describing a repair,
// but nothing in this package performs one: the /doctor command hands the
// findings to the agent, which proposes the repairs and makes them only once
// the user has agreed, and `juggler doctor` only prints them.
//
// A finding never quotes a config file's contents — those files hold API keys
// and tokens. A parse error is reported by its position alone.
package doctor

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"

	"juggler/cmd/juggler/msg"
	"juggler/internal/logpaths"
	"juggler/internal/projectpaths"
	"juggler/internal/userpaths"
)

// Severity is how much a finding matters.
type Severity string

const (
	// SeverityOK is a check that passed; it is reported so the user can see
	// what was looked at.
	SeverityOK Severity = "ok"
	// SeverityInfo is something worth knowing that needs no repair, such as a
	// check that could not run yet.
	SeverityInfo Severity = "info"
	// SeverityWarn is something that works today but is wrong, wasteful or
	// likely to break.
	SeverityWarn Severity = "warn"
	// SeverityError is something that is broken now.
	SeverityError Severity = "error"
)

// rank orders severities worst first.
func (s Severity) rank() int {
	switch s {
	case SeverityError:
		return 0
	case SeverityWarn:
		return 1
	case SeverityInfo:
		return 2
	default:
		return 3
	}
}

// Finding is one result of one check.
type Finding struct {
	// ID is stable across runs and locales, "<check>.<subject>", so a caller
	// can recognise a finding without reading its text.
	ID       string   `json:"id"`
	Severity Severity `json:"severity"`
	// Title is the one-line headline.
	Title msg.Message `json:"title"`
	// Detail says what was found and why it matters. Optional.
	Detail msg.Message `json:"detail,omitzero"`
	// Path is the file or directory the finding is about, when there is one.
	Path string `json:"path,omitempty"`
	// Fix describes a repair, when one is known. Nothing here performs it.
	Fix *FixHint `json:"fix,omitempty"`
}

// FixHint describes how a finding could be repaired.
type FixHint struct {
	// Kind names the repair: "edit-file" (fix the file at Path), "command" (run
	// Command in the project), "setting" (something only the user can change,
	// in the UI) or "advice". The first two are what the agent can do for the
	// user once asked; the last two it can only describe.
	Kind string `json:"kind"`
	// Command is the shell command a "command" fix runs.
	Command string `json:"command,omitempty"`
	// Description says in words what the repair does.
	Description msg.Message `json:"description"`
}

// Env is what the checks inspect: the directories and the project they run
// against. Every path is resolved by the caller, so a test points the checks
// at a temporary tree.
type Env struct {
	// ConfigDir is userpaths.ConfigDir().
	ConfigDir string
	// CacheDir is userpaths.CacheDir().
	CacheDir string
	// LogDir is logpaths.LogDir().
	LogDir string
	// Project is the project root, or "" when there is none (the CLI run
	// outside a project).
	Project string
	// ProjectShared is the project's shared .juggler folder; "" without a
	// project.
	ProjectShared string
	// ProjectState is the project's state folder; "" without a project.
	ProjectState string
}

// EnvFor is the Env of this machine and project ("" for none), with every
// folder where Juggler keeps it.
func EnvFor(project string) Env {
	env := Env{
		ConfigDir: userpaths.ConfigDir(),
		CacheDir:  userpaths.CacheDir(),
		LogDir:    logpaths.LogDir(),
		Project:   project,
	}
	if project != "" {
		dirs := projectpaths.For(project)
		env.ProjectShared, env.ProjectState = dirs.Shared, dirs.State
	}
	return env
}

// Check is one named diagnostic.
type Check struct {
	// ID is the prefix of every finding the check returns.
	ID string
	// Run inspects env and returns what it found, an empty slice when there is
	// nothing to say. It must honour ctx and must not change anything.
	Run func(ctx context.Context, env Env) []Finding
}

// registry holds every check. It is written only by Register, which runs from
// init functions and server startup, before any Run, so it needs no lock.
var registry = map[string]Check{}

// Register adds a check. Checks that need state this package cannot import
// (the running server's providers and MCP manager, the app's engine-host
// probes) register from their own packages, from init or at startup — never
// while a Run may be in progress. Registering an ID twice panics.
func Register(c Check) {
	if _, dup := registry[c.ID]; dup {
		panic(fmt.Sprintf("doctor: check %q registered twice", c.ID))
	}
	registry[c.ID] = c
}

// registered returns the checks in ID order.
func registered() []Check {
	out := make([]Check, 0, len(registry))
	for _, c := range registry {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Report is the result of a run.
type Report struct {
	// Findings are worst first, then by ID.
	Findings []Finding `json:"findings"`
	// Checks names every check that ran, in ID order, so a caller can tell
	// "nothing found" from "not looked at".
	Checks []string `json:"checks"`
}

// Problems counts the findings that are warnings or errors.
func (r Report) Problems() int {
	n := 0
	for _, f := range r.Findings {
		if f.Severity == SeverityWarn || f.Severity == SeverityError {
			n++
		}
	}
	return n
}

// Run runs every registered check against env, and then own: the checks of
// state one server holds (its provider list, its update checker), which a
// process running several servers cannot register globally.
func Run(ctx context.Context, env Env, own ...Check) Report {
	checks := append(registered(), own...)
	sort.Slice(checks, func(i, j int) bool { return checks[i].ID < checks[j].ID })
	return runChecks(ctx, env, checks)
}

// RunExcept runs every registered check but those named in skip: what a
// caller that reports the same ground itself leaves out.
func RunExcept(ctx context.Context, env Env, skip ...string) Report {
	var checks []Check
	for _, c := range registered() {
		if !slices.Contains(skip, c.ID) {
			checks = append(checks, c)
		}
	}
	return runChecks(ctx, env, checks)
}

// runChecks runs checks concurrently and collects their findings. A check that
// panics is reported as an error finding of its own rather than taking the
// whole run down with it.
func runChecks(ctx context.Context, env Env, checks []Check) Report {
	results := make([][]Finding, len(checks))
	var wg sync.WaitGroup
	for i, c := range checks {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() {
				if r := recover(); r != nil {
					results[i] = []Finding{{
						ID:       c.ID + ".crashed",
						Severity: SeverityError,
						Title:    msg.New("The {check} check failed: {error}", "check", c.ID, "error", fmt.Sprint(r)),
					}}
				}
			}()
			results[i] = c.Run(ctx, env)
		}()
	}
	wg.Wait()

	rep := Report{Findings: []Finding{}, Checks: make([]string, 0, len(checks))}
	for i, c := range checks {
		rep.Checks = append(rep.Checks, c.ID)
		rep.Findings = append(rep.Findings, results[i]...)
	}
	sort.SliceStable(rep.Findings, func(i, j int) bool {
		a, b := rep.Findings[i], rep.Findings[j]
		if a.Severity.rank() != b.Severity.rank() {
			return a.Severity.rank() < b.Severity.rank()
		}
		return a.ID < b.ID
	})
	return rep
}

// FormatForAgent renders a report in English for the model, one problem or
// note per line — severity, id, what was found, the path and the suggested
// fix — then one line naming the checks that passed. It is what /doctor puts in the
// message it sends, so it carries no more than the findings do: no file's
// contents.
func FormatForAgent(r Report) string {
	var b strings.Builder
	var passed []string
	problems := 0
	for _, f := range r.Findings {
		if f.Severity == SeverityOK {
			passed = append(passed, f.Title.English())
			continue
		}
		if f.Severity != SeverityInfo {
			problems++
		}
		fmt.Fprintf(&b, "- [%s] %s: %s", f.Severity, f.ID, f.Title.English())
		if !f.Detail.IsZero() {
			fmt.Fprintf(&b, ". %s", f.Detail.English())
		}
		if f.Path != "" {
			fmt.Fprintf(&b, " (path: %s)", f.Path)
		}
		if f.Fix != nil {
			fmt.Fprintf(&b, " Suggested fix (%s): %s", f.Fix.Kind, f.Fix.Description.English())
			if f.Fix.Command != "" {
				fmt.Fprintf(&b, ": `%s`", f.Fix.Command)
			}
		}
		b.WriteString("\n")
	}
	if problems == 0 {
		b.WriteString("- No problems found.\n")
	}
	if len(passed) > 0 {
		fmt.Fprintf(&b, "- Passed: %s.\n", strings.Join(passed, "; "))
	}
	return b.String()
}

// FormatText renders a report in English for a terminal: one line per
// finding, its detail, path and fix indented beneath it.
func FormatText(r Report) string {
	var b strings.Builder
	mark := map[Severity]string{SeverityError: "✗", SeverityWarn: "!", SeverityInfo: "·", SeverityOK: "✓"}
	for _, f := range r.Findings {
		fmt.Fprintf(&b, "%s %s\n", mark[f.Severity], f.Title.English())
		if !f.Detail.IsZero() {
			fmt.Fprintf(&b, "    %s\n", f.Detail.English())
		}
		if f.Path != "" {
			fmt.Fprintf(&b, "    %s\n", f.Path)
		}
		if f.Fix != nil {
			line := f.Fix.Description.English()
			if f.Fix.Command != "" {
				line += " — `" + f.Fix.Command + "`"
			}
			fmt.Fprintf(&b, "    → %s\n", line)
		}
	}
	if n := r.Problems(); n == 0 {
		fmt.Fprintf(&b, "\nNo problems found (%d checks).\n", len(r.Checks))
	} else {
		fmt.Fprintf(&b, "\n%d problem(s) found (%d checks).\n", n, len(r.Checks))
	}
	return b.String()
}
