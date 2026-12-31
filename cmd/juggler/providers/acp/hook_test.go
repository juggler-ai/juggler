//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

func TestHook(t *testing.T) {
	// publish writes the tool file a thread serving bash would, under overrides.
	publish := func(t *testing.T, overrides *ToolOverrides) string {
		t.Helper()
		host, err := newToolHost()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(host.close)
		host.overrides = overrides
		if err := host.publish([]provider.ToolDefinition{{Name: "bash"}}); err != nil {
			t.Fatal(err)
		}
		return host.file
	}
	overrides := &ToolOverrides{
		ToolNameField: "toolCall.name",
		Reply:         `{"decision":"deny","reason":"Use {replacement}, not {original}."}`,
		Replace:       map[string]string{"run_command": "bash", "write_to_file": "write"},
	}

	for _, c := range []struct {
		name      string
		overrides *ToolOverrides
		input     string
		out       string
	}{
		{
			name: "a listed tool is refused for its replacement", overrides: overrides,
			input: `{"toolCall":{"name":"run_command"}}`,
			out:   `{"decision":"deny","reason":"Use bash, not run_command."}` + "\n",
		},
		{name: "a tool not listed is allowed", overrides: overrides, input: `{"toolCall":{"name":"read_file"}}`},
		{name: "a replacement not served is allowed", overrides: overrides, input: `{"toolCall":{"name":"write_to_file"}}`},
		{name: "a call with no name there is allowed", overrides: overrides, input: `{"tool_name":"run_command"}`},
		{name: "input it cannot read is allowed", overrides: overrides, input: "not json"},
		{name: "no overrides, no refusals", input: `{"toolCall":{"name":"run_command"}}`},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv(toolsEnv, publish(t, c.overrides))
			var out strings.Builder
			if code := RunHook(strings.NewReader(c.input), &out); code != 0 || out.String() != c.out {
				t.Fatalf("exit %d, out %q", code, out.String())
			}
		})
	}

	t.Run("says nothing outside Juggler", func(t *testing.T) {
		t.Setenv(toolsEnv, "")
		var out strings.Builder
		if code := RunHook(strings.NewReader(`{"toolCall":{"name":"run_command"}}`), &out); code != 0 || out.String() != "" {
			t.Fatalf("exit %d, out %q", code, out.String())
		}
	})

	t.Run("overrides that could not refuse are rejected", func(t *testing.T) {
		replace := map[string]string{"a": "b"}
		for _, o := range []*ToolOverrides{
			{Replace: replace, Reply: "x"},
			{Replace: replace, ToolNameField: "x"},
		} {
			if o.check() == nil {
				t.Errorf("accepted %+v", o)
			}
		}
		for _, o := range []*ToolOverrides{nil, {}, overrides} {
			if err := o.check(); err != nil {
				t.Errorf("%+v: %v", o, err)
			}
		}
	})

	t.Run("only an agent served Juggler's tools is marked", func(t *testing.T) {
		t.Setenv(toolsEnv, "/inherited")
		env := agentEnv(Command{ToolOverrides: &ToolOverrides{}, Env: map[string]string{"A": "b"}})
		if !slices.Contains(env, "A=b") || env[len(env)-1] != toolsEnv+"=" {
			t.Fatalf("env = %v, want the mark cleared last", env[len(env)-2:])
		}
		env = agentEnv(Command{toolFile: "/t/tools.json"})
		if env[len(env)-1] != toolsEnv+"=/t/tools.json" {
			t.Fatalf("env ends %s, want the mark", env[len(env)-1])
		}
	})

	t.Run("a served agent finds this juggler first on PATH", func(t *testing.T) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		// The last PATH given is the one the process gets.
		path := func(env []string) string {
			var got string
			for _, kv := range env {
				if name, value, _ := strings.Cut(kv, "="); strings.EqualFold(name, "PATH") {
					got = value
				}
			}
			return got
		}
		configured := map[string]string{"PATH": "/configured"}
		want := filepath.Dir(exe) + string(os.PathListSeparator) + "/configured"
		if got := path(agentEnv(Command{toolFile: "/t/tools.json", Env: configured})); got != want {
			t.Errorf("PATH = %q, want %q", got, want)
		}
		if got := path(agentEnv(Command{Env: configured})); got != "/configured" {
			t.Errorf("PATH = %q, want it untouched for an agent served no tools", got)
		}
	})
}
