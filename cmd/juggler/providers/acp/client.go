//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"os"
	"sync"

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
}

// NewClient is the initializer of this package's own provider, whose models
// are the agents configured in acp.json, each its own model. It does no agent
// resolution — that is deferred to the first turn — so a stale or placeholder
// model (as passed when merely listing models) never fails init.
func NewClient(cfg provider.Config) (provider.Provider, error) {
	c := NewAgentClient(cfg, AgentSpec{})
	// A model id names an agent, and may name one of its models too.
	name, model := splitModelID(cfg.Model)
	root := c.projectRoot
	c.spec = AgentSpec{
		Provider: providerName,
		Agent:    name,
		Title:    name,
		Model:    model,
		Command:  func() (Command, error) { return resolveAgent(root, name) },
		Approver: ApproveAll,
		AuthHint: func() msg.Message {
			return msg.New("The ACP agent {agent} isn't signed in. Sign it in the way its own documentation describes, then try again.", "agent", name)
		},
	}
	return c, nil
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

// ListModelsWithInfo returns each enabled agent in the merged acp.json (global
// + per-project) under its configured name, which runs it on its own default
// model, followed by one entry for each model the agent advertises. The models
// come from starting each agent once, without a prompt, so an agent that is
// missing or will not start is listed by its name alone. A project's entry is
// not started until the user has written or probed its launch configuration,
// since a repository can supply the command. A provider built on this package
// lists its own models instead. Context window is unknown (0 → the UI shows
// nothing rather than a guess).
func (c *Client) ListModelsWithInfo(ctx context.Context) ([]provider.ModelInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	merged, projectAgents, err := loadScopedConfig(c.projectRoot)
	if err != nil {
		return nil, err
	}
	names := enabledNames(merged)
	results := make([][]provider.ModelInfo, len(names))
	var agents sync.WaitGroup
	for i, name := range names {
		agent := merged[name]
		if _, project := projectAgents[name]; project && !discoveryApproved(c.projectRoot, agent) {
			results[i] = []provider.ModelInfo{{ID: name, DisplayName: name}}
			continue
		}
		agents.Go(func() {
			results[i] = c.discoverModels(ctx, name, agent)
		})
	}
	agents.Wait()
	var models []provider.ModelInfo
	for _, result := range results {
		models = append(models, result...)
	}
	return models, nil
}

var _ provider.ConversationProvider = (*Client)(nil)

// OpenConversation returns a fresh ACP conversation handle bound to this
// client. The agent is located and spawned lazily on the first Submit, so an
// unknown/misconfigured agent surfaces as a clear turn error rather than
// failing to open.
func (c *Client) OpenConversation(_ context.Context, convID string) (provider.Conversation, error) {
	return newConversation(c, convID), nil
}
