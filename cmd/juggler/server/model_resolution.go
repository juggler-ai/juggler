//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/server/handlers"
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

// resolveEnrichModel returns the concrete model the composer's Enrich button
// uses, in enrichModelFor's order, plus whether there is one.
func (s *Server) resolveEnrichModel(ctx context.Context) (core.ModelRef, bool) {
	s.awaitProvidersReady(ctx)
	var stored core.ModelRef
	if s.enrichModelStore != nil {
		if loaded, err := s.enrichModelStore.Load(); err == nil {
			stored = loaded
		}
	}
	defaultRef := func() core.ModelRef {
		ref, _ := s.resolveDefaultModel(ctx)
		return ref
	}
	return enrichModelFor(s.cachedProviders(), stored, defaultRef)
}

// enrichModelServes reports whether the user's explicit enrich choice can serve
// right now, for the settings row; false when nothing is chosen.
func (s *Server) enrichModelServes(ctx context.Context) bool {
	if s.enrichModelStore == nil {
		return false
	}
	stored, err := s.enrichModelStore.Load()
	if err != nil || stored.Provider == "" || stored.Model == "" {
		return false
	}
	s.awaitProvidersReady(ctx)
	_, ok := liveModelMatchIn(s.cachedProviders(), stored.Provider, stored.Model)
	return ok
}

// tierModelStore is the store holding the user's choice for tier, or nil when
// it could not be opened.
func (s *Server) tierModelStore(tier core.ModelTier) *core.ModelTierStore {
	switch tier {
	case core.ModelTierStandard:
		return s.standardModelStore
	case core.ModelTierAdvanced:
		return s.advancedModelStore
	}
	return nil
}

// resolveTierModel returns the concrete model the standard or advanced tier
// resolves to for a thread running on caller, in tierModelFor's order, plus
// whether there is one.
func (s *Server) resolveTierModel(ctx context.Context, tier core.ModelTier, caller core.ModelRef) (core.ResolvedModel, bool) {
	s.awaitProvidersReady(ctx)
	var stored core.ModelRef
	if store := s.tierModelStore(tier); store != nil {
		if loaded, err := store.Load(); err == nil {
			stored = loaded
		}
	}
	defaultRef := func() core.ModelRef {
		ref, _ := s.resolveDefaultModel(ctx)
		return ref
	}
	return tierModelFor(tier, s.cachedProviders(), provider.GetProviderInfo, stored, caller, defaultRef)
}

// The model specs an agent may pass in place of a model id. Every other spec
// is read as a model the user named (namedModelFor).
const (
	modelSpecCheap    = "cheap"
	modelSpecStandard = string(core.ModelTierStandard)
	modelSpecAdvanced = string(core.ModelTierAdvanced)
	modelSpecDefault  = "default"
)

// resolveAgentModel answers the model an agent asked a thread or conversation
// it starts to run on: resolveModelSpec, held to the user's AgentModelChoice.
// Enforced here rather than in each tool, so create_thread and
// new_conversation cannot drift apart. It is a spending preference, not a
// boundary: engine code runs with the user's authority, and a user command
// resolves its `model:` through resolveModelSpec, which this rule does not
// hold.
func (s *Server) resolveAgentModel(ctx context.Context, spec string, caller core.ModelRef) (core.ResolvedModel, error) {
	spec = strings.TrimSpace(spec)
	choice := core.AgentModelChoiceCheapStandard
	if s.settings != nil {
		choice = s.settings.get().Models.AgentModelChoice()
	}
	if err := agentChoiceRefusal(choice, spec); err != nil {
		return core.ResolvedModel{}, err
	}
	return s.resolveModelSpec(ctx, spec, caller)
}

// resolveModelSpec answers the model a spec names: a tier name, "default", or
// a model named by id or display name. caller is the model the asking thread
// runs on, which an unset tier resolves to (tierModelFor) and which settles a
// name two providers list.
//
// It applies no rule about who may ask. A user command the user wrote is
// resolved through this directly; an agent's request goes through
// resolveAgentModel. The errors are written to be read by a model as well as a
// person: English, saying what to pass instead, and a name nothing matches
// lists only the few models that come close, never the catalogue.
func (s *Server) resolveModelSpec(ctx context.Context, spec string, caller core.ModelRef) (core.ResolvedModel, error) {
	spec = strings.TrimSpace(spec)
	switch spec {
	case "":
		return core.ResolvedModel{}, errors.New("no model named")
	case modelSpecCheap:
		if ref, ok := s.resolveCheapModel(ctx, caller); ok {
			return core.ResolvedModel{ModelRef: ref}, nil
		}
		return core.ResolvedModel{}, errors.New("the user has no cheap model available; leave `model` unset")
	case modelSpecDefault:
		if ref, _ := s.resolveDefaultModel(ctx); ref.Provider != "" && ref.Model != "" {
			return core.ResolvedModel{ModelRef: ref}, nil
		}
		return core.ResolvedModel{}, errors.New("no default model is available; leave `model` unset")
	case modelSpecStandard, modelSpecAdvanced:
		if resolved, ok := s.resolveTierModel(ctx, core.ModelTier(spec), caller); ok {
			return resolved, nil
		}
		return core.ResolvedModel{}, fmt.Errorf("no %s model is available; leave `model` unset", spec)
	}

	s.awaitProvidersReady(ctx)
	ref, candidates := namedModelFor(s.cachedProviders(), spec, caller)
	if ref.Provider != "" {
		return core.ResolvedModel{ModelRef: ref}, nil
	}
	tiers := `or one of "cheap", "standard", "advanced", "default"`
	if len(candidates) == 0 {
		return core.ResolvedModel{}, fmt.Errorf("no available model matches %q; pass a model the user named exactly, %s", spec, tiers)
	}
	return core.ResolvedModel{}, &handlers.ModelCandidatesError{
		Text:       fmt.Sprintf("%q matches no single available model; pass one of %s exactly, %s", spec, strings.Join(candidates, ", "), tiers),
		Candidates: candidates,
	}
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
