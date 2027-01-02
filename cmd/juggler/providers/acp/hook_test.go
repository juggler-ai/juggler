//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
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
		if err := host.publish([]provider.ToolDefinition{{Name: "bash", InputSchema: json.RawMessage(`{"type":"object"}`)}}); err != nil {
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
			if code := RunHook(strings.NewReader(c.input), &out, io.Discard); code != 0 || out.String() != c.out {
				t.Fatalf("exit %d, out %q", code, out.String())
			}
		})
	}

	t.Run("a refusal exits with the configured status", func(t *testing.T) {
		byStatus := *overrides
		byStatus.ExitCode = 2
		t.Setenv(toolsEnv, publish(t, &byStatus))
		var out, errOut strings.Builder
		code := RunHook(strings.NewReader(`{"toolCall":{"name":"run_command"}}`), &out, &errOut)
		want := `{"decision":"deny","reason":"Use bash, not run_command."}` + "\n"
		if code != 2 || out.String() != want || errOut.String() != want {
			t.Fatalf("exit %d, out %q, errOut %q", code, out.String(), errOut.String())
		}

		out.Reset()
		errOut.Reset()
		if code := RunHook(strings.NewReader(`{"toolCall":{"name":"read_file"}}`), &out, &errOut); code != 0 || out.String()+errOut.String() != "" {
			t.Fatalf("an allowed call: exit %d, out %q, errOut %q", code, out.String(), errOut.String())
		}
	})

	t.Run("says nothing outside Juggler", func(t *testing.T) {
		t.Setenv(toolsEnv, "")
		var out strings.Builder
		if code := RunHook(strings.NewReader(`{"toolCall":{"name":"run_command"}}`), &out, io.Discard); code != 0 || out.String() != "" {
			t.Fatalf("exit %d, out %q", code, out.String())
		}
	})

	t.Run("overrides that could not refuse are rejected", func(t *testing.T) {
		replace := map[string]string{"a": "b"}
		for _, o := range []*ToolOverrides{
			{Replace: replace, Reply: "x"},
			{Replace: replace, ToolNameField: "x"},
			{ExitCode: -1},
			{ExitCode: 256},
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

	t.Run("an agent without overrides stays trusted", func(t *testing.T) {
		// What the fingerprint hashed before there were overrides.
		sum := sha256.Sum256([]byte(`{"project":".","name":"agy","command":"agy","args":null,"env":null,"options":null}`))
		agent := AgentConfig{Command: "agy"}
		if got := trustFingerprint(".", "agy", agent); got != hex.EncodeToString(sum[:]) {
			t.Fatalf("fingerprint = %s, want it unchanged", got)
		}
		agent.ToolOverrides = &ToolOverrides{}
		if got := trustFingerprint(".", "agy", agent); got == hex.EncodeToString(sum[:]) {
			t.Fatal("fingerprint ignores toolOverrides")
		}
	})

	t.Run("an agent served no tools gets the environment unchanged", func(t *testing.T) {
		t.Setenv(toolsEnv, "/inherited")
		want := append(os.Environ(), "A=b")
		if env := agentEnv(Command{Env: map[string]string{"A": "b"}}); !slices.Equal(env, want) {
			t.Fatalf("env ends %v, want only the configured A=b added", env[len(want)-1:])
		}
	})

	t.Run("a served agent's tool file replaces an inherited one", func(t *testing.T) {
		t.Setenv(toolsEnv, "/inherited")
		env := agentEnv(Command{toolFile: "/t/tools.json"})
		if env[len(env)-1] != toolsEnv+"=/t/tools.json" {
			t.Fatalf("env ends %s, want the tool file", env[len(env)-1])
		}
	})

	t.Run("a served agent is told where juggler is, and keeps its PATH", func(t *testing.T) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv(exeEnv, "")
		configured := map[string]string{"PATH": "/configured"}
		env := agentEnv(Command{toolFile: "/t/tools.json", Env: configured})
		if !slices.Contains(env, exeEnv+"="+exe) {
			t.Errorf("env has no %s=%s", exeEnv, exe)
		}
		// The last PATH given is the one the process gets.
		var path string
		for _, kv := range env {
			if name, value, _ := strings.Cut(kv, "="); strings.EqualFold(name, "PATH") {
				path = value
			}
		}
		if path != "/configured" {
			t.Errorf("PATH = %q, want it untouched", path)
		}
	})
}
