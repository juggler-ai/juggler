//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"context"
	"errors"
	"net/http"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
)

// ModelTierAPI serves the models an agent can ask for by tier rather than by
// id — the standard and advanced models — and answers what a tier or a named
// model resolves to for an agent that asked.
//
// What a tier resolves to when nothing is pinned, and whether the agent may ask
// at all, come from the live provider list and the settings the server holds,
// so the server hands those in as resolveTier and resolveAgent.
type ModelTierAPI struct {
	stores map[core.ModelTier]*core.ModelTierStore
	// resolveDefault answers the default model, which a settings row reads a
	// tier's Auto against.
	resolveDefault func(ctx context.Context) (core.ModelRef, bool)
	// resolveTier answers the model tier resolves to for a thread on caller.
	resolveTier func(ctx context.Context, tier core.ModelTier, caller core.ModelRef) (core.ResolvedModel, bool)
	// resolveAgent answers the model an agent's spec resolves to, or the
	// refusal to give the agent.
	resolveAgent func(ctx context.Context, spec string, caller core.ModelRef) (core.ResolvedModel, error)
	// resolveSpec answers the same for a spec the user wrote, held to no rule
	// about how far agents may choose.
	resolveSpec func(ctx context.Context, spec string, caller core.ModelRef) (core.ResolvedModel, error)
}

// NewModelTierAPI creates a ModelTierAPI over the given tier stores. A tier
// whose store is nil reports Auto on GET and is unavailable on PUT.
func NewModelTierAPI(
	stores []*core.ModelTierStore,
	resolveDefault func(ctx context.Context) (core.ModelRef, bool),
	resolveTier func(ctx context.Context, tier core.ModelTier, caller core.ModelRef) (core.ResolvedModel, bool),
	resolveAgent func(ctx context.Context, spec string, caller core.ModelRef) (core.ResolvedModel, error),
	resolveSpec func(ctx context.Context, spec string, caller core.ModelRef) (core.ResolvedModel, error),
) *ModelTierAPI {
	byTier := map[core.ModelTier]*core.ModelTierStore{}
	for _, s := range stores {
		if s != nil {
			byTier[s.Tier()] = s
		}
	}
	return &ModelTierAPI{stores: byTier, resolveDefault: resolveDefault, resolveTier: resolveTier, resolveAgent: resolveAgent, resolveSpec: resolveSpec}
}

// HandleGet returns tier's model. When the user has pinned one it is returned
// as-is (explicit:true), dials included. Otherwise `autoResolved` names what
// the tier resolves to for a thread on the default model — a fallback
// included, since that is what such a thread gets — or is omitted when nothing
// does, so the row can show a plain "Auto".
func (api *ModelTierAPI) HandleGet(tier core.ModelTier) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var stored core.ModelRef
		if store := api.stores[tier]; store != nil {
			stored, _ = store.Load()
		}
		if stored.Provider != "" && stored.Model != "" {
			body := map[string]any{"explicit": true, "provider": stored.Provider, "model": stored.Model}
			if stored.Thinking != "" {
				body["thinking"] = stored.Thinking
			}
			if stored.ServiceTier != "" {
				body["serviceTier"] = stored.ServiceTier
			}
			WriteJSON(w, r, 0, body)
			return
		}
		body := map[string]any{"explicit": false}
		primary, _ := api.resolveDefault(r.Context())
		if ref, ok := api.resolveTier(r.Context(), tier, primary); ok {
			body["autoResolved"] = map[string]any{"provider": ref.Provider, "model": ref.Model}
		}
		WriteJSON(w, r, 0, body)
	}
}

// HandleSet persists tier's model.
// Body: {"provider": "...", "model": "...", "thinking": "...", "serviceTier": "..."}
// — thinking and serviceTier are optional. An empty provider/model clears the
// choice, reverting to Auto.
func (api *ModelTierAPI) HandleSet(tier core.ModelTier) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		store := api.stores[tier]
		if store == nil {
			unavailable := msg.New("Advanced model is not available")
			if tier == core.ModelTierStandard {
				unavailable = msg.New("Standard model is not available")
			}
			WriteMessageError(w, r, http.StatusServiceUnavailable, unavailable)
			return
		}
		req, ok := DecodeJSON[core.ModelRef](w, r)
		if !ok {
			return
		}
		if err := ChatOnlyError(req.Provider); err != nil {
			WriteErr(w, r, http.StatusBadRequest, err)
			return
		}
		if err := store.Save(req); err != nil {
			failed := msg.New("Couldn't save advanced model: {detail}", "detail", err.Error())
			if tier == core.ModelTierStandard {
				failed = msg.New("Couldn't save standard model: {detail}", "detail", err.Error())
			}
			WriteMessageError(w, r, http.StatusInternalServerError, failed)
			return
		}
		WriteSuccess(w, r, nil)
	}
}

// resolveRequest is the body of POST /api/models/resolve.
type resolveRequest struct {
	// Spec is what the agent passed: "cheap", "standard", "advanced",
	// "default", or a model the user named.
	Spec string `json:"spec"`
	// Caller is the model the asking thread runs on.
	Caller core.ModelRef `json:"caller"`
	// ForUser marks a spec the user wrote — a user command's `model:` — which
	// the rule for how far agents may choose does not apply to.
	ForUser bool `json:"forUser,omitempty"`
}

// ModelCandidatesError is the refusal for a model name that matched more than
// one model: the refusal text for the model that asked, plus the "provider/id"
// candidates, which HandleResolve also returns on their own so a message for
// the user can list them in its own words.
type ModelCandidatesError struct {
	Text       string
	Candidates []string
}

func (e *ModelCandidatesError) Error() string { return e.Text }

// HandleResolve answers the model a spec resolves to, for code that runs in
// the engine (new_conversation, a user command run in a thread).
//
// A refusal is an answer, not a failure of the route: it comes back with 200 as
// {"refusal": "...", "candidates"?: [...]}. The refusal is English written for
// the model that asked, which a tool returns to it as its error; candidates,
// present when the name was ambiguous, are the "provider/id" pairs it could
// have meant. Otherwise the body is the model,
// {provider, model, thinking?, serviceTier?, fallback?}, fallback being the
// sentence for the model that asked when the model only stands in for the
// spec (core.ResolvedModel).
func (api *ModelTierAPI) HandleResolve(w http.ResponseWriter, r *http.Request) {
	req, ok := DecodeJSON[resolveRequest](w, r)
	if !ok {
		return
	}
	resolve := api.resolveAgent
	if req.ForUser {
		resolve = api.resolveSpec
	}
	ref, err := resolve(r.Context(), req.Spec, req.Caller)
	if err != nil {
		body := map[string]any{"refusal": err.Error()}
		var ambiguous *ModelCandidatesError
		if errors.As(err, &ambiguous) {
			body["candidates"] = ambiguous.Candidates
		}
		WriteJSON(w, r, 0, body)
		return
	}
	WriteJSON(w, r, 0, ref)
}
