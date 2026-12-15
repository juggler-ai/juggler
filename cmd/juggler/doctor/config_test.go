//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// configEnv is an Env over fresh temporary folders, with JUGGLER_CONFIG_DIR
// pointed at its config folder for the stores that resolve it themselves.
func configEnv(t *testing.T) Env {
	t.Helper()
	root := t.TempDir()
	project := filepath.Join(root, "project")
	env := Env{
		ConfigDir:     filepath.Join(root, "config"),
		CacheDir:      filepath.Join(root, "config", "cache"),
		Project:       project,
		ProjectShared: filepath.Join(project, ".juggler"),
		ProjectState:  filepath.Join(project, ".juggler"),
	}
	for _, d := range []string{env.CacheDir, env.ProjectShared} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("JUGGLER_CONFIG_DIR", env.ConfigDir)
	return env
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestDoctorConfigFiles(t *testing.T) {
	const secret = "sk-ant-SECRET-do-not-print"
	cases := []struct {
		name     string
		dir      func(Env) string
		file     string
		content  string
		wantID   string // prefix; "" means no problem
		severity Severity
		want     string // in the title's English
	}{
		{"valid settings", func(e Env) string { return e.ConfigDir }, "settings.json", `{"a": 1}`, "", "", ""},
		{"empty credentials are fine", func(e Env) string { return e.ConfigDir }, "credentials.json", "", "", "", ""},
		{"broken credentials name the position, not the key", func(e Env) string { return e.ConfigDir },
			"credentials.json", "{\n  \"anthropic\": \"" + secret + "\",\n}", "config.parse:", SeverityError, "line 3, column 1"},
		{"the column counts characters, not bytes", func(e Env) string { return e.ConfigDir },
			"settings.json", "{\n  \"a\": \"ééééé\", \"b\": 1,,\n}", "config.parse:", SeverityError, "line 2, column 24"},
		{"an extension's settings one folder down", func(e Env) string { return filepath.Join(e.ConfigDir, "extension-config", "abc") },
			"config.json", `{"x": }`, "config.parse:", SeverityError, "config.json"},
		{"broken trust store", func(e Env) string { return e.ConfigDir }, "mcp-trust.json", `{"trusted": [`, "config.parse:", SeverityError, "mcp-trust.json"},
		{"broken cache file is a warning", func(e Env) string { return e.CacheDir }, "recents.json", `[1,,2]`, "config.parse:", SeverityWarn, "recents.json"},
		{"empty project mcp.json loads no server", func(e Env) string { return e.ProjectShared }, "mcp.json", "  \n", "config.empty:", SeverityError, "no MCP server"},
		{"quarantined copy", func(e Env) string { return e.ConfigDir }, "accounts.json.corrupt", "x", "config.corrupt:", SeverityWarn, "damaged copy of accounts.json"},
		{"env file with a bad name", func(e Env) string { return e.ProjectShared }, "env.json", `{"BAD-NAME": "` + secret + `"}`, "config.env:", SeverityError, "BAD-NAME"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := configEnv(t)
			if err := os.MkdirAll(tc.dir(env), 0o755); err != nil {
				t.Fatal(err)
			}
			writeFile(t, filepath.Join(tc.dir(env), tc.file), tc.content)

			findings := checkConfigFiles(context.Background(), env)
			wire, _ := json.Marshal(findings)
			if strings.Contains(string(wire), secret) {
				t.Fatalf("a finding quotes the file's contents: %s", wire)
			}
			if brief := FormatForAgent(Report{Findings: findings}); strings.Contains(brief, secret) {
				t.Fatalf("the agent brief quotes the file's contents: %s", brief)
			}
			if tc.wantID == "" {
				if len(findings) != 1 || findings[0].Severity != SeverityOK {
					t.Fatalf("want one OK finding, got %s", wire)
				}
				return
			}
			var got *Finding
			for i := range findings {
				if strings.HasPrefix(findings[i].ID, tc.wantID) {
					got = &findings[i]
				}
			}
			if got == nil {
				t.Fatalf("no %s finding in %s", tc.wantID, wire)
			}
			if got.Severity != tc.severity {
				t.Errorf("severity = %s, want %s", got.Severity, tc.severity)
			}
			if title := got.Title.English(); !strings.Contains(title, tc.want) {
				t.Errorf("title %q does not contain %q", title, tc.want)
			}
			// A config file can hold keys, and the read scope keeps the model
			// from them: its repair is the user's, never the agent's.
			if !strings.HasPrefix(tc.dir(env), env.CacheDir) && got.Fix != nil && got.Fix.Kind == "edit-file" && tc.file != "mcp.json" {
				t.Errorf("a config file's repair is offered to the agent: %+v", got.Fix)
			}
		})
	}
}

// The home folder opened as a project has the config folder as its .juggler:
// each file in it is still parsed, and reported, once.
func TestDoctorConfigFolderReachedTwiceIsScannedOnce(t *testing.T) {
	home := t.TempDir()
	cfg := filepath.Join(home, ".juggler")
	if err := os.MkdirAll(cfg, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(cfg, "settings.json"), `{"a":1,,}`)
	env := Env{ConfigDir: cfg, Project: home, ProjectShared: cfg + string(filepath.Separator), ProjectState: cfg}
	if got := checkConfigFiles(context.Background(), env); len(got) != 1 {
		t.Errorf("want one finding for the broken file, got %d: %+v", len(got), got)
	}
	if user, project := commandDirs(env); project != "" || user != filepath.Join(cfg, "commands") {
		t.Errorf("commandDirs = %q, %q; want the user folder once", user, project)
	}
}

func TestDoctorConfigEnvParseErrorReportedOnce(t *testing.T) {
	env := configEnv(t)
	writeFile(t, filepath.Join(env.ProjectShared, "env.json"), `{"A": `)
	findings := checkConfigFiles(context.Background(), env)
	if len(findings) != 1 || !strings.HasPrefix(findings[0].ID, "config.parse:") {
		t.Errorf("an env file that does not parse should be one parse finding, got %+v", findings)
	}
}
