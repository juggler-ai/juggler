//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"encoding/json"
	"strings"

	"juggler/cmd/juggler/providers/provider"
)

// Approver decides how to answer an agent's session/request_permission call —
// the one client callback that stays live during an ACP turn (see doc.go) —
// when there is no user to ask: a turn whose context carries no
// provider.UserAsker, such as a hidden call. With one, the request is put to
// the user instead (askUser). A provider picks its Approver with its
// AgentSpec: ApproveAll for the agents configured in acp.json, DeclineAll for
// an agent that must not act unasked.
type Approver interface {
	Approve(req PermissionRequest) PermissionOutcome
}

// PermissionRequest is the decision the agent is asking the client to make. The
// raw tool call is passed through verbatim so an Approver can inspect it
// without this package owning the agent's tool schema.
type PermissionRequest struct {
	ToolCall json.RawMessage
	Options  []permissionOption
}

// PermissionOutcome is an Approver's decision: pick one of the offered option
// ids, or decline (Selected == false → the agent sees "cancelled").
type PermissionOutcome struct {
	Selected bool
	OptionID string
}

// permissionOption is one choice the agent offers. Kind is one of allow_once,
// allow_always, reject_once, reject_always.
type permissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

// requestPermissionParams is the session/request_permission payload.
type requestPermissionParams struct {
	SessionID string             `json:"sessionId"`
	ToolCall  json.RawMessage    `json:"toolCall"`
	Options   []permissionOption `json:"options"`
}

// permissionResponse is our reply. Outcome.Outcome is "selected" (with
// OptionID) or "cancelled".
type permissionResponse struct {
	Outcome permissionOutcomeWire `json:"outcome"`
}

type permissionOutcomeWire struct {
	Outcome  string `json:"outcome"`
	OptionID string `json:"optionId,omitempty"`
}

// permission option kinds.
const (
	kindAllowOnce   = "allow_once"
	kindAllowAlways = "allow_always"
	kindRejectOnce  = "reject_once"
)

// granted reports whether outcome lets the agent go ahead: an option was
// selected and it is not one of the reject kinds.
func granted(outcome PermissionOutcome, options []permissionOption) bool {
	if !outcome.Selected {
		return false
	}
	for _, o := range options {
		if o.OptionID == outcome.OptionID {
			return !strings.HasPrefix(strings.ToLower(o.Kind), "reject")
		}
	}
	return true
}

// askUser answers a permission request through the turn's asker, carrying the
// Juggler tool call it amounts to (spec.ToolCall), so Juggler's own rules rule
// on it and the user is asked only what they would ask. It returns the
// outcome — the option chosen; a decline, never an approval, for none; and
// ACP's "cancelled" when the turn ended first — with how it was answered.
func askUser(ts *turnState, spec AgentSpec, req PermissionRequest) (PermissionOutcome, provider.AskAnswer) {
	var tc struct {
		Kind string `json:"kind"`
	}
	_ = json.Unmarshal(req.ToolCall, &tc)
	ask := provider.Ask{Title: permissionSubject(req.ToolCall), Kind: tc.Kind, Agent: spec.Title}
	for _, o := range req.Options {
		ask.Options = append(ask.Options, provider.AskOption{ID: o.OptionID, Label: o.Name, Kind: o.Kind})
	}
	translate := spec.ToolCall
	if translate == nil {
		translate = StandardToolCall
	}
	if call, ok := translate(req.ToolCall); ok {
		ask.Call = &provider.AskCall{Tool: call.Tool, Input: call.Input}
	}
	answer, err := ts.asker(ts.ctx, ask)
	if err != nil {
		return PermissionOutcome{Selected: false}, provider.AskAnswer{}
	}
	for _, o := range req.Options {
		if answer.OptionID != "" && o.OptionID == answer.OptionID {
			return PermissionOutcome{Selected: true, OptionID: answer.OptionID}, answer
		}
	}
	return DeclineAll.Approve(req), answer
}

// permissionSubject is what a permission request is about, for the
// transcript: the tool call's title, else its kind.
func permissionSubject(toolCall json.RawMessage) string {
	var tc struct {
		Title string `json:"title"`
		Kind  string `json:"kind"`
	}
	_ = json.Unmarshal(toolCall, &tc)
	switch {
	case strings.TrimSpace(tc.Title) != "":
		return strings.TrimSpace(tc.Title)
	case tc.Kind != "":
		return tc.Kind
	default:
		return "an action"
	}
}

// ApproveAll approves every request by selecting an "allow" option. It prefers
// allow_once over allow_always, and falls back to the first offered option if
// the agent labels none as an allow kind. With no options it declines. The
// user pointed juggler at this agent, so juggler is the trust boundary and
// auto-approval keeps a self-contained agent unblocked; each approval is shown
// in the transcript as it happens.
var ApproveAll Approver = allowApprover{}

type allowApprover struct{}

// DeclineAll declines every request, selecting the agent's reject_once option,
// for an agent that must not act unasked: with nobody there to ask, Juggler
// does not answer on the user's behalf. It never
// selects reject_always, which would leave a standing rule in the agent's own
// settings; with no reject_once it declines by cancelling. Each decline is
// shown in the transcript as it happens.
var DeclineAll Approver = declineApprover{}

type declineApprover struct{}

func (declineApprover) Approve(req PermissionRequest) PermissionOutcome {
	for _, o := range req.Options {
		if strings.EqualFold(o.Kind, kindRejectOnce) {
			return PermissionOutcome{Selected: true, OptionID: o.OptionID}
		}
	}
	return PermissionOutcome{Selected: false}
}

func (allowApprover) Approve(req PermissionRequest) PermissionOutcome {
	if opt, ok := pickAllowOption(req.Options); ok {
		return PermissionOutcome{Selected: true, OptionID: opt}
	}
	return PermissionOutcome{Selected: false}
}

// pickAllowOption chooses the option to select: an allow_once if present, else
// an allow_always, else the first non-reject option. Reports ok=false when no
// options were offered, or when every option is a reject kind (nothing to
// allow) — the caller declines in that case.
func pickAllowOption(options []permissionOption) (string, bool) {
	if len(options) == 0 {
		return "", false
	}
	var allowAlways, firstNonReject string
	for _, o := range options {
		switch strings.ToLower(o.Kind) {
		case kindAllowOnce:
			return o.OptionID, true
		case kindAllowAlways:
			if allowAlways == "" {
				allowAlways = o.OptionID
			}
		}
		if firstNonReject == "" && !strings.HasPrefix(strings.ToLower(o.Kind), "reject") {
			firstNonReject = o.OptionID
		}
	}
	if allowAlways != "" {
		return allowAlways, true
	}
	if firstNonReject != "" {
		return firstNonReject, true
	}
	// Every option is a reject kind: there is nothing to "allow", so decline
	// rather than auto-select a reject (which the agent could read as a
	// deliberate choice). The caller maps ok=false to a cancelled outcome.
	return "", false
}
