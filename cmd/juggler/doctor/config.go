//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/projectenv"
	"juggler/internal/atomicio"
)

func init() {
	Register(Check{ID: "config", Run: checkConfigFiles})
}

// configDir is one folder whose JSON files the config check parses.
type configDir struct {
	path string
	// cache marks a folder of regenerable files: one that does not parse is a
	// warning, and deleting it is the fix.
	cache bool
	// nested marks a folder of folders, one per owner (an extension's
	// settings): the files one level down are parsed instead.
	nested bool
}

// checkConfigFiles parses every JSON file directly under the config, cache and
// project folders, and the stores kept one folder down. Many of their loaders
// treat a file that does not parse as empty — no MCP servers trusted, no env
// file approved — or only log it, so a stray comma loses settings without a
// word. The scan is by folder rather than by a list of names, so a store added
// later is covered without an edit here.
//
// A folder reached by two routes — the home folder opened as a project, whose
// .juggler is the config folder — is scanned once.
//
// It also reports the damaged copies the credential, account and workspace
// stores set aside as <name>.corrupt, and env files projectenv skips for
// holding a name no shell can carry.
func checkConfigFiles(ctx context.Context, env Env) []Finding {
	dirs := []configDir{
		{path: env.ConfigDir},
		{path: filepathJoin(env.ConfigDir, "extension-config"), nested: true},
		{path: env.CacheDir, cache: true},
		{path: env.ProjectShared},
		{path: env.ProjectState},
		{path: filepathJoin(env.ProjectState, "usage-review")},
	}

	var out []Finding
	broken := map[string]bool{}
	seen := map[string]bool{}
	parsed := 0
	scan := func(dir string, cache bool) {
		if seen[dir] {
			return
		}
		seen[dir] = true
		entries, err := os.ReadDir(dir)
		if err != nil {
			return // a folder that does not exist has nothing to check
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			path := filepath.Join(dir, e.Name())
			switch {
			case strings.HasSuffix(e.Name(), ".corrupt"):
				out = append(out, corruptFinding(path, e))
			case strings.HasSuffix(e.Name(), ".json"):
				parsed++
				if f, bad := parseJSONFile(path, cache); bad {
					broken[path] = true
					out = append(out, f)
				}
			}
		}
	}
	for _, d := range dirs {
		if d.path == "" || ctx.Err() != nil {
			continue
		}
		d.path = filepath.Clean(d.path)
		if !d.nested {
			scan(d.path, d.cache)
			continue
		}
		subs, err := os.ReadDir(d.path)
		if err != nil {
			continue
		}
		for _, sub := range subs {
			if sub.IsDir() {
				scan(filepath.Join(d.path, sub.Name()), d.cache)
			}
		}
	}

	if env.Project != "" {
		out = append(out, envFileFindings(env.Project, broken)...)
	}

	if len(out) == 0 {
		out = append(out, Finding{
			ID:       "config.ok",
			Severity: SeverityOK,
			Title:    msg.New("{count, plural, one {# config file parses} other {All # config files parse}}", "count", parsed),
		})
	}
	return out
}

// filepathJoin is filepath.Join, or "" when dir is "".
func filepathJoin(dir, name string) string {
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, name)
}

