//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/jlog"
)

// acpProtocolVersion is the ACP schema version this client negotiates. ACP is
// young and evolving; this is the version verified against a reference agent in
// the Phase 0 spike. Bump it as the spec settles.
const acpProtocolVersion = 1

// rpcCodeAuthRequired is ACP's auth_required error: the agent will not serve a
// request until the user signs it in.
const rpcCodeAuthRequired = -32000

// --- initialize -------------------------------------------------------------

type initializeParams struct {
	ProtocolVersion    int                `json:"protocolVersion"`
	ClientCapabilities clientCapabilities `json:"clientCapabilities"`
	ClientInfo         implementation     `json:"clientInfo"`
}

// implementation names one end of the connection. The client names itself
// truthfully — Juggler, at the version it is — which is what agent vendors ask
// of an ACP client, and what an agent that serves clients differently would key
// on.
type implementation struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Version string `json:"version"`
}

// clientInfo is Juggler as it introduces itself to an agent.
func clientInfo() implementation {
	return implementation{Name: "juggler", Title: "Juggler", Version: core.Version}
}

// clientCapabilities advertises what the *client* (juggler) will do for the
// agent. It declines fs + terminal so the agent runs fully self-contained, and
// offers no terminal sign-in: the user signs an agent in outside Juggler.
type clientCapabilities struct {
	FS       fsCapability `json:"fs"`
	Terminal bool         `json:"terminal"`
}

type fsCapability struct {
	ReadTextFile  bool `json:"readTextFile"`
	WriteTextFile bool `json:"writeTextFile"`
}

type initializeResult struct {
	ProtocolVersion   int               `json:"protocolVersion"`
	AgentCapabilities agentCapabilities `json:"agentCapabilities"`
	AuthMethods       []authMethod      `json:"authMethods,omitempty"`
}

type agentCapabilities struct {
	// LoadSession reports that the agent serves session/load.
	LoadSession         bool                `json:"loadSession"`
	PromptCapabilities  promptCapabilities  `json:"promptCapabilities"`
	SessionCapabilities sessionCapabilities `json:"sessionCapabilities"`
	Meta                capabilityMeta      `json:"_meta"`
}

// capabilityMeta is what Juggler reads of agentCapabilities._meta: the known
// agents' own ways of taking a system prompt.
type capabilityMeta struct {
	Antigravity struct {
		SystemPrompt struct {
			Append bool `json:"append"`
		} `json:"systemPrompt"`
	} `json:"antigravity"`
}

// systemPromptMeta returns the session/new _meta that gives text as a system
// prompt to an agent with its own field for one, or nil for any other agent.
func (m capabilityMeta) systemPromptMeta(text string) map[string]any {
	if !m.Antigravity.SystemPrompt.Append {
		return nil
	}
	return map[string]any{"antigravity": map[string]any{"systemPrompt": map[string]any{"append": text}}}
}

// sessionCapabilities names the optional session methods the agent serves;
// each is an object, present when it does.
type sessionCapabilities struct {
	Close        *struct{} `json:"close,omitempty"`
	Resume       *struct{} `json:"resume,omitempty"`
	SystemPrompt *struct{} `json:"systemPrompt,omitempty"`
}

// systemPrompt adds to the agent's own instructions.
type systemPrompt struct {
	Mode    string         `json:"mode"`
	Content []contentBlock `json:"content"`
}

// promptCapabilities says which content a prompt may carry beyond text and
// resource links, which every agent takes.
type promptCapabilities struct {
	Image bool `json:"image"`
}

// authMethod is one way the agent can be signed in. Juggler never drives one:
// it only names them, so a refusal can say how the agent expects to be signed
// in.
type authMethod struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// --- session/new ------------------------------------------------------------

type newSessionParams struct {
	Cwd          string        `json:"cwd"`
	MCPServers   []any         `json:"mcpServers"`
	SystemPrompt *systemPrompt `json:"systemPrompt,omitempty"`
	// Meta is for session/new only.
	Meta map[string]any `json:"_meta,omitempty"`
}

type newSessionResult struct {
	SessionID     string         `json:"sessionId"`
	Modes         *sessionModes  `json:"modes,omitempty"`
	ConfigOptions []configOption `json:"configOptions,omitempty"`
}

type setModeParams struct {
	SessionID string `json:"sessionId"`
	ModeID    string `json:"modeId"`
}

// --- session/prompt ---------------------------------------------------------

type promptParams struct {
	SessionID string         `json:"sessionId"`
	Prompt    []contentBlock `json:"prompt"`
}

