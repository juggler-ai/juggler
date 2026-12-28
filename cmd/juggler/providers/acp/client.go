//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"os"
	"strings"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
)

// Client implements provider.Provider for an ACP agent. It is the config
// template — how to run the agent (spec) plus the directories it runs in —
// while the per-conversation state (the live subprocess and session id) lives
// on each conversation handle returned by OpenConversation. The agent is
// located lazily when a turn first runs, so listing and initialization never
// depend on it being present.
type Client struct {
	spec        AgentSpec
	model       string // the selected model id, "" when only listing
	workingDir  string // where the agent spawns: the bound workspace, or the project
	projectRoot string // the project: where acp.json is read from, wherever the agent runs
	// switchModel, when set, gives the model option value a conversation of
	// this client selects for another of the provider's model ids, false for
	// one it cannot carry on under (conversation.SwitchModel).
	switchModel func(model string) (string, bool)
}

// NewClient is the initializer of this package's own provider, whose models
// are the agents configured in acp.json (parseModelID). It does no agent
// resolution — that is deferred to the first turn — so a stale or placeholder
// model (as passed when merely listing models) never fails init.
func NewClient(cfg provider.Config) (provider.Provider, error) {
	c := NewAgentClient(cfg, AgentSpec{})
	name, model := parseModelID(cfg.Model)
	root := c.projectRoot
	c.spec = AgentSpec{
		Provider: providerName,
		Agent:    name,
		Title:    name,
		Command:  func() (Command, error) { return resolveAgent(root, name) },
		Model:    model,
		Approver: DeclineAll,
		AuthHint: func() msg.Message {
			return msg.New("The ACP agent {agent} isn't signed in. Sign it in the way its own documentation describes, then try again.", "agent", name)
		},
		SessionOptions: func(info SessionInfo) {
			if key, ok := agentModelsKey(root, name); ok {
				saveSessionInfo(key, info)
			}
		},
	}
	// Another of the same agent's models is selected in its live sessions.
	// The agent's own name is not: there is no "its own model" to select back.
	c.switchModel = func(id string) (string, bool) {
		agent, value := parseModelID(id)
		return value, agent == name && value != ""
	}
	return c, nil
}

// parseModelID reads one of this provider's model ids. A bare agent name runs
// that agent on whatever model it starts with (its own, or the one its options
// name); "<agent>/<model>" runs it on one of the models it lists. The settings
// form refuses a "/" in an agent name, but a model value may hold several, so
// only the first one divides the two.
func parseModelID(id string) (agent, model string) {
	if i := strings.IndexByte(id, '/'); i >= 0 {
		return id[:i], id[i+1:]
	}
	return id, ""
}

// NewAgentClient is a Client that runs the agent spec describes, for a
// provider built on this package.
func NewAgentClient(cfg provider.Config, spec AgentSpec) *Client {
	// The agent spawns where the conversation's work is, but its configuration
	// comes from the project: acp.json lives in <project>/.juggler/, which a
	// workspace (a worktree, a scratch copy) has no copy of. The two are the
	// same directory for a conversation bound to the project itself.
	root := projectDir(cfg.ProjectPath)
	workingDir := root
	if cfg.WorkspaceRoot != "" {
		workingDir = cfg.WorkspaceRoot
	}
	return &Client{
		spec:        spec,
		model:       cfg.Model,
		workingDir:  workingDir,
		projectRoot: root,
	}
}

// projectDir is the root used to locate the per-project acp.json. The
// authoritative source is the project the server has open (cfgProjectPath, from
// Server.ProjectPath()); it falls back to the process cwd only when no project
// is carried (e.g. model-listing calls that pass a bare Config).
func projectDir(cfgProjectPath string) string {
	if cfgProjectPath != "" {
		return cfgProjectPath
	}
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return ""
}

// Name returns the provider's registry name.
func (c *Client) Name() string {
	if c.spec.Provider != "" {
		return c.spec.Provider
	}
	return providerName
}

// ListModelsWithInfo returns, for each enabled agent in the merged acp.json
// (global + per-project), a model named for the agent, then one per model the
// agent was last seen to offer (models_cache.go), as "<agent>/<model>" with
// that model's reasoning levels. A provider built on this package lists its
// own models instead. Listing never runs an agent, so an agent never seen
// lists only its own name. Context window is unknown (0 → the UI shows
// nothing rather than a guess).
func (c *Client) ListModelsWithInfo(_ context.Context) ([]provider.ModelInfo, error) {
	merged, err := loadMergedConfig(c.projectRoot)
	if err != nil {
		return []provider.ModelInfo{}, nil
	}
	names := enabledAgentNames(c.projectRoot)
	models := make([]provider.ModelInfo, 0, len(names))
	for _, name := range names {
		models = append(models, provider.ModelInfo{
			ID:          name,
			DisplayName: name,
			FromAPI:     false,
		})
		ac := merged[name]
		if ac.untrusted {
			continue
		}
		for _, m := range savedModels(modelsKey(ac)) {
			label := m.Name
			if label == "" {
				label = m.Value
			}
			models = append(models, provider.ModelInfo{
				ID:                   name + "/" + m.Value,
				DisplayName:          name + " · " + label,
				ThinkingLevels:       m.ThinkingLevels,
				DefaultThinkingLevel: m.DefaultThinkingLevel,
			})
		}
	}
	return models, nil
}

// agentModelsKey is the key the models the agent name offers are saved under
// (modelsKey), false for an agent that is not configured or not trusted.
func agentModelsKey(projectRoot, name string) (string, bool) {
	merged, err := loadMergedConfig(projectRoot)
	if err != nil {
		return "", false
	}
	ac, ok := merged[name]
	if !ok || ac.untrusted {
		return "", false
	}
	return modelsKey(ac), true
}

var _ provider.ConversationProvider = (*Client)(nil)

// OpenConversation returns a fresh ACP conversation handle bound to this
// client. The agent is located and spawned lazily on the first Submit, so an
// unknown/misconfigured agent surfaces as a clear turn error rather than
// failing to open.
func (c *Client) OpenConversation(_ context.Context, convID string) (provider.Conversation, error) {
	return newConversation(c, convID), nil
}