// parseJSONFile reports whether path fails to parse, and the finding that says
// so. The finding gives the position of the fault and never the file's text:
// these files hold API keys and tokens.
func parseJSONFile(path string, cache bool) (Finding, bool) {
	data, err := atomicio.RobustReadFile(path)
	if err != nil {
		return Finding{
			ID:       "config.unreadable:" + path,
			Severity: SeverityError,
			Title:    msg.New("{file} cannot be read: {error}", "file", filepath.Base(path), "error", err.Error()),
			Path:     path,
		}, true
	}
	if len(bytes.TrimSpace(data)) == 0 {
		// Every store reads an empty file as empty, except mcp.json, whose
		// loader refuses it and so loads none of the servers beside it.
		if filepath.Base(path) != "mcp.json" {
			return Finding{}, false
		}
		return Finding{
			ID:       "config.empty:" + path,
			Severity: SeverityError,
			Title:    msg.New("{file} is empty, so no MCP server loads", "file", "mcp.json"),
			Path:     path,
			Fix: &FixHint{Kind: "edit-file",
				Description: msg.New("Delete the file, or give it a {servers} object", "servers", `{"mcpServers": {}}`)},
		}, true
	}
	var v any
	err = json.Unmarshal(data, &v)
	if err == nil {
		return Finding{}, false
	}
	var line, col int
	var syn *json.SyntaxError
	if errors.As(err, &syn) {
		// Offset counts the bytes read, the offending one included.
		line, col = position(data, max(syn.Offset-1, 0))
	} else {
		line, col = position(data, int64(len(data)))
	}
	f := Finding{
		ID:   "config.parse:" + path,
		Path: path,
		Title: msg.New("{file} is not valid JSON (line {line}, column {column})",
			"file", filepath.Base(path), "line", line, "column", col),
	}
	if cache {
		f.Severity = SeverityWarn
		f.Detail = msg.New("It is a cache file, which Juggler rebuilds when it is missing")
		f.Fix = &FixHint{Kind: "advice", Description: msg.New("Delete the file")}
	} else {
		// The agent is never asked to open one of these: credentials.json,
		// mcp-oauth.json, accounts.json, mcp.json and the env files hold keys
		// and tokens, and the read scope keeps them from the model on purpose.
		f.Severity = SeverityError
		f.Detail = msg.New("Juggler ignores what this file holds until it parses. It can hold keys, so only you should open it.")
		f.Fix = &FixHint{Kind: "advice", Description: msg.New("Correct the JSON at that position in an editor")}
	}
	return f, true
}

// position is the 1-based line and column of byte offset off in data, the
// column counted in characters, as an editor shows it.
func position(data []byte, off int64) (line, col int) {
	if off > int64(len(data)) {
		off = int64(len(data))
	}
	line, col = 1, 1
	for _, r := range string(data[:off]) {
		if r == '\n' {
			line++
			col = 1
		} else {
			col++
		}
	}
	return line, col
}

// corruptFinding reports a damaged copy a store set aside, kept for manual
// recovery and never cleaned up.
func corruptFinding(path string, e os.DirEntry) Finding {
	when := ""
	if info, err := e.Info(); err == nil {
		when = info.ModTime().Format("2006-01-02")
	}
	return Finding{
		ID:       "config.corrupt:" + path,
		Severity: SeverityWarn,
		Title: msg.New("A damaged copy of {file} was set aside on {date}",
			"file", strings.TrimSuffix(filepath.Base(path), ".corrupt"), "date", when),
		Detail: msg.New("Juggler started a fresh file in its place. The damaged copy is kept so you can recover anything it held."),
		Path:   path,
		Fix:    &FixHint{Kind: "advice", Description: msg.New("Recover what you need from it, then delete it")},
	}
}

// envFileFindings reports env files projectenv skips for a reason other than
// a parse error (already reported by path in broken): a name no shell can
// carry, or a value with a NUL. Its error names the variables, never their
// values.
func envFileFindings(project string, broken map[string]bool) []Finding {
	var out []Finding
	files := projectenv.Resolve(project).Files
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	for _, f := range files {
		if f.Error == "" || broken[f.Path] {
			continue
		}
		out = append(out, Finding{
			ID:       "config.env:" + f.Path,
			Severity: SeverityError,
			Title:    msg.New("{file} is ignored: {error}", "file", filepath.Base(f.Path), "error", f.Error),
			Detail:   msg.New("No command gets any variable from this file until it is corrected"),
			Path:     f.Path,
			Fix:      &FixHint{Kind: "advice", Description: msg.New("Rename or remove the variables it names, in an editor: the file holds their values")},
		})
	}
	return out
}
