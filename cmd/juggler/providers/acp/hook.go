//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"juggler/internal/jlog"
)

// HookCommand is the subcommand for an agent's tool hook: `juggler acp-hook`.
const HookCommand = "acp-hook"

// toolsEnv holds the tool file path in the environment of an agent served tools.
const toolsEnv = "JUGGLER_ACP_TOOLS"

// exeEnv holds this program's path in the environment of an agent served tools.
const exeEnv = "JUGGLER_EXE"

// ToolOverrides configures the tools served to an agent, and which of the
// agent's own tools [RunHook] refuses.
type ToolOverrides struct {
	// ToolNameField is the dotted path to the tool name in the hook's input,
	// such as "toolCall.name".
	ToolNameField string `json:"toolNameField,omitempty"`
	// Reply is the hook output that refuses a call. {original} is replaced by
	// the agent's tool name and {replacement} by Juggler's, both JSON-string
	// escaped.
	Reply string `json:"reply,omitempty"`
	// Replace maps agent tool names to Juggler tool names. It requires
	// ToolNameField and Reply.
	Replace map[string]string `json:"replace,omitempty"`
}

// check returns an error if Replace is set without ToolNameField and Reply.
func (o *ToolOverrides) check() error {
	if o != nil && len(o.Replace) > 0 && (o.ToolNameField == "" || o.Reply == "") {
		return errors.New("acp: toolOverrides.replace needs toolNameField and reply")
	}
	return nil
}

// RunHook reads a tool hook's input from in and returns the exit code. It
// writes Reply to out for a tool that [ToolOverrides.Replace] maps to a served
// tool. For any other call, or outside an agent served tools, it writes
// nothing.
func RunHook(in io.Reader, out io.Writer) int {
	// Taken whole, so that the agent's write never fails.
	input, readErr := io.ReadAll(in)
	file := os.Getenv(toolsEnv)
	if file == "" || readErr != nil {
		return 0
	}
	var served toolFile
	data, err := os.ReadFile(file) //nolint:gosec // the path Juggler put in the agent's environment
	if err == nil {
		err = json.Unmarshal(data, &served)
	}
	if err != nil {
		jlog.Error("[acp] %s: tool file: %v", HookCommand, err)
		return 0
	}
	o := served.Overrides
	if o == nil {
		return 0
	}
	name := stringAt(input, o.ToolNameField)
	instead, listed := o.Replace[name]
	if !listed || !slices.Contains(served.Tools, instead) {
		return 0
	}
	reply := strings.NewReplacer("{original}", escaped(name), "{replacement}", escaped(instead)).Replace(o.Reply)
	if _, err := fmt.Fprintln(out, reply); err != nil {
		jlog.Error("[acp] %s: %v", HookCommand, err)
		return 1
	}
	return 0
}

// escaped returns s as it reads inside a JSON string.
func escaped(s string) string {
	quoted, _ := json.Marshal(s)
	return string(quoted[1 : len(quoted)-1])
}

// stringAt is the string at the dotted path in a JSON document, or "".
func stringAt(document []byte, path string) string {
	var at any
	if err := json.Unmarshal(document, &at); err != nil {
		return ""
	}
	for _, key := range strings.Split(path, ".") {
		object, _ := at.(map[string]any)
		at = object[key]
	}
	s, _ := at.(string)
	return s
}
