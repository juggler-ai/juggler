//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"fmt"
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"

	"juggler/cmd/juggler/projectenv"
)

// A token written into mcp.json is committed with the project's copy, so a
// value may name a variable instead: ${NAME}, or ${NAME:-fallback} for one that
// may be unset. Variables come from the environment Juggler gives the commands
// it runs — its own, overlaid with the env.json files projectenv merges, so a
// secret can live in the project's git-excluded .juggler/env.local.json. Only
// the ${…} form is read; a bare $ is literal. Expansion happens at each start,
// so an edited env file applies at the next restart, and the trust fingerprint
// is taken over the unexpanded text, so it names variables, never secrets.

// varRef matches ${NAME} and ${NAME:-fallback}.
var varRef = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)(:-([^}]*))?\}`)

// expandConfig returns cfg with every ${…} in its url, headers, args and env
// values replaced. A variable that is unset, with no fallback, is an error
// naming every such variable, so the server is not started with a hole where
// its token should be.
func expandConfig(cfg ServerConfig, projectRoot string) (ServerConfig, error) {
	overrides := projectenv.Overrides(projectRoot)
	lookup := func(name string) (string, bool) {
		if v, ok := overrides[name]; ok {
			return v, true
		}
		return os.LookupEnv(name)
	}
	missing := map[string]bool{}
	expand := func(s string) string {
		if !strings.Contains(s, "${") {
			return s
		}
		return varRef.ReplaceAllStringFunc(s, func(ref string) string {
			m := varRef.FindStringSubmatch(ref)
			if v, ok := lookup(m[1]); ok && v != "" {
				return v
			}
			if m[2] != "" {
				return m[3]
			}
			missing[m[1]] = true
			return ""
		})
	}

	out := cfg
	out.URL = expand(cfg.URL)
	if cfg.Headers != nil {
		out.Headers = make(map[string]string, len(cfg.Headers))
		for k, v := range cfg.Headers {
			out.Headers[k] = expand(v)
		}
	}
	if cfg.Args != nil {
		out.Args = make([]string, len(cfg.Args))
		for i, a := range cfg.Args {
			out.Args[i] = expand(a)
		}
	}
	if cfg.Env != nil {
		out.Env = make(map[string]string, len(cfg.Env))
		for k, v := range cfg.Env {
			out.Env[k] = expand(v)
		}
	}
	if len(missing) > 0 {
		names := slices.Sorted(maps.Keys(missing))
		return cfg, fmt.Errorf("not started: %s not set — set it in the Environment pin (this project's local file keeps it out of git) or in Juggler's own environment", strings.Join(names, ", "))
	}
	return out, nil
}