// contentBlock is one piece of a prompt: text, or an image the agent said it
// takes (promptCapabilities.image), base64 in Data.
type contentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
}

type promptResult struct {
	StopReason string `json:"stopReason"`
	// Usage is the turn's token totals, summed over every model call the
	// agent made for it. Agents that report it put it here; ACP v1 does not
	// define it.
	Usage *promptUsage `json:"usage,omitempty"`
}

// promptUsage is a turn's token totals. Only the output total is read: the
// input totals count every call's prompt, so they say nothing about the
// context.
type promptUsage struct {
	OutputTokens int `json:"outputTokens"`
}

// --- session/cancel (notification) ------------------------------------------

type cancelParams struct {
	SessionID string `json:"sessionId"`
}

// carryOnParams is the request of session/resume and session/load alike.
type carryOnParams struct {
	SessionID string `json:"sessionId"`
	newSessionParams
}

// carryOnResult is their result: the session's options and modes, as a new
// session's are.
type carryOnResult struct {
	Modes         *sessionModes  `json:"modes,omitempty"`
	ConfigOptions []configOption `json:"configOptions,omitempty"`
}

// handshake runs initialize over a freshly-started transport, then carries on
// the session resumeID names — by session/resume where the agent serves it,
// which replays nothing, else by session/load — or, with none to carry on or
// the agent unable to, starts one with session/new. It reports whether it
// carried one on. Then it sets the session up as spec asks: its mode, then its
// model, each selected only from what the agent offers. A session carried on
// has them selected again whatever it reports, since an agent may reset them
// on resume without saying.
//
// A session/load replays the session's history as session/update
// notifications; with no turn in flight they show nothing, which is right —
// the transcript already holds them.
func handshake(ctx context.Context, tr *transport, spec AgentSpec, cwd, resumeID string) (*session, bool, error) {
	initRaw, err := tr.call(ctx, "initialize", initializeParams{
		ProtocolVersion: acpProtocolVersion,
		ClientCapabilities: clientCapabilities{
			FS:       fsCapability{ReadTextFile: false, WriteTextFile: false},
			Terminal: false,
		},
		ClientInfo: clientInfo(),
	})
	if err != nil {
		return nil, false, classify(spec, nil, fmt.Errorf("acp initialize: %w", err))
	}
	var initRes initializeResult
	if err := json.Unmarshal(initRaw, &initRes); err != nil {
		return nil, false, fmt.Errorf("acp initialize: decode result: %w", err)
	}
	if initRes.ProtocolVersion != acpProtocolVersion {
		// Not fatal — most disagreements are backward-compatible — but worth a
		// breadcrumb since the spec is in flux.
		jlog.Info("[acp] agent negotiated protocol version %d (client uses %d)", initRes.ProtocolVersion, acpProtocolVersion)
	}
	caps := initRes.AgentCapabilities

	servers, err := sessionServers(spec.toolSocket, spec.toolToken)
	if err != nil {
		return nil, false, err
	}
	var system *systemPrompt
	if caps.SessionCapabilities.SystemPrompt != nil && spec.instructions != "" {
		system = &systemPrompt{Mode: "append", Content: []contentBlock{{Type: "text", Text: spec.instructions}}}
	}
	params := newSessionParams{Cwd: cwd, MCPServers: servers, SystemPrompt: system}
	s, modes, err := carryOn(ctx, tr, caps, resumeID, params)
	if err != nil {
		if IsAuthRequired(err) {
			return nil, false, classify(spec, initRes.AuthMethods, err)
		}
		jlog.Info("[acp] could not carry on session %s, starting a new one: %v", resumeID, err)
		s = nil
	}
	resumed := s != nil
	// An agent's own field, where it has no standard one. It is sent to a new
	// session only: agy saves the text with the session, and adds a different
	// text sent later beside it.
	if !resumed && system == nil && spec.instructions != "" {
		params.Meta = caps.Meta.systemPromptMeta(spec.instructions)
	}
	if !resumed {
		newRaw, err := tr.call(ctx, "session/new", params)
		if err != nil {
			return nil, false, classify(spec, initRes.AuthMethods, fmt.Errorf("acp session/new: %w", err))
		}
		var ns newSessionResult
		if err := json.Unmarshal(newRaw, &ns); err != nil {
			return nil, false, fmt.Errorf("acp session/new: decode result: %w", err)
		}
		if ns.SessionID == "" {
			return nil, false, errors.New("acp session/new: empty sessionId")
		}
		s, modes = newSession(tr, ns.SessionID), ns.Modes
		s.setOptions(ns.ConfigOptions)
	} else {
		s.markStale(categoryMode, categoryModel, categoryThoughtLevel)
	}
	s.images = caps.PromptCapabilities.Image
	s.authMethods = initRes.AuthMethods
	s.closable = caps.SessionCapabilities.Close != nil

	if err := s.selectMode(ctx, spec.Modes, modes, resumed); err != nil {
		return nil, false, err
	}
	if spec.Model != "" {
		if err := s.pickModel(ctx, spec.Model); err != nil {
			return nil, false, err
		}
	}
	s.adoptThoughtDefault()
	// An agent that takes no system prompt reads them ahead of its first one.
	if !resumed && system == nil && params.Meta == nil {
		s.preamble = spec.instructions
	}
	return s, resumed, nil
}

