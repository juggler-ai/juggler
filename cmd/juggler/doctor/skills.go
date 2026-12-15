//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"path/filepath"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
)

// Skills and hooks that do not parse or validate are listed in their settings
// pages with the reason, and otherwise do nothing: a broken skill is never
// offered to the agent, and a broken hook never runs.
func init() {
	Register(Check{ID: "skills", Run: func(_ context.Context, env Env) []Finding {
		return skillFindings(core.ListSkills(env.Project))
	}})
	Register(Check{ID: "hooks", Run: func(_ context.Context, env Env) []Finding {
		if env.ConfigDir == "" {
			return nil
		}
		return hookFindings(core.ListUserHooks(filepath.Join(env.ConfigDir, "hooks")))
	}})
}

// skillFindings reports each skill folder that does not parse or validate,
// once per folder: the home folder opened as a project lists the user's skills
// under both scopes.
func skillFindings(skills []core.Skill) []Finding {
	var out []Finding
	seen := map[string]bool{}
	for _, s := range skills {
		if s.Error == "" || seen[s.Path] {
			continue
		}
		seen[s.Path] = true
		name := s.Name
		if name == "" {
			name = filepath.Base(s.Path)
		}
		out = append(out, Finding{
			ID:       "skills.broken:" + s.Path,
			Severity: SeverityError,
			Title:    msg.New("The {name} skill is broken: {error}", "name", name, "error", s.Error),
			Detail:   msg.New("The agent is never offered it until it is corrected."),
			Path:     filepath.Join(s.Path, "SKILL.md"),
			Fix:      &FixHint{Kind: "edit-file", Description: msg.New("Correct the frontmatter of its SKILL.md")},
		})
	}
	return out
}

// hookFindings reports each hook file that does not parse or validate.
func hookFindings(hooks []core.UserHook) []Finding {
	var out []Finding
	for _, h := range hooks {
		if h.Error == "" {
			continue
		}
		out = append(out, Finding{
			ID:       "hooks.broken:" + h.Path,
			Severity: SeverityError,
			Title:    msg.New("The {name} hook is broken: {error}", "name", h.Name, "error", h.Error),
			Detail:   msg.New("It never runs until it is corrected."),
			Path:     h.Path,
			Fix:      &FixHint{Kind: "edit-file", Description: msg.New("Correct its frontmatter, or fix it in the Hooks settings page")},
		})
	}
	return out
}
