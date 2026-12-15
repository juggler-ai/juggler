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

func init() {
	Register(Check{ID: "commands", Run: func(_ context.Context, env Env) []Finding {
		return commandFindings(core.ListUserCommands(commandDirs(env)))
	}})
}

// commandDirs are the user and project command folders of env. The home
// folder opened as a project has the user's folder as its own, which is then
// left out of the project side so each file is reported once.
func commandDirs(env Env) (user, project string) {
	if env.ConfigDir != "" {
		user = filepath.Join(env.ConfigDir, "commands")
	}
	if project = core.ProjectCommandDir(env.Project); project != "" && filepath.Clean(project) == filepath.Clean(user) {
		project = ""
	}
	return user, project
}

// commandFindings reports each slash-command file that does not parse or
// validate: it is listed in the command manager with its error, but typing it
// does nothing.
func commandFindings(cmds []core.UserCommand) []Finding {
	var out []Finding
	for _, c := range cmds {
		if c.Error == "" {
			continue
		}
		out = append(out, Finding{
			ID:       "commands.broken:" + c.Path,
			Severity: SeverityError,
			Title:    msg.New("The /{name} command is broken: {error}", "name", c.Name, "error", c.Error),
			Path:     c.Path,
			Fix:      &FixHint{Kind: "edit-file", Description: msg.New("Correct its frontmatter, or fix it in the Slash commands settings page")},
		})
	}
	return out
}
