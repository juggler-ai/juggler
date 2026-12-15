//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"strings"
	"testing"

	"juggler/cmd/juggler/msg"
)

func TestDoctorRunOrdersAndSurvivesPanics(t *testing.T) {
	checks := []Check{
		{ID: "b", Run: func(context.Context, Env) []Finding {
			return []Finding{{ID: "b.ok", Severity: SeverityOK, Title: msg.New("fine")}}
		}},
		{ID: "a", Run: func(context.Context, Env) []Finding {
			return []Finding{{ID: "a.warn", Severity: SeverityWarn, Title: msg.New("hmm")}}
		}},
		{ID: "c", Run: func(context.Context, Env) []Finding { panic("boom") }},
	}
	rep := runChecks(context.Background(), Env{}, checks)

	var ids []string
	for _, f := range rep.Findings {
		ids = append(ids, f.ID)
	}
	if got, want := strings.Join(ids, ","), "c.crashed,a.warn,b.ok"; got != want {
		t.Errorf("findings order = %s, want %s", got, want)
	}
	if rep.Problems() != 2 {
		t.Errorf("Problems() = %d, want 2", rep.Problems())
	}
	if got := strings.Join(rep.Checks, ","); got != "b,a,c" {
		t.Errorf("Checks = %s, want every check that ran", got)
	}
	if text := FormatText(rep); !strings.Contains(text, "boom") || !strings.Contains(text, "2 problem(s)") {
		t.Errorf("FormatText missing the crash or the count:\n%s", text)
	}
}

// A note is neither a problem nor a pass: the brief must not tell the agent a
// check passed that never ran.
func TestDoctorBriefKeepsNotesApart(t *testing.T) {
	rep := runChecks(context.Background(), Env{}, []Check{
		{ID: "p", Run: func(context.Context, Env) []Finding {
			return []Finding{{ID: "p.pending", Severity: SeverityInfo, Title: msg.New("not checked yet")}}
		}},
		{ID: "q", Run: func(context.Context, Env) []Finding {
			return []Finding{{ID: "q.ok", Severity: SeverityOK, Title: msg.New("fine")}}
		}},
	})
	brief := FormatForAgent(rep)
	if !strings.Contains(brief, "- [info] p.pending: not checked yet") || !strings.Contains(brief, "Passed: fine.") ||
		strings.Contains(brief, "Passed: not checked") || !strings.Contains(brief, "No problems found") {
		t.Errorf("brief:\n%s", brief)
	}
	if rep.Problems() != 0 {
		t.Errorf("a note counted as a problem")
	}
}

func TestDoctorRunExceptLeavesOutTheNamedChecks(t *testing.T) {
	rep := RunExcept(context.Background(), Env{}, "config", "git", "install", "storage", "worktrees", "instructions", "commands", "skills", "hooks")
	for _, id := range rep.Checks {
		switch id {
		case "config", "git", "install", "storage", "worktrees", "instructions", "commands", "skills", "hooks":
			t.Errorf("%s ran", id)
		}
	}
}
