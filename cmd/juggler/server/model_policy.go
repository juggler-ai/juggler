//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"sort"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/utils"
)

// Model-resolution policy: which model a request gets, decided from a provider
// snapshot alone. Every function here is pure over the []ProviderStatus it is
// handed and the registry lookup it is given, so the policy is tested without a
// server, a store or a wait. The Server methods that read the live snapshot
// and the stores and then ask these are in model_resolution.go.

// providerInfoLookup finds a provider's registry entry, as
// provider.GetProviderInfo does.
type providerInfoLookup func(providerName string) (provider.ProviderInfo, bool)

// defaultProviderPreference ranks providers for the implicit `default` alias
// when the user hasn't configured one. Listed providers win in this order; any
// other available provider follows, ordered by name for determinism. (Provider
// registration order is non-deterministic — ListProviderInfos iterates a map —
// so the preference must impose its own stable ordering.)
var defaultProviderPreference = []string{"claudecode", "openaicodex"}

// preferredAvailableModel returns the (provider, model) for the highest-ranked
// available provider that exposes at least one model, or ok=false when no
// provider is usable. The model is the provider's preferred default
// (defaultModels, normally ProviderInfo.DefaultModels) when one is listed, and
// otherwise its first visible model.
func preferredAvailableModel(providers []ProviderStatus, defaultModels func(providerName string) []string) (core.ModelRef, bool) {
	rank := func(name string) int {
		for i, p := range defaultProviderPreference {
			if p == name {
				return i
			}
		}
		return len(defaultProviderPreference)
	}

	candidates := make([]ProviderStatus, 0, len(providers))
	for _, p := range providers {
		// A provider qualifies only on models the user can actually choose, so
		// one whose whole catalogue is hidden drops out rather than seeding new
		// conversations with a model the menu refuses to offer. A provider that
		// cannot chat drops out for the same reason: the default is a model to
		// hold a conversation on.
		if p.Available && !p.DecisionOnly && firstVisibleModel(p) != "" {
			candidates = append(candidates, p)
		}
	}
	if len(candidates) == 0 {
		return core.ModelRef{}, false
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		ri, rj := rank(candidates[i].Name), rank(candidates[j].Name)
		if ri != rj {
			return ri < rj
		}
		return candidates[i].Name < candidates[j].Name
	})
	best := candidates[0]
	if defaultModels != nil {
		if id := firstListedModel(best, defaultModels(best.Name)); id != "" {
			return core.ModelRef{Provider: best.Name, Model: id}, true
		}
	}
	return core.ModelRef{Provider: best.Name, Model: firstVisibleModel(best)}, true
}

// firstListedModel returns the first of wanted that p lists and the user has
// not hidden, or "". When p's list came from its live catalog, a built-in
// stand-in (FromAPI false) does not count: it is listed whether or not the
// account can call it, and a default is spent without the user choosing it.
func firstListedModel(p ProviderStatus, wanted []string) string {
	live := false
	for _, m := range p.ModelsWithContext {
		if m.FromAPI {
			live = true
			break
		}
	}
	for _, id := range wanted {
		for _, m := range p.ModelsWithContext {
			if m.ID == id && !m.Hidden && (m.FromAPI || !live) {
				return m.ID
			}
		}
	}
	return ""
}

// firstVisibleModel returns the id of the provider's first model the user has
// not hidden, or "" when every one of them is hidden.
func firstVisibleModel(p ProviderStatus) string {
	for _, m := range p.ModelsWithContext {
		if !m.Hidden {
			return m.ID
		}
	}
	return ""
}

// providerAvailableIn reports whether the named provider is present and
// available in providers.
func providerAvailableIn(providers []ProviderStatus, providerName string) bool {
	for _, p := range providers {
		if p.Name == providerName {
			return p.Available
		}
	}
	return false
}

