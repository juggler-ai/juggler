//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"context"
	"net/http"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
)

// EnrichModelAPI serves the model the composer's Enrich button rewrites
// prompts with.
//
// What the choice resolves to depends on the live provider list and the
// default model, which the server holds, so it hands in resolve (the model
// Enrich would use now) and serves (whether an explicit choice can serve).
type EnrichModelAPI struct {
	store   *core.EnrichModelStore
	resolve func(ctx context.Context) (core.ModelRef, bool)
	serves  func(ctx context.Context) bool
}

// NewEnrichModelAPI creates an EnrichModelAPI. A nil store makes the PUT route
// report the feature unavailable and the GET route report Automatic.
func NewEnrichModelAPI(store *core.EnrichModelStore, resolve func(ctx context.Context) (core.ModelRef, bool), serves func(ctx context.Context) bool) *EnrichModelAPI {
	return &EnrichModelAPI{store: store, resolve: resolve, serves: serves}
}

// HandleGet returns the enrich model.
//
// With a choice stored: {explicit:true, provider, model, thinking?, available},
// available saying whether it can serve now — a stale choice is still
// reported, so the settings row can say Automatic is standing in for it.
// Otherwise {explicit:false, autoResolved?:{provider, model}}, autoResolved
// being the default model Automatic currently means, absent when there is none.
func (api *EnrichModelAPI) HandleGet(w http.ResponseWriter, r *http.Request) {
	var stored core.ModelRef
	if api.store != nil {
		stored, _ = api.store.Load()
	}
	if stored.Provider != "" && stored.Model != "" {
		body := map[string]any{
			"explicit":  true,
			"provider":  stored.Provider,
			"model":     stored.Model,
			"available": api.serves(r.Context()),
		}
		if stored.Thinking != "" {
			body["thinking"] = stored.Thinking
		}
		WriteJSON(w, r, 0, body)
		return
	}
	body := map[string]any{"explicit": false}
	if ref, ok := api.resolve(r.Context()); ok {
		body["autoResolved"] = map[string]any{"provider": ref.Provider, "model": ref.Model}
	}
	WriteJSON(w, r, 0, body)
}

// HandleSet persists the enrich model.
// Body: {"provider": "...", "model": "...", "thinking"?: "..."}. An empty
// provider or model clears the choice, reverting to Automatic.
func (api *EnrichModelAPI) HandleSet(w http.ResponseWriter, r *http.Request) {
	if api.store == nil {
		WriteMessageError(w, r, http.StatusServiceUnavailable, msg.New("Enrich model is not available"))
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
	if err := api.store.Save(req); err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't save enrich model: {detail}", "detail", err.Error()))
		return
	}
	WriteSuccess(w, r, nil)
}
