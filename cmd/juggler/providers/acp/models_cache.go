//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"

	"juggler/internal/atomicio"
	"juggler/internal/userpaths"
)

// The models an agent offers can only be learned by running it, and listing
// models must never run anything: it happens on every provider refresh, under
// a short timeout shared with every other provider. So what an agent was seen
// to offer is saved, and listing reads only that. Two things save it: the
// settings form's "Load options" (Discover, which also learns each model's
// reasoning levels), and every real session, whose options name the models and
// the selected model's levels. Nothing probes in the background.
//
// The list is kept per agent command line — command, args and env, not the
// agent's name or its session options — so renaming an agent keeps it, and
// changing what runs starts it afresh. It lives under CacheDir: regenerable,
// and never written into an acp.json.

// modelsCacheFileName is the saved lists' filename under the cache dir.
const modelsCacheFileName = "acp-models.json"

// savedModel is one model an agent offers, with what is known of its
// reasoning levels (none until a session or a probe has selected it).
type savedModel struct {
	Value                string   `json:"value"`
	Name                 string   `json:"name,omitempty"`
	ThinkingLevels       []string `json:"thinkingLevels,omitempty"`
	DefaultThinkingLevel string   `json:"defaultThinkingLevel,omitempty"`
}

// modelsCacheSlot serialises read-modify-write of the saved lists in-process:
// a reader or writer holds the one slot for the duration.
var modelsCacheSlot = make(chan struct{}, 1)

// modelsChanged is called after a saved list changes. Set once at startup.
var modelsChanged atomic.Pointer[func()]

// SetModelsChangedHook registers fn to hear that the models some agent offers
// changed, so the provider list is recomputed and the picker shows them. The
// server wires it to RefreshProviders. Pass nil to clear.
func SetModelsChangedHook(fn func()) {
	if fn == nil {
		modelsChanged.Store(nil)
		return
	}
	modelsChanged.Store(&fn)
}

func modelsCachePath() string {
	return filepath.Join(userpaths.CacheDir(), modelsCacheFileName)
}

// modelsKey identifies an agent's command line: what decides which models it
// offers. JSON encoding sorts map keys, so the same env always hashes the same.
// Empty args or env hash as absent ones: the settings form sends them empty
// and acp.json leaves them out, and both are the same command line.
func modelsKey(ac AgentConfig) string {
	args, env := ac.Args, ac.Env
	if len(args) == 0 {
		args = nil
	}
	if len(env) == 0 {
		env = nil
	}
	data, _ := json.Marshal(struct {
		Command string            `json:"command"`
		Args    []string          `json:"args"`
		Env     map[string]string `json:"env"`
	}{strings.TrimSpace(ac.Command), args, env})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func readModelsCache() map[string][]savedModel {
	out := map[string][]savedModel{}
	data, err := atomicio.RobustReadFile(modelsCachePath())
	if err != nil {
		return out
	}
	if json.Unmarshal(data, &out) != nil {
		return map[string][]savedModel{}
	}
	return out
}

// savedModels returns the models last seen for the agent with key, in the
// agent's order; nil when none have been.
func savedModels(key string) []savedModel {
	modelsCacheSlot <- struct{}{}
	defer func() { <-modelsCacheSlot }()
	return readModelsCache()[key]
}

// updateSavedModels replaces the list saved under key with what next makes of
// it, and tells the hook when that changed anything. A write that fails only
// loses the list until the agent is seen again.
func updateSavedModels(key string, next func(old []savedModel) []savedModel) {
	modelsCacheSlot <- struct{}{}
	all := readModelsCache()
	old := all[key]
	updated := next(old)
	changed := !reflect.DeepEqual(old, updated)
	if changed {
		if len(updated) == 0 {
			delete(all, key)
		} else {
			all[key] = updated
		}
		data, err := json.MarshalIndent(all, "", "  ")
		if err == nil && os.MkdirAll(filepath.Dir(modelsCachePath()), 0o755) == nil {
			err = atomicio.WriteFile(modelsCachePath(), append(data, '\n'), 0o644)
		}
		changed = err == nil
	}
	<-modelsCacheSlot
	if changed {
		if fn := modelsChanged.Load(); fn != nil {
			(*fn)()
		}
	}
}

// saveDiscovered saves what a probe learned: every model with its levels. A
// probe that learned no models (the agent offers no model option, or refused
// one of the form's options before they were read) changes nothing.
func saveDiscovered(key string, d Discovery) {
	if len(d.Models) == 0 {
		return
	}
	updateSavedModels(key, func([]savedModel) []savedModel {
		out := make([]savedModel, 0, len(d.Models))
		for _, m := range d.Models {
			out = append(out, savedModel{
				Value: m.Value, Name: m.Name,
				ThinkingLevels: m.ThinkingLevels, DefaultThinkingLevel: m.DefaultThinkingLevel,
			})
		}
		return out
	})
}

// saveSessionInfo saves what a session offers: its models, in its order. A
// session reports the levels of its selected model only, so the others keep
// the levels saved before, if they are still offered.
func saveSessionInfo(key string, info SessionInfo) {
	if len(info.Models) == 0 {
		return
	}
	updateSavedModels(key, func(old []savedModel) []savedModel {
		known := make(map[string]savedModel, len(old))
		for _, m := range old {
			known[m.Value] = m
		}
		out := make([]savedModel, 0, len(info.Models))
		for _, c := range info.Models {
			m := savedModel{Value: c.Value, Name: c.Name}
			if c.Value == info.Model {
				m.ThinkingLevels, m.DefaultThinkingLevel = info.ThinkingLevels, info.DefaultThinkingLevel
			} else if k, ok := known[c.Value]; ok {
				m.ThinkingLevels, m.DefaultThinkingLevel = k.ThinkingLevels, k.DefaultThinkingLevel
			}
			out = append(out, m)
		}
		return out
	})
}