// liveModelMatchIn resolves a provider's cheap-model hint against its live model
// list, returning the concrete model id to send. It matches an exact id first,
// then falls back to a prefix match so a family hint ("claude-haiku-4-5") lands
// on the dated id the API actually publishes ("claude-haiku-4-5-20251001").
// ok=false when the provider is unavailable or exposes no matching model.
func liveModelMatchIn(providers []ProviderStatus, providerName, wantID string) (string, bool) {
	if wantID == "" {
		return "", false
	}
	for _, p := range providers {
		if p.Name != providerName {
			continue
		}
		if !p.Available {
			return "", false
		}
		// Hidden models are skipped in both passes: the cheap-model hint is
		// resolved on the user's behalf, so it must never land on a model they
		// turned off.
		for _, m := range p.ModelsWithContext {
			if m.ID == wantID && !m.Hidden {
				return m.ID, true
			}
		}
		for _, m := range p.ModelsWithContext {
			if strings.HasPrefix(m.ID, wantID) && !m.Hidden {
				return m.ID, true
			}
		}
		return "", false
	}
	return "", false
}

// lowestThinkingLevelIn returns the first of a live model's advertised thinking
// levels, which are listed least effort first, or "" when it advertises none.
func lowestThinkingLevelIn(providers []ProviderStatus, providerName, modelID string) string {
	for _, p := range providers {
		if p.Name != providerName {
			continue
		}
		for _, m := range p.ModelsWithContext {
			if m.ID == modelID && len(m.ThinkingLevels) > 0 {
				return m.ThinkingLevels[0]
			}
		}
	}
	return ""
}

// cheapTierIn resolves a provider's advertised cheap-model hint against
// its live list. ok=false when the provider names no cheap tier, is
// unavailable, or publishes nothing matching the hint.
//
// The tier runs at the model's lowest advertised reasoning level. Sending no
// level leaves the provider's own default in force, and that default can be its
// maximum (GLM's is max) — a micro-task bounded in seconds then spends the
// bound thinking and never answers.
func cheapTierIn(providers []ProviderStatus, infoOf providerInfoLookup, providerName string) (core.ModelRef, bool) {
	info, found := infoOf(providerName)
	if !found || info.CheapModel == "" {
		return core.ModelRef{}, false
	}
	concrete, ok := liveModelMatchIn(providers, providerName, info.CheapModel)
	if !ok {
		return core.ModelRef{}, false
	}
	return core.ModelRef{Provider: providerName, Model: concrete, Thinking: lowestThinkingLevelIn(providers, providerName, concrete)}, true
}

// cheapModelFor returns the concrete {provider, model, thinking?} to use for
// out-of-band micro-tasks (auto-naming a tab, plugin generateText), plus whether
// one was resolved at all. Resolution order:
//
//  1. Off — the user recorded that they want no cheap model: ok=false, ahead of
//     everything else. It outranks even a valid pin, because the flag answers
//     "should there be one at all" and a pin left over from before they decided
//     must not overrule the decision.
//  2. Explicit — the user pinned a cheap model (cheapModelStore) and its
//     provider is currently available: used as-is.
//  3. Auto-derive — the primary model's provider advertises a
//     ProviderInfo.CheapModel that appears in its live list: used with the
//     matched concrete id, at its lowest thinking level (cheapTierIn).
//  4. Borrowed — the DEFAULT model's provider advertises one, when that is a
//     different, available provider. A conversation on a plan or an aggregator
//     with no cheap tier then still gets its tabs named, using a provider the
//     user already chose to run their work on. The restriction is the point:
//     the cheap tier of a provider merely sitting configured is never spent, or
//     a tab title would quietly bill an account nobody pointed at this
//     conversation.
//  5. Free to run — the primary model's provider bills nothing per token, so
//     the conversation's own model is re-used for the micro-task, minus its
//     thinking level and serving tier. Local runtimes serve whatever the user
//     loaded, so no cheap id could be named for them in advance; what makes
//     this safe is the price, not the locality.
//  6. None of the above → ok=false. Callers that need a model do not run, and
//     the user is told once (see cheapModelForTask). There is no heuristic
//     guess at a cheap id: an unrecognised model is one nobody can vouch is
//     cheap, and the failure would be a surprise bill, not a bad tab name.
//
// stored is the user's cheap-model setting (zero when there is none), and
// defaultRef the user's default model, asked for only when step 4 is reached.
func cheapModelFor(providers []ProviderStatus, infoOf providerInfoLookup, stored core.CheapModelSetting, primary core.ModelRef, defaultRef func() core.ModelRef) (core.ModelRef, bool) {
	if stored.Disabled {
		return core.ModelRef{}, false
	}
	if stored.Provider != "" && stored.Model != "" && providerAvailableIn(providers, stored.Provider) {
		return stored.ModelRef, true
	}
	// Pinned but unavailable: fall through to auto-derive rather than
	// returning a model that cannot run.

	if primary.Provider == "" {
		return core.ModelRef{}, false
	}

	if ref, ok := cheapTierIn(providers, infoOf, primary.Provider); ok {
		return ref, true
	}

	// The primary's provider has no cheap tier. Borrow the default model's, if
	// the user's default sits somewhere else.
	if fallback := defaultRef(); fallback.Provider != "" && fallback.Provider != primary.Provider {
		if ref, ok := cheapTierIn(providers, infoOf, fallback.Provider); ok {
			return ref, true
		}
	}

	if info, found := infoOf(primary.Provider); found && info.FreeToRun {
		// Provider and model only: the micro-task inherits the model, never the
		// conversation's reasoning budget or paid serving speed.
		return core.ModelRef{Provider: primary.Provider, Model: primary.Model}, true
	}

	return core.ModelRef{}, false
}

