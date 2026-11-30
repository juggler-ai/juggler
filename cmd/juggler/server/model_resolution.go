//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
)

// Model resolution as the server answers it: each method here reads the live
// provider snapshot and the user's stores, waits out startup discovery where
// the answer depends on it, and hands the decision to model_policy.go.

// errNoDecisionModel is why a request for "the decision model" could not be
// served: the user has chosen none, or the one they chose cannot serve right now.
// It is its own value so the endpoint can answer it with a status of its own,
// which a caller falls back from, rather than with the 400 that means the request
// itself was wrong.
var errNoDecisionModel = msg.NewError("no decision model available")

// providerDefaultModels is the registry's ProviderInfo.DefaultModels for a
// provider, as preferredAvailableModel consumes it.
func providerDefaultModels(providerName string) []string {
	info, found := provider.GetProviderInfo(providerName)
	if !found {
		return nil
	}
	return info.DefaultModels
}

// resolveDefaultModel returns the concrete {provider, model, thinking?,
// serviceTier?} a new conversation should be seeded with, plus whether it came
// from an explicit user default. An empty Thinking means the model's default
// level, and an empty ServiceTier means standard serving. A derived default
// (no stored ref) never carries a tier: only an explicit user choice does.
func (s *Server) resolveDefaultModel(ctx context.Context) (core.ModelRef, bool) {
	if stored, err := s.defaultModelStore.Load(); err == nil && stored.Provider != "" && stored.Model != "" {
		return stored, true
	}

	// No explicit default: the answer is derived from the live provider list,
	// which is computed asynchronously at startup (model discovery spawns the
	// claudecode CLI and lists remote models). A tab created in that first
	// moment would otherwise see an empty cache and be seeded with no model,
	// which nothing retargets later. Wait out the discovery window first.
	s.awaitProvidersReady(ctx)
	ref, _ := preferredAvailableModel(s.cachedProviders(), providerDefaultModels)
	return ref, false
}

// liveModelMatch is liveModelMatchIn over the most recent provider snapshot.
func (s *Server) liveModelMatch(providerName, wantID string) (string, bool) {
	return liveModelMatchIn(s.cachedProviders(), providerName, wantID)
}

// resolveCheapModel returns the concrete {provider, model, thinking?} to use for
// out-of-band micro-tasks (auto-naming a tab, plugin generateText), plus whether
// one was resolved at all, from the live provider list and the user's stored
// cheap-model setting, in cheapModelFor's order. Every step reads one snapshot
// of the list, except step 4's default model: resolveDefaultModel reads the
// list again for itself.
//
// The primary ref lets the namer derive a cheap sibling of the conversation's
// own model; the HTTP endpoint passes the resolved default as primary.
func (s *Server) resolveCheapModel(ctx context.Context, primary core.ModelRef) (core.ModelRef, bool) {
	// The live provider list drives both the availability check and the
	// auto-derive validation, so wait out startup discovery once here (a no-op in
	// steady state), exactly as resolveDefaultModel does.
	s.awaitProvidersReady(ctx)

	var stored core.CheapModelSetting
	if s.cheapModelStore != nil {
		if loaded, err := s.cheapModelStore.Load(); err == nil {
			stored = loaded
		}
	}
	defaultRef := func() core.ModelRef {
		ref, _ := s.resolveDefaultModel(ctx)
		return ref
	}
	return cheapModelFor(s.cachedProviders(), provider.GetProviderInfo, stored, primary, defaultRef)
}

// resolveDecisionModel returns the concrete {provider, model} to use wherever a
// decision model is wanted in place of a chat model, plus whether there is one.
//
// There is exactly one way to have one: the user chose it (decisionModelStore)
// and it can serve right now — its provider offers decisions, is available, and
// still lists the model the user did not hide. Nothing is derived. A decision
// model is a different kind of thing from the chat model it stands in for and is
// billed by a different account, so unlike the cheap model it is never guessed
// from the providers merely sitting configured: a user who has not chosen one
// gets the cheap model, as before decision models existed.
//
// A choice that cannot serve is not an error. The caller falls back to the cheap
// model exactly as it does for no choice, because a stale pin (a key removed, a
// model retired) must not switch off the feature it was meant to improve.
func (s *Server) resolveDecisionModel(ctx context.Context) (core.ModelRef, bool) {
	if s.decisionModelStore == nil {
		return core.ModelRef{}, false
	}
	stored, err := s.decisionModelStore.Load()
	if err != nil || stored.Provider == "" || stored.Model == "" {
		return core.ModelRef{}, false
	}
	// The live provider list drives the availability check, so wait out startup
	// discovery once here (a no-op in steady state), as resolveCheapModel does.
	s.awaitProvidersReady(ctx)

	return decisionModelFor(s.cachedProviders(), provider.GetProviderInfo, stored)
}

// resolveModelCapabilities returns one immutable capability snapshot for an
// exact provider/model pair. Published positive live values win. A provider's
// static capability resolver can fill values that are still unknown before
// runtime discovery; the context-only map remains the final fallback.
//
// The snapshot always carries one effective output limit when the context
// window is known: model-reported or catalogued limits win, otherwise the
// shared derived safety reserve is filled in here. Admission charges a
// reserve from the same snapshot fields, so the reserve and the value placed
// on the wire can never diverge.
func (s *Server) resolveModelCapabilities(providerName, model string) provider.ModelCapabilities {
	capabilities, _ := s.resolveModelLimits(providerName, model)
	return capabilities
}

// resolveModelLimits is resolveModelCapabilities together with the provenance
// of its window and output limit: modelLimitsFrom over the most recent provider
// snapshot, the registry and the user's settings.
func (s *Server) resolveModelLimits(providerName, model string) (provider.ModelCapabilities, modelLimitProvenance) {
	info, hasInfo := provider.GetProviderInfo(providerName)
	var userLimits core.ModelLimits
	if s.settings != nil {
		settings := s.settings.get()
		userLimits = settings.ModelLimitsFor(providerName, model)
	}
	return modelLimitsFrom(s.cachedProviders(), info, hasInfo, userLimits, providerName, model)
}