// carryOn asks the agent to carry on session id: session/resume where it
// serves it, else session/load. It returns no session, and no error, when
// there is none to carry on or the agent can carry on none.
func carryOn(ctx context.Context, tr *transport, caps agentCapabilities, id string, params newSessionParams) (*session, *sessionModes, error) {
	method := ""
	switch {
	case id == "":
	case caps.SessionCapabilities.Resume != nil:
		method = "session/resume"
	case caps.LoadSession:
		method = "session/load"
	}
	if method == "" {
		return nil, nil, nil
	}
	raw, err := tr.call(ctx, method, carryOnParams{id, params})
	if err != nil {
		return nil, nil, fmt.Errorf("acp %s: %w", method, err)
	}
	var res carryOnResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, nil, fmt.Errorf("acp %s: decode result: %w", method, err)
		}
	}
	s := newSession(tr, id)
	s.setOptions(res.ConfigOptions)
	jlog.Info("[acp] carried on session %s (%s)", id, method)
	return s, res.Modes, nil
}

// selectMode selects the first of preferred that the session offers, through
// its mode config option or, for an agent with only the legacy mode list,
// session/set_mode. With none of them offered, the agent keeps its own mode,
// and the log says so. force selects the mode even where the agent reports it
// already set.
func (s *session) selectMode(ctx context.Context, preferred []string, modes *sessionModes, force bool) error {
	if len(preferred) == 0 {
		return nil
	}
	for _, mode := range preferred {
		ok, err := s.setOption(ctx, categoryMode, mode)
		if err != nil {
			return err
		}
		if ok {
			jlog.Info("[acp] session %s runs in mode %q", s.sessionID, mode)
			return nil
		}
		if modes.offers(mode) {
			if force || modes.CurrentModeID != mode {
				if _, err := s.rpc.call(ctx, "session/set_mode", setModeParams{SessionID: s.sessionID, ModeID: mode}); err != nil {
					return fmt.Errorf("acp session/set_mode %s: %w", mode, err)
				}
			}
			jlog.Info("[acp] session %s runs in mode %q", s.sessionID, mode)
			return nil
		}
	}
	jlog.Info("[acp] session %s offers none of the modes %s; the agent keeps its own", s.sessionID, strings.Join(preferred, ", "))
	return nil
}

// IsAuthRequired reports whether err is an agent's refusal to serve a user
// who is not signed in.
func IsAuthRequired(err error) bool {
	var authErr *provider.AuthError
	var rpcErr *rpcError
	return errors.As(err, &authErr) || (errors.As(err, &rpcErr) && rpcErr.Code == rpcCodeAuthRequired)
}

// classify turns an agent's refusal to serve an unauthenticated user into a
// provider.AuthError carrying spec's remediation, which the worker reports as
// a sign-in problem rather than a failed turn, and tells spec the sign-in has
// lapsed. Any other error passes through unchanged. methods are the sign-in
// methods the agent named, when the handshake got that far.
func classify(spec AgentSpec, methods []authMethod, err error) error {
	var rpcErr *rpcError
	if !errors.As(err, &rpcErr) || rpcErr.Code != rpcCodeAuthRequired {
		return err
	}
	if spec.AuthRequired != nil {
		spec.AuthRequired()
	}
	message := strings.TrimSpace(rpcErr.Message)
	if len(methods) > 0 {
		names := make([]string, 0, len(methods))
		for _, m := range methods {
			names = append(names, m.Name)
		}
		message += " (sign-in methods the agent offers: " + strings.Join(names, ", ") + ")"
	}
	out := &provider.AuthError{Provider: spec.Provider, Message: message, Cause: err}
	if spec.AuthHint != nil {
		out.Hint = spec.AuthHint().English()
	}
	return out
}