// decisionModelFor returns the concrete {provider, model} of the decision model
// the user chose (stored, both fields set), or ok=false when it cannot serve
// now: its provider offers no decisions, or no longer lists the model the user
// did not hide.
func decisionModelFor(providers []ProviderStatus, infoOf providerInfoLookup, stored core.ModelRef) (core.ModelRef, bool) {
	if info, found := infoOf(stored.Provider); !found || !info.Decisions {
		return core.ModelRef{}, false
	}
	concrete, ok := liveModelMatchIn(providers, stored.Provider, stored.Model)
	if !ok {
		return core.ModelRef{}, false
	}
	return core.ModelRef{Provider: stored.Provider, Model: concrete}, true
}

// modelLimitProvenance says where two of a resolved snapshot's numbers came
// from, for the messages that quote them. It is kept out of
// provider.ModelCapabilities, which is the admission snapshot handed to
// providers, because nothing that admits or sends a request has any use for it.
type modelLimitProvenance struct {
	// windowAssumed is true only when the published entry that supplied the
	// window carries WindowAssumed and no user override replaced it.
	windowAssumed bool
	// outputDerived is true when the output limit is Juggler's reserve derived
	// from the window (provider.ContextSafetyReserve): neither the provider nor
	// the user stated a usable one.
	outputDerived bool
	// raiseCeiling is the most a one-off retry may raise the output limit to:
	// the limit the provider itself states for the model, whatever the user
	// overrode it to, or half the window when it states none. 0 when the
	// provider cannot set a request's output length (FixedOutputCap) or no
	// window is known.
	raiseCeiling int64
}

