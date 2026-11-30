//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"context"
	"net/http"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
)

// DecisionModelAPI serves the decision model the user chose for tasks that want
// one in place of the cheap model, such as Auto-approve's review of a parked
// tool call.
//
// Whether the choice can serve right now depends on the live provider list the
// server holds, so the server hands that in as resolve.
type DecisionModelAPI struct {
	store *core.DecisionModelStore
	// resolve answers the decision model to use now, or ok=false when the
	// choice is missing or cannot serve.
	resolve func(ctx context.Context) (core.ModelRef, bool)
}

// NewDecisionModelAPI creates a DecisionModelAPI. A nil store makes the PUT
// route report the feature unavailable rather than fail, and the GET route
// report nothing chosen.
func NewDecisionModelAPI(store *core.DecisionModelStore, resolve func(ctx context.Context) (core.ModelRef, bool)) *DecisionModelAPI {
	return &DecisionModelAPI{store: store, resolve: resolve}
}

// HandleGet returns the decision model chosen for tasks that want one.
//
// `explicit` is whether the user has chosen one, and `provider`/`model` say
// which. `available` is whether that choice can serve right now, which is what a
// caller deciding between this model and the cheap one needs: a choice that is
// stored but cannot serve reports explicit:true, available:false, so the
// settings row can say so instead of silently showing a model that is not used.
// With nothing chosen the body is just {explicit:false}, which the UI shows as
// the cheap model being used.
func (api *DecisionModelAPI) HandleGet(w http.ResponseWriter, r *http.Request) {
	var stored core.ModelRef
	if api.store != nil {
		stored, _ = api.store.Load()
	}
	if stored.Provider == "" || stored.Model == "" {
		WriteJSON(w, r, 0, map[string]any{"explicit": false, "available": false})
		return
	}
	_, available := api.resolve(r.Context())
	WriteJSON(w, r, 0, map[string]any{
		"explicit":  true,
		"provider":  stored.Provider,
		"model":     stored.Model,
		"available": available,
	})
}

// ChatOnlyError reports why providerName cannot be chosen where a model has to
// hold a conversation — a default or cheap model, a generateText call — or nil
// when it can. The pickers already leave decision-only providers out; this is
// the same rule for a caller that goes straight to the API, so a model that
// cannot chat is refused at the choice rather than failing wherever it is next
// used. An unknown provider is not refused here: whether it exists is a
// different question with its own answer at each route.
func ChatOnlyError(providerName string) error {
	if info, found := provider.GetProviderInfo(providerName); found && !info.Chats() {
		return msg.NewError("{provider} only answers decisions and cannot hold a conversation", "provider", providerName)
	}
	return nil
}

// HandleSet persists the decision model.
// Body: {"provider": "...", "model": "..."}. An empty provider and model clears
// the choice, so the cheap model is used again.
//
// A provider that offers no decisions is refused: storing it would be accepted
// and then never used, and the settings row would show a model that does
// nothing.
func (api *DecisionModelAPI) HandleSet(w http.ResponseWriter, r *http.Request) {
	if api.store == nil {
		WriteMessageError(w, r, http.StatusServiceUnavailable, msg.New("Decision model is not available"))
		return
	}
	req, ok := DecodeJSON[core.ModelRef](w, r)
	if !ok {
		return
	}
	if req.Provider != "" || req.Model != "" {
		if req.Provider == "" || req.Model == "" {
			WriteMessageError(w, r, http.StatusBadRequest, msg.New("A decision model needs both a provider and a model"))
			return
		}
		if info, found := provider.GetProviderInfo(req.Provider); !found || !info.Decisions {
			WriteMessageError(w, r, http.StatusBadRequest, msg.New("{provider} does not offer decision models", "provider", req.Provider))
			return
		}
	}
	if err := api.store.Save(req); err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't save decision model: {detail}", "detail", err.Error()))
		return
	}
	WriteSuccess(w, r, nil)
}
