//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"errors"
	"slices"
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

// firstListedModel resolves wanted — DefaultModels hints, normally a family
// ("gpt-*-sol") — against p's choosableModels: the newest of the line the
// account's live catalog lists and the user has not hidden, or "". A built-in
// stand-in beside a live list does not count, because a default is spent
// without the user choosing it.
func firstListedModel(p ProviderStatus, wanted []string) string {
	return provider.ResolveModelHints(wanted, choosableModels(p))
}

// choosableModels returns the ids of p's models that may be picked on the
// user's behalf — a default, a tier, a cheap model: the ones the user has not
// hidden, and when p's list came from its live catalog, only the ones that
// list carries. A built-in stand-in (FromAPI false) beside a live list is
// listed whether or not the account can call it, so spending it unasked could
// fail work the user never chose it for.
func choosableModels(p ProviderStatus) []string {
	live := false
	for _, m := range p.ModelsWithContext {
		if m.FromAPI {
			live = true
			break
		}
	}
	ids := make([]string, 0, len(p.ModelsWithContext))
	for _, m := range p.ModelsWithContext {
		if !m.Hidden && (m.FromAPI || !live) {
			ids = append(ids, m.ID)
		}
	}
	return ids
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

// liveModelMatchIn resolves a model the user chose against a provider's live
// model list, returning the concrete model id to send. It matches an exact id
// first, then falls back to a prefix match so an undated id ("jev-1") lands on
// the dated id the API actually publishes ("jev-1-2025").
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
		// Hidden models are skipped in both passes: a choice the user made
		// earlier must never land on a model they have since turned off.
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

// cheapTierIn resolves a provider's cheap-model hints (ProviderInfo.CheapModels)
// against its live list, among choosableModels: a family hint picks the
// newest of the vendor's small line (provider.ResolveModelHints). ok=false when
// the provider names no cheap tier, is unavailable, or publishes nothing
// matching the hints.
//
// The tier runs at the model's lowest advertised reasoning level. Sending no
// level leaves the provider's own default in force, and that default can be its
// maximum (GLM's is max) — a micro-task bounded in seconds then spends the
// bound thinking and never answers.
func cheapTierIn(providers []ProviderStatus, infoOf providerInfoLookup, providerName string) (core.ModelRef, bool) {
	info, found := infoOf(providerName)
	if !found || len(info.CheapModels) == 0 {
		return core.ModelRef{}, false
	}
	for _, p := range providers {
		if p.Name != providerName {
			continue
		}
		if !p.Available {
			return core.ModelRef{}, false
		}
		concrete := provider.ResolveModelHints(info.CheapModels, choosableModels(p))
		if concrete == "" {
			return core.ModelRef{}, false
		}
		return core.ModelRef{Provider: providerName, Model: concrete, Thinking: lowestThinkingLevelIn(providers, providerName, concrete)}, true
	}
	return core.ModelRef{}, false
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
//     ProviderInfo.CheapModels line that appears in its live list: used with the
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

// tierModelFor returns the model an agent's request for the standard or
// advanced tier resolves to, plus whether one was resolved at all:
//
//  1. The user's pin, when its provider is available: used as-is, reasoning
//     level and serving tier included.
//  2. The model the asking conversation is on (caller), as it runs there.
//  3. The default model, for a caller with no model that can run.
//
// The standard tier then steps a model on one of its vendor's premium lines
// down to the vendor's everyday line (stepDownIn), so a conversation on Fable
// delegates to Opus. Nothing else is derived: every other model stays as it
// is, so an unset tier never costs more than a model the user chose. The
// advanced tier never steps down.
//
// Only a pin that cannot run makes the answer a fallback
// (ResolvedModel.Fallback), naming the pin, so the agent knows it did not get
// the model the user set. What an unset tier resolves to is what the tier
// means, not a stand-in for it.
//
// Nothing resolving → ok=false. stored is the user's setting for the tier
// (zero when Automatic), caller the asking thread's model, and defaultRef the
// user's default model.
func tierModelFor(tier core.ModelTier, providers []ProviderStatus, infoOf providerInfoLookup, stored, caller core.ModelRef, defaultRef func() core.ModelRef) (core.ResolvedModel, bool) {
	pinned := stored.Provider != "" && stored.Model != ""
	if pinned && providerAvailableIn(providers, stored.Provider) {
		return core.ResolvedModel{ModelRef: stored}, true
	}
	why := ""
	if pinned {
		why = "the " + string(tier) + " model " + stored.Provider + "/" + stored.Model + " is not available"
	}
	answer := func(ref core.ModelRef, where string) core.ResolvedModel {
		if tier == core.ModelTierStandard {
			if down, ok := stepDownIn(providers, infoOf, ref); ok {
				return resolvedStandIn(down, why, "stepping down to")
			}
		}
		return resolvedStandIn(ref, why, where)
	}
	if caller.Provider != "" && caller.Model != "" && providerAvailableIn(providers, caller.Provider) {
		return answer(caller, "staying on"), true
	}
	if def := defaultRef(); def.Provider != "" && def.Model != "" && providerAvailableIn(providers, def.Provider) {
		return answer(def, "using the default"), true
	}
	return core.ResolvedModel{}, false
}

// stepDownIn returns the model ref steps down to for the standard tier: when
// ref is on a line one of its provider's StepDowns prices above the everyday
// line, the newest model of that line the provider lets be chosen
// (choosableModels), on the same provider. ok=false when ref is on no such
// line, or its provider lists nothing of the everyday line — the caller then
// keeps its own model, which is never dearer than itself.
//
// The model runs at its own default level and standard serving: the caller's
// reasoning level is named in another model's vocabulary, and a paid serving
// tier is spent only where the user chose it.
func stepDownIn(providers []ProviderStatus, infoOf providerInfoLookup, ref core.ModelRef) (core.ModelRef, bool) {
	info, found := infoOf(ref.Provider)
	if !found {
		return core.ModelRef{}, false
	}
	for _, rule := range info.StepDowns {
		if !slices.ContainsFunc(rule.Above, func(hint string) bool { return provider.MatchesModelHint(hint, ref.Model) }) {
			continue
		}
		for _, p := range providers {
			if p.Name != ref.Provider || !p.Available {
				continue
			}
			if id := provider.ResolveModelHints(rule.Standard, choosableModels(p)); id != "" {
				return core.ModelRef{Provider: ref.Provider, Model: id}, true
			}
		}
		return core.ModelRef{}, false
	}
	return core.ModelRef{}, false
}

// resolvedStandIn is ref as tierModelFor answers it: plain when why is empty
// (no pin was passed over), and otherwise saying why and where it went instead.
func resolvedStandIn(ref core.ModelRef, why, where string) core.ResolvedModel {
	if why == "" {
		return core.ResolvedModel{ModelRef: ref}
	}
	return core.ResolvedModel{ModelRef: ref, Fallback: why + ", " + where + " " + ref.Provider + "/" + ref.Model}
}

// maxModelCandidates bounds the list namedModelFor offers back, so a short
// fragment of a name ("gpt") cannot put a whole catalogue in front of the
// model that asked.
const maxModelCandidates = 10

// namedModelFor resolves a model an agent named — normally because the user
// named it — to a concrete model, or returns the "provider/id" candidates it
// could have meant (none when nothing comes close).
//
// Only what the user could pick themselves is matched: models they have not
// hidden, on providers that are available and can chat. want may be an id, a
// "provider/id" pair, or a display name. The passes, each tried only when the
// one before matched nothing: an exact id, an exact display name, an id prefix
// ("claude-haiku-4-5" → its one dated id). Within a pass, matches on the
// caller's provider win, and what remains is chosen only when it is a single
// model; several come back as candidates. Catalogue order cannot break the
// tie, because it says nothing about which model is newest — some providers
// list oldest first. A name no pass matches is never guessed at either: the
// models whose id or display name contains it come back as candidates.
func namedModelFor(providers []ProviderStatus, want string, caller core.ModelRef) (core.ModelRef, []string) {
	want = strings.TrimSpace(want)
	if want == "" {
		return core.ModelRef{}, nil
	}
	// A provider prefix is recognised only when it names a provider, because
	// model ids carry slashes of their own ("z-ai/glm-4.6").
	only, id := "", want
	if i := strings.Index(want, "/"); i > 0 {
		for _, p := range providers {
			if p.Name == want[:i] {
				only, id = p.Name, want[i+1:]
				break
			}
		}
	}

	var pool []namedModel
	for _, p := range providers {
		if !p.Available || p.DecisionOnly || (only != "" && p.Name != only) {
			continue
		}
		for _, m := range p.ModelsWithContext {
			if !m.Hidden {
				pool = append(pool, namedModel{provider: p.Name, model: m})
			}
		}
	}

	lower := strings.ToLower(id)
	passes := []func(namedModel) bool{
		func(c namedModel) bool { return strings.EqualFold(c.model.ID, id) },
		func(c namedModel) bool {
			return c.model.DisplayName != "" && strings.EqualFold(c.model.DisplayName, id)
		},
		func(c namedModel) bool { return strings.HasPrefix(strings.ToLower(c.model.ID), lower) },
	}
	for _, matches := range passes {
		hits := filterNamedModels(pool, matches)
		if len(hits) == 0 {
			continue
		}
		if onCaller := filterNamedModels(hits, func(c namedModel) bool { return c.provider == caller.Provider }); len(onCaller) > 0 {
			hits = onCaller
		}
		if len(hits) == 1 {
			return core.ModelRef{Provider: hits[0].provider, Model: hits[0].model.ID}, nil
		}
		return core.ModelRef{}, namedModelCandidates(hits)
	}
	return core.ModelRef{}, namedModelCandidates(filterNamedModels(pool, func(c namedModel) bool {
		return strings.Contains(strings.ToLower(c.model.ID), lower) ||
			strings.Contains(strings.ToLower(c.model.DisplayName), lower)
	}))
}

// namedModel is one model namedModelFor may choose: a visible model, with the
// provider listing it.
type namedModel struct {
	provider string
	model    ModelWithContext
}

func filterNamedModels(in []namedModel, keep func(namedModel) bool) []namedModel {
	var out []namedModel
	for _, c := range in {
		if keep(c) {
			out = append(out, c)
		}
	}
	return out
}

// namedModelCandidates spells models as the "provider/id" pairs namedModelFor
// accepts back, at most maxModelCandidates of them.
func namedModelCandidates(models []namedModel) []string {
	var out []string
	for _, c := range models {
		if len(out) == maxModelCandidates {
			break
		}
		out = append(out, c.provider+"/"+c.model.ID)
	}
	return out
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

// enrichModelFor returns the concrete {provider, model, thinking?} the
// composer's Enrich button rewrites a prompt with, plus whether there is one.
//
//  1. Explicit — the user chose a model (stored) that its provider, available,
//     still lists visibly: used as chosen, reasoning level included.
//  2. Automatic — the user's default model, at its lowest advertised reasoning
//     level. A prompt rewrite is a few seconds of writing, and the default
//     model's own level can be its maximum, which spends the whole bound
//     thinking. This rung is also where a stale explicit choice lands (a key
//     removed, a model retired): a pin that cannot serve must not switch the
//     button off.
//  3. No default model either → ok=false.
//
// It never falls back to the cheap model: a small model's rewrite adds too
// little to be worth a click, and whoever wants one can choose it outright.
func enrichModelFor(providers []ProviderStatus, stored core.ModelRef, defaultRef func() core.ModelRef) (core.ModelRef, bool) {
	if stored.Provider != "" && stored.Model != "" {
		if concrete, ok := liveModelMatchIn(providers, stored.Provider, stored.Model); ok {
			return core.ModelRef{Provider: stored.Provider, Model: concrete, Thinking: stored.Thinking}, true
		}
	}
	def := defaultRef()
	if def.Provider == "" || def.Model == "" {
		return core.ModelRef{}, false
	}
	return core.ModelRef{Provider: def.Provider, Model: def.Model, Thinking: lowestThinkingLevelIn(providers, def.Provider, def.Model)}, true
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

// agentChoiceRefusal returns why the user's agent-choice level (choice, an
// AgentModelChoice) refuses an agent the model spec it asked for, or nil when
// the level allows it. The refusal is English written for the model that
// asked, saying what to pass instead.
//
// The default level allows the cheap and standard tiers. Unset, neither costs
// more than a model the user chose (cheapModelFor, tierModelFor) — though the
// cheap model may be billed where the asking conversation's model is not, when
// it is borrowed from the default model's provider; set, each is the model the
// user chose for exactly this. Advanced, the default and models named outright
// can cost more, so they need the user's leave.
func agentChoiceRefusal(choice, spec string) error {
	switch choice {
	case core.AgentModelChoiceOff:
		return errors.New("the user does not let agents choose a model; leave `model` unset")
	case core.AgentModelChoiceCheapStandard:
		if spec == modelSpecCheap || spec == modelSpecStandard {
			return nil
		}
		return errors.New(`the user lets agents choose only the cheap and standard models; pass model: "cheap" or "standard", or leave ` + "`model`" + ` unset`)
	}
	return nil
}