// modelLimitsFrom resolves one provider/model pair's capability snapshot
// (see resolveModelCapabilities) together with the provenance of its window and
// output limit, from the published providers, the provider's registry entry
// (info, when hasInfo) and the user's own limits for the model (userLimits,
// zero when they set none).
func modelLimitsFrom(providers []ProviderStatus, info provider.ProviderInfo, hasInfo bool, userLimits core.ModelLimits, providerName, model string) (provider.ModelCapabilities, modelLimitProvenance) {
	assumed, outputDerived := false, false
	// stated is the output limit the provider itself gives for the model, before
	// any user override; 0 when it gives none.
	var stated int64
	capabilities := provider.ModelCapabilities{}
	if hasInfo {
		if info.ResolveModelCapabilities != nil {
			if resolved, found := info.ResolveModelCapabilities(model); found {
				capabilities = resolved
				stated = resolved.MaxOutputTokens
			}
		}
		if capabilities.ContextWindowTokens <= 0 {
			if contextWindow, found := info.ModelContextWindows[model]; found && contextWindow > 0 {
				capabilities.ContextWindowTokens = int64(contextWindow)
				assumed = info.StaticWindowsAssumed
			}
		}
	}

	for _, status := range providers {
		if status.Name != providerName {
			continue
		}
		for _, candidate := range status.ModelsWithContext {
			if candidate.ID != model {
				continue
			}
			if candidate.ContextWindow > 0 {
				capabilities.ContextWindowTokens = int64(candidate.ContextWindow)
				assumed = candidate.WindowAssumed && candidate.ProviderContextWindow == nil
			}
			if candidate.MaxOutputTokens > 0 {
				capabilities.MaxOutputTokens = int64(candidate.MaxOutputTokens)
			}
			// The provider's own figure sits under an override when there is one;
			// a figure it derived from the window is not a limit it stated.
			own := candidate.MaxOutputTokens
			if candidate.ProviderMaxOutputTokens != nil {
				own = *candidate.ProviderMaxOutputTokens
			}
			switch {
			case candidate.DerivedMaxOutputTokens > 0:
				stated = 0
			case own > 0:
				stated = int64(own)
			}
			// The entry derived its budget unless the user overrode it, and unless a
			// static resolver supplied a stated limit the entry left blank.
			outputDerived = candidate.DerivedMaxOutputTokens > 0 && candidate.ProviderMaxOutputTokens == nil &&
				(candidate.MaxOutputTokens > 0 || capabilities.MaxOutputTokens <= 0)
			break
		}
		break
	}

	// The user's override outranks every source above, including the live list.
	// The published entry already carries it, so this is usually a no-op — but
	// only usually: the catalogue is empty until the first refresh lands, and a
	// model a provider does not list at all (a gateway alias, a model named
	// straight into the config) never appears in it. Admission would then run on
	// the stale number the override was written to correct.
	userOutput := false
	if userLimits.ContextWindow > 0 {
		capabilities.ContextWindowTokens = int64(userLimits.ContextWindow)
		assumed = false
	}
	if userLimits.MaxOutputTokens > 0 {
		capabilities.MaxOutputTokens = int64(userLimits.MaxOutputTokens)
		outputDerived = false
		userOutput = true
	}
	normalized := normalizeOutputLimit(capabilities)
	// Whatever the sources said, a limit normalizeOutputLimit had to replace was
	// replaced by the derived reserve.
	if normalized.MaxOutputTokens != capabilities.MaxOutputTokens {
		outputDerived = true
	}
	// A limit a provider states is a ceiling, not a budget
	// (provider.MaxDefaultOutputReserve). It still bounds a one-off raise, through
	// stated. The user's own Max output is never capped.
	if !userOutput {
		normalized.MaxOutputTokens = min(normalized.MaxOutputTokens, provider.MaxDefaultOutputReserve)
	}
	return normalized, modelLimitProvenance{
		windowAssumed: assumed,
		outputDerived: outputDerived,
		raiseCeiling:  outputRaiseCeiling(info, normalized.ContextWindowTokens, stated),
	}
}

// outputRaiseCeiling is how far a one-off retry may raise a model's output
// limit (modelLimitProvenance.raiseCeiling). A stated limit that the window
// cannot hold is the same catalogue artifact normalizeOutputLimit discards, so
// it is treated as no statement at all.
func outputRaiseCeiling(info provider.ProviderInfo, window, stated int64) int64 {
	if info.FixedOutputCap || window <= 0 {
		return 0
	}
	if stated > 0 && int64(utils.ClampOutputToWindow(int(window), int(stated))) == stated {
		return stated
	}
	return window / 2
}

// normalizeOutputLimit fills the derived safety reserve when the window is
// known but no output limit resolved from any source, and clamps a reported
// output cap that is at or above the window down to the derived reserve.
//
// A reported output cap equal to (or above) the context window leaves zero
// input room, so admission would reject every request with
// InvalidOutputReserveError and the model would be permanently unusable. Such a
// value is a catalog artifact (some OpenRouter entries report
// max_completion_tokens == context_length), not a usable limit; the derived
// reserve is the conservative interpretation. This is the universal safety net
// for any provider that misreports; sources may also clamp at their own layer,
// through the same shared rule.
func normalizeOutputLimit(capabilities provider.ModelCapabilities) provider.ModelCapabilities {
	capabilities.MaxOutputTokens = int64(utils.ClampOutputToWindow(
		int(capabilities.ContextWindowTokens), int(capabilities.MaxOutputTokens)))
	return capabilities
}
