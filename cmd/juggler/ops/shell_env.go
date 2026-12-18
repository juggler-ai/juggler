//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"maps"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"

	"juggler/cmd/juggler/projectenv"
)

// applyProjectEnv gives cmd the variables the user set for this project (see
// package projectenv), on top of the server's own environment. Every command a
// shell op starts goes through here, after cmd.Dir is set.
//
// They are read from the PROJECT, not the tree the command runs in: a
// workspace is a checkout of the project, and its own .juggler/ — if a branch
// carries one — is not the user's.
//
// With nothing set, cmd.Env stays nil and the command inherits the server's
// environment exactly as it always would.
func (ops *ShellOperations) applyProjectEnv(cmd *exec.Cmd) {
	overrides := withSessionEnv(projectenv.Overrides(ops.scope.ProjectRoot()))
	if len(overrides) == 0 {
		return
	}
	cmd.Env = shellEnv(cmd, envWithOverrides(os.Environ(), overrides, runtime.GOOS == "windows"), overrides)
}

// ProjectEnv is the environment of a program the user runs in the project at
// projectRoot — a terminal's shell: the server's own environment with extra set
// over it, the session's variables (SetSessionEnv) and the project's over those
// (so a user can override even what is set for them), and what the program's
// shell needs on top.
func ProjectEnv(cmd *exec.Cmd, projectRoot string, extra map[string]string) []string {
	overrides := withSessionEnv(projectenv.Overrides(projectRoot))
	merged := make(map[string]string, len(extra)+len(overrides))
	for k, v := range extra {
		merged[k] = v
	}
	for k, v := range overrides {
		merged[k] = v
	}
	return shellEnv(cmd, envWithOverrides(os.Environ(), merged, runtime.GOOS == "windows"), overrides)
}

// sessionEnv holds the variables the session sets for every command and
// terminal it starts (SetSessionEnv). A process serves one session, so one map
// is the whole of it.
var sessionEnv atomic.Pointer[map[string]string]

// SetSessionEnv sets the variables the session gives every command a shell op
// starts and every terminal: what describes the session to a program run in
// it, such as where its web previews are mounted. A project's own variables
// override them.
func SetSessionEnv(env map[string]string) {
	m := maps.Clone(env)
	sessionEnv.Store(&m)
}

// withSessionEnv returns project, the project's variables, over the session's
// (SetSessionEnv). With no session variables it is project itself.
func withSessionEnv(project map[string]string) map[string]string {
	session := sessionEnv.Load()
	if session == nil || len(*session) == 0 {
		return project
	}
	merged := maps.Clone(*session)
	maps.Copy(merged, project)
	return merged
}

// envWithOverrides returns base with overrides set, each replacing any entry of
// the same name — case-insensitively where names are, as on Windows. Anything a
// particular shell needs on top is shellEnv's, in the platform's shell_ops file.
func envWithOverrides(base []string, overrides map[string]string, foldNames bool) []string {
	same := func(a, b string) bool { return a == b }
	if foldNames {
		same = strings.EqualFold
	}
	overridden := func(name string) bool {
		for k := range overrides {
			if same(k, name) {
				return true
			}
		}
		return false
	}

	out := make([]string, 0, len(base)+len(overrides))
	for _, kv := range base {
		name, _, _ := strings.Cut(kv, "=")
		if !overridden(name) {
			out = append(out, kv)
		}
	}

	names := make([]string, 0, len(overrides))
	for k := range overrides {
		names = append(names, k)
	}
	slices.Sort(names)
	for _, k := range names {
		out = append(out, k+"="+overrides[k])
	}
	return out
}
