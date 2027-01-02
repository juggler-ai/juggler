//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"

	"juggler/internal/atomicio"
	"juggler/internal/userpaths"
)

// A project's .juggler/acp.json can arrive with a cloned repository, and each
// entry in it is a command line Juggler runs when a conversation picks that
// agent — under the name of a global agent too, which a project entry
// replaces. So a project agent runs only once the user has trusted it: its
// fingerprint (project, name, command, args, env and session options, the
// last since they can choose the agent's mode) is recorded in
// <ConfigDir>/acp-trust.json, which no repository can write. Changing any of
// those makes it a different agent, and it waits to be trusted again. Global
// entries are the user's own and are never gated. The same scheme as MCP's
// project servers (mcp/trust.go).

// trustFileName is the trust store's filename under the config dir.
const trustFileName = "acp-trust.json"

// untrustedMessage is why an untrusted project agent is not run, as a turn and
// the settings row report it.
const untrustedMessage = "not run: this agent comes from the project's .juggler/acp.json — trust it in Settings → ACP agents to run it"

// trustSlot serialises read-modify-write of the trust store within this
// process: a writer holds the one slot for the duration.
var trustSlot = make(chan struct{}, 1)

type trustStore struct {
	Trusted []string `json:"trusted"`
}

func trustPath() string {
	return filepath.Join(userpaths.ConfigDir(), trustFileName)
}

// trustFingerprint identifies one project agent as it would run. JSON encoding
// sorts map keys, so the same env and options always hash the same.
func trustFingerprint(projectRoot, name string, ac AgentConfig) string {
	data, _ := json.Marshal(struct {
		Project string            `json:"project"`
		Name    string            `json:"name"`
		Command string            `json:"command"`
		Args    []string          `json:"args"`
		Env     map[string]string `json:"env"`
		Options map[string]string `json:"options"`
		// Left out when unset, so entries already trusted stay trusted.
		ToolOverrides *ToolOverrides `json:"toolOverrides,omitempty"`
	}{filepath.Clean(projectRoot), name, ac.Command, ac.Args, ac.Env, ac.Options, ac.ToolOverrides})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// readTrusted returns the trusted fingerprints. A missing or unreadable store
// trusts nothing.
func readTrusted() map[string]bool {
	out := map[string]bool{}
	data, err := atomicio.RobustReadFile(trustPath())
	if err != nil {
		return out
	}
	var store trustStore
	if json.Unmarshal(data, &store) != nil {
		return out
	}
	for _, fp := range store.Trusted {
		out[fp] = true
	}
	return out
}

// addTrusted records fingerprints in the store.
func addTrusted(fingerprints ...string) error {
	if len(fingerprints) == 0 {
		return nil
	}
	trustSlot <- struct{}{}
	defer func() { <-trustSlot }()
	have := readTrusted()
	store := trustStore{Trusted: []string{}}
	for fp := range have {
		store.Trusted = append(store.Trusted, fp)
	}
	for _, fp := range fingerprints {
		if !have[fp] {
			store.Trusted = append(store.Trusted, fp)
			have[fp] = true
		}
	}
	slices.Sort(store.Trusted)
	data, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		return err
	}
	return atomicio.WriteFile(trustPath(), append(data, '\n'), 0o600)
}

// trustProjectAgent trusts the project agent name as its entry stands now.
func trustProjectAgent(projectRoot, name string) error {
	if projectRoot == "" {
		return fmt.Errorf("no project loaded")
	}
	cfg, err := readConfigFile(projectConfigPath(projectRoot))
	if err != nil {
		return err
	}
	ac, ok := cfg.Agents[name]
	if !ok {
		return fmt.Errorf("no project acp agent named %q", name)
	}
	return addTrusted(trustFingerprint(projectRoot, name, ac))
}

// trustAuthored trusts the project entries in next whose fingerprint differs
// from prev — the ones the user has just written, so has seen. An entry carried
// over unchanged is not trusted by being saved alongside an edit to another
// one: the settings UI writes the whole map on every change.
func trustAuthored(projectRoot string, prev, next map[string]AgentConfig) error {
	var fps []string
	for name, ac := range next {
		fp := trustFingerprint(projectRoot, name, ac)
		if old, ok := prev[name]; ok && trustFingerprint(projectRoot, name, old) == fp {
			continue
		}
		fps = append(fps, fp)
	}
	return addTrusted(fps...)
}
