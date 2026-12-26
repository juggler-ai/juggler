//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"net/url"
	"strings"

	"juggler/cmd/juggler/providers/provider"
)

// A configured agent's original ID remains the choice that uses its defaults.
const modelIDSeparator = "::acp-model::"

// splitModelID reads a model id of this provider: an agent's name, or an
// agent's name and one of its models.
func splitModelID(id string) (agent, model string) {
	encodedAgent, encodedModel, found := strings.Cut(id, modelIDSeparator)
	if found {
		agent, agentErr := url.QueryUnescape(encodedAgent)
		model, modelErr := url.QueryUnescape(encodedModel)
		if agentErr == nil && modelErr == nil {
			return agent, model
		}
	}
	return id, ""
}

// ConversationModel keeps an agent's running session when only its model changes.
func ConversationModel(providerID, modelID string) string {
	if providerID == providerName {
		agent, _ := splitModelID(modelID)
		return agent
	}
	return modelID
}

// modelInfo is the picker entry for id, with the reasoning levels the agent
// offers in the session options it was read from.
func modelInfo(id, label string, options []configOption) provider.ModelInfo {
	info := provider.ModelInfo{ID: id, DisplayName: label, FromAPI: true}
	if thought, ok := findOption(options, categoryThoughtLevel); ok {
		info.DefaultThinkingLevel = thought.current()
		for _, c := range thought.values() {
			info.ThinkingLevels = append(info.ThinkingLevels, c.Value)
		}
	}
	return info
}

// discoverModels lists the agent name, then the models it advertises, each
// with the reasoning levels it takes. The agent starts once and is moved
// through its models. Whatever goes wrong, the agent is still listed by name.
func (c *Client) discoverModels(ctx context.Context, name string, config AgentConfig) []provider.ModelInfo {
	models := []provider.ModelInfo{{ID: name, DisplayName: name}}
	agent, err := resolveConfiguredAgent(name, config)
	if err != nil {
		return models
	}
	proc, err := spawnAgent(ctx, c.projectRoot, agent)
	if err != nil {
		return models
	}
	tr := newTransport(proc.stdin, proc.stdout, proc.kill, proc.reap)
	tr.start(&probeHandler{tr: tr})
	defer tr.close()
	s, _, err := handshake(ctx, tr, AgentSpec{}, c.projectRoot, "")
	if err != nil || s.applyOptions(ctx, agent.Options) != nil {
		return models
	}
	model, ok := findOption(s.options(), categoryModel)
	if !ok {
		return models
	}
	models[0] = modelInfo(name, name, s.options())
	current := model.current()
	for _, value := range model.values() {
		if value.Value != current {
			if set, err := s.setOption(ctx, categoryModel, value.Value); err != nil {
				if ctx.Err() != nil {
					break
				}
				continue
			} else if !set {
				continue
			}
		}
		label := value.Name
		if label == "" {
			label = value.Value
		}
		models = append(models, modelInfo(url.QueryEscape(name)+modelIDSeparator+url.QueryEscape(value.Value), name+" · "+label, s.options()))
	}
	return models
}
