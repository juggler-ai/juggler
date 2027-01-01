//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"sort"
	"strings"
	"sync"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/utils"
	"juggler/internal/jlog"
)

// The provider status the refresh actor (provider_refresh.go) publishes: what
// each provider is, whether it can be used, and the models it lists. One
// computation is computeProviders, which asks every provider at once.

// ModelWithContext is one model entry in a provider's listing.
type ModelWithContext struct {
	ID              string   `json:"id"`
	DisplayName     string   `json:"displayName,omitempty"` // Provider-supplied label; empty ⇒ UI derives one from the ID
	ContextWindow   int      `json:"contextWindow"`
	MaxOutputTokens int      `json:"maxOutputTokens"`
	FromAPI         bool     `json:"fromAPI"`                   // True if from API, false if hardcoded fallback
	InputModalities []string `json:"inputModalities,omitempty"` // e.g. ["text","image"]; empty/omitted means text-only
	// WindowAssumed mirrors provider.ModelInfo.WindowAssumed: the provider's
	// window for this model is a blanket fallback, not a reported or catalogued
	// figure. Like FromAPI it describes the provider's own number, so it stays
	// set under a user override; a UI asking "is the effective window a guess?"
	// checks ProviderContextWindow == nil as well.
	WindowAssumed bool `json:"windowAssumed,omitempty"`
	// ImagesWithheld is set when the provider strips every image from this
	// model's requests (provider.ProviderInfo.ImagesWithheld). The composer
	// refuses an image for it, so the user is told rather than the model
	// silently never seeing what was sent. Unlike InputModalities it is never
	// set by convention: an unset flag means images are sent.
	ImagesWithheld bool `json:"imagesWithheld,omitempty"`
	// ProviderContextWindow and ProviderMaxOutputTokens carry the numbers the
	// provider itself reported, and are set only when a user override
	// (models.limits in the global settings) replaced one in the fields above.
	// Non-nil is therefore exactly "the user overrode this", which a plain int
	// could not express: a provider that reports no limit of its own overrides
	// to a genuine zero. The value is what clearing the override restores.
	//
	// Only the settings UI reads them. Everything that runs a turn wants the
	// effective limits above, which is why the override is applied there rather
	// than left for each consumer to remember to merge.
	ProviderContextWindow   *int `json:"providerContextWindow,omitempty"`
	ProviderMaxOutputTokens *int `json:"providerMaxOutputTokens,omitempty"`
	// DerivedMaxOutputTokens is the output budget Juggler derives from the
	// effective ContextWindow (provider.ContextSafetyReserve) for a model whose
	// provider states no usable output limit: what admission charges and the
	// request sends while the user's Max output is blank. Set whether or not the
	// user overrode Max output, because it is then what clearing the override
	// restores; zero when the provider states a limit of its own, or no window is
	// known. Published so the settings UI can show "auto" as the number it
	// resolves to without re-implementing the formula.
	DerivedMaxOutputTokens int `json:"derivedMaxOutputTokens,omitempty"`
	// ThinkingLevels lists the reasoning-effort tiers this model supports, in
	// display order (least effort first; see lowestThinkingLevel), each named
	// in the provider's own native vocabulary (e.g.
	// "low"/"medium"/"high", "none"/"low"/"high"/"xhigh"). The string is the
	// identity: shown verbatim and sent back as the chosen level. Empty/omitted
	// ⇒ the UI hides the thinking control for this model.
	ThinkingLevels []string `json:"thinkingLevels,omitempty"`
	// DefaultThinkingLevel is the level the provider uses when a turn carries
	// none — presentation only, lets the UI label "Default (medium)".
	DefaultThinkingLevel string `json:"defaultThinkingLevel,omitempty"`
	// ServiceTiers lists the non-standard serving classes this model offers, in
	// display order, each carrying the provider's own id, label and blurb.
	// Standard serving is not a member — it is the absence of a tier.
	// Empty/omitted ⇒ the UI hides the speed control for this model.
	ServiceTiers []provider.ServiceTier `json:"serviceTiers,omitempty"`
	// DefaultServiceTier is the tier the provider bills as this model's default
	// — presentation only, and never applied on the user's behalf.
	DefaultServiceTier string `json:"defaultServiceTier,omitempty"`
	// Hidden is true when the user turned this model off (models.hidden in the
	// global settings). It is published rather than filtered out: the picker
	// still needs to label a hidden model that a conversation is already using,
	// which it can't do if the entry is missing from the list entirely.
	// Everything that CHOOSES a model — the menu, the default resolver, the
	// cheap-model resolver — skips these.
	Hidden bool `json:"hidden,omitempty"`
	// StreamsLiveUsage is true when this model's provider reports authoritative
	// per-step input usage mid-turn (see provider.ProviderInfo.StreamsLiveUsage).
	// The footer meter grows against the live count only for models that set it;
	// others keep the end-of-turn blob anchor. Provider-declared, surfaced per
	// model so the client reads it off the model config.
	StreamsLiveUsage bool `json:"streamsLiveUsage,omitempty"`
	// OwnContextBy names whoever adds context of their own to this model's every
	// request (see provider.ProviderInfo.OwnContextBy); empty when nobody does.
	OwnContextBy string `json:"ownContextBy,omitempty"`
	// RunsOwnTools is true when this model's provider runs tools of its own
	// beside Juggler's (see provider.ProviderInfo.RunsOwnTools), whose work
	// never reaches diffs or checkpoints; the footer says so once.
	RunsOwnTools bool `json:"runsOwnTools,omitempty"`
}

// ProviderStatus is one provider's published state.
type ProviderStatus struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	// Type is the provider type this account is of; Name for a type's default
	// account.
	Type string `json:"type"`
	// AccountLabel says who is signed in to the account, when known.
	AccountLabel string `json:"accountLabel,omitempty"`
	Description  string `json:"description"`
	// DescriptionMessage is the message Description was rendered from, for the
	// UI to show translated with serverText; nil when there is no description.
	DescriptionMessage *msg.Message      `json:"descriptionMessage,omitempty"`
	AuthType           provider.AuthType `json:"authType"`
	AuthSource         string            `json:"authSource,omitempty"`
	SignInMethod       string            `json:"signInMethod,omitempty"`
	AuthHint           string            `json:"authHint,omitempty"`
	// AuthHintMessage is the message AuthHint was rendered from; nil when the
	// hint is data (an error's text) or there is none.
	AuthHintMessage *msg.Message   `json:"authHintMessage,omitempty"`
	ConfigKeyName   string         `json:"configKeyName"`
	EnvVarName      string         `json:"envVarName"`
	APIKeyURL       string         `json:"apiKeyURL"`
	KeySource       core.KeySource `json:"keySource"`
	Available       bool           `json:"available"`
	// Credentialed reports that the provider has what the user was asked to give
	// it — a key saved, or a keyless provider switched on. Available is narrower:
	// it also requires the provider to be able to serve a turn right now.
	//
	// The two differ exactly when a ReadinessCheck refuses, and the settings UI
	// needs both. A toggle drawn from Available alone would flip itself off when
	// a CLI's sign-in lapsed, telling the user they had disabled something they
	// had not.
	Credentialed bool `json:"credentialed"`
	// Disabled reports that the user switched an OAuth provider off. Those are
	// on by default, so for them a false Credentialed alone can't separate "the
	// login lapsed" (switch still on, models listed greyed out) from "the user
	// declined it" (switch off, no models).
	Disabled bool `json:"disabled,omitempty"`
	// SpawnsLocalProcess mirrors ProviderInfo's: this provider is run as a
	// subprocess in the conversation's directory, so a workspace with no
	// directory on this machine cannot host it. The browser pairs it with the
	// workspace row's HostsLocalProviders (workspace.Row) to say so before the
	// turn.
	SpawnsLocalProcess bool `json:"spawnsLocalProcess,omitempty"`
	// Decisions mirrors ProviderInfo's: this provider's models answer decision
	// requests. A picker that chooses a decision model offers only these.
	Decisions bool `json:"decisions,omitempty"`
	// DecisionOnly mirrors ProviderInfo's: this provider cannot hold a
	// conversation, so no chat picker offers its models and nothing that seeds a
	// conversation may choose one. Omitted for the providers that chat, which is
	// nearly all of them.
	DecisionOnly bool `json:"decisionOnly,omitempty"`
	// SwitchTo names a provider better suited to the server this one is pointed
	// at (ProviderInfo.Successor), for the UI to offer the switch. Nil for
	// nearly every provider, and for any provider that is switched off.
	SwitchTo          *ProviderSwitch    `json:"switchTo,omitempty"`
	ModelsWithContext []ModelWithContext `json:"modelsWithContext"`
}

// applyModelLimits replaces a published model's token limits with the user's
// overrides, keeping the provider's own numbers alongside so the settings UI can
// show what clearing an override would restore. A non-positive override is not
// one, so the two limits can be overridden independently.
//
// Applied wherever the catalogue is published, so every consumer — the model
// menu, the footer meter, admission — reads one effective number and none of
// them has to know an override exists.
func applyModelLimits(model ModelWithContext, limits core.ModelLimits) ModelWithContext {
	if limits.ContextWindow > 0 {
		reported := model.ContextWindow
		model.ProviderContextWindow = &reported
		model.ContextWindow = limits.ContextWindow
	}
	if limits.MaxOutputTokens > 0 {
		reported := model.MaxOutputTokens
		model.ProviderMaxOutputTokens = &reported
		model.MaxOutputTokens = limits.MaxOutputTokens
	}
	return model
}

// withDerivedOutputBudget fills DerivedMaxOutputTokens on a published model
// that applyModelLimits has already resolved. providerDerived is the
// provider's own provider.ModelInfo.MaxOutputDerived: its MaxOutputTokens is a
// reserve it derived, not a limit it was told.
//
// The figure is the one normalizeOutputLimit produces from this same entry
// with no output override in force, so the settings field and admission can
// never disagree about what "auto" means.
func withDerivedOutputBudget(model ModelWithContext, providerDerived bool) ModelWithContext {
	if model.ContextWindow <= 0 {
		return model
	}
	own := model.MaxOutputTokens
	if model.ProviderMaxOutputTokens != nil {
		own = *model.ProviderMaxOutputTokens
	}
	budget, substituted := utils.ResolveOutputCap(model.ContextWindow, own)
	if providerDerived || substituted {
		model.DerivedMaxOutputTokens = budget
	}
	return model
}

// publishedModels turns one provider's model listing into its published
// entries, with the user's limits and hidden models applied.
func publishedModels(pInfo provider.ProviderInfo, modelInfos []provider.ModelInfo, settings core.GlobalSettings) []ModelWithContext {
	var models []ModelWithContext
	for _, modelInfo := range modelInfos {
		models = append(models, withDerivedOutputBudget(applyModelLimits(ModelWithContext{
			ID:                   modelInfo.ID,
			DisplayName:          modelInfo.DisplayName,
			ContextWindow:        modelInfo.ContextWindow,
			MaxOutputTokens:      modelInfo.MaxOutputTokens,
			FromAPI:              modelInfo.FromAPI,
			WindowAssumed:        modelInfo.WindowAssumed,
			InputModalities:      provider.PublishedInputModalities(pInfo, modelInfo.ID, modelInfo.InputModalities),
			ImagesWithheld:       pInfo.WithholdsImages(modelInfo.ID),
			ThinkingLevels:       modelInfo.ThinkingLevels,
			DefaultThinkingLevel: modelInfo.DefaultThinkingLevel,
			ServiceTiers:         modelInfo.ServiceTiers,
			DefaultServiceTier:   modelInfo.DefaultServiceTier,
			Hidden:               settings.IsModelHidden(pInfo.Name, modelInfo.ID),
			StreamsLiveUsage:     pInfo.StreamsLiveUsage,
			OwnContextBy:         pInfo.OwnContextBy,
			RunsOwnTools:         pInfo.RunsOwnTools,
		}, settings.ModelLimitsFor(pInfo.Name, modelInfo.ID)), modelInfo.MaxOutputDerived))
	}
	return models
}

func modelContextFallbacks(pInfo provider.ProviderInfo, settings core.GlobalSettings) []ModelWithContext {
	if len(pInfo.ModelContextWindows) == 0 {
		return nil
	}
	ids := make([]string, 0, len(pInfo.ModelContextWindows))
	for id := range pInfo.ModelContextWindows {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	models := make([]ModelWithContext, 0, len(ids))
	for _, id := range ids {
		models = append(models, withDerivedOutputBudget(applyModelLimits(ModelWithContext{
			ID:               id,
			ContextWindow:    pInfo.ModelContextWindows[id],
			FromAPI:          false,
			WindowAssumed:    pInfo.StaticWindowsAssumed,
			ImagesWithheld:   pInfo.WithholdsImages(id),
			Hidden:           settings.IsModelHidden(pInfo.Name, id),
			StreamsLiveUsage: pInfo.StreamsLiveUsage,
			OwnContextBy:     pInfo.OwnContextBy,
			RunsOwnTools:     pInfo.RunsOwnTools,
		}, settings.ModelLimitsFor(pInfo.Name, id)), false))
	}
	return models
}

// humanizeModelListError maps a raw model-list failure to a short, human hint
// safe to render in a model-menu row. The raw error is logged separately for
// diagnosis; it must never reach the UI (it leaks wrapped transport internals).
func humanizeModelListError(providerDisplayName string, err error) msg.Message {
	text := strings.ToLower(err.Error())
	switch {
	case strings.Contains(text, "401") || strings.Contains(text, "403") ||
		strings.Contains(text, "unauthorized") || strings.Contains(text, "forbidden") ||
		strings.Contains(text, "invalid api key") || strings.Contains(text, "authentication"):
		return msg.New("Key rejected — check it in Provider Settings")
	case strings.Contains(text, "timeout") || strings.Contains(text, "deadline exceeded") ||
		strings.Contains(text, "no such host") || strings.Contains(text, "connection refused") ||
		strings.Contains(text, "dial tcp") || strings.Contains(text, "network is unreachable"):
		return msg.New("Couldn't reach {provider} — check your connection", "provider", providerDisplayName)
	default:
		return msg.New("Couldn't load models — see Provider Settings")
	}
}

// messageOrNil returns m for a JSON field that is omitted when there is no
// message.
func messageOrNil(m msg.Message) *msg.Message {
	if m.IsZero() {
		return nil
	}
	return &m
}

// computeProviders fans out one model-list call per available provider and
// returns the assembled status slice. Network-heavy; call sparingly. The
// result is cached on the server and pushed to clients via `providers-update`.
func (s *Server) computeProviders(ctx context.Context) []ProviderStatus {
	credStore, err := core.NewCredentialsStore()
	if err != nil {
		jlog.Error("computeProviders: %v", err)
		return nil
	}

	providerInfos := provider.ListProviderInfos()
	providers := make([]ProviderStatus, len(providerInfos))
	var wg sync.WaitGroup

	// One settings read for the whole fan-out: the store is a single-writer
	// actor, so calling into it from each goroutine would serialise them all
	// against it for no gain, and a mid-fan-out change would be applied to some
	// providers and not others.
	var settings core.GlobalSettings
	if s.settings != nil {
		settings = s.settings.get()
	}

	for i, info := range providerInfos {
		wg.Add(1)
		go func(idx int, pInfo provider.ProviderInfo) {
			defer wg.Done()

			authType := pInfo.EffectiveAuthType()

			// Toggle providers with auto-detection: run detection on first use
			if authType == provider.AuthTypeToggle && pInfo.AutoDetect != nil && !credStore.HasProviderFlag(pInfo.Name) {
				if provider.CheckAutoDetect(pInfo.Name) {
					if err := credStore.SetProviderEnabled(pInfo.Name, true); err != nil {
						jlog.Error("computeProviders: detected %s but couldn't save it as enabled: %v", pInfo.Name, err)
					}
				}
			}

			disabled := authType == provider.AuthTypeOAuthBearer && credStore.IsProviderSwitchedOff(pInfo.Name)

			cred, err := credStore.GetProviderCredential(pInfo.Name)
			credentialed := err == nil
			available := credentialed
			authHint, authHintMessage := cred.AuthHint, cred.AuthHintMessage
			setAuthHint := func(m msg.Message) {
				authHint, authHintMessage = m.English(), &m
			}

			// Non-interactive readiness probe: a provider can be credentialed yet
			// unable to serve a turn right now (e.g. a CLI whose OAuth login is
			// missing). Mark it unavailable with the probe's hint, but still list
			// its (local) models below so the menu shows them disabled rather than
			// hiding the provider — the ReadinessCheck contract requires local
			// model listing precisely so this stays safe.
			readyGated := false
			if credentialed && pInfo.ReadinessCheck != nil {
				if ready, hint := pInfo.ReadinessCheck(); !ready {
					available = false
					readyGated = true
					if !hint.IsZero() {
						setAuthHint(hint)
					}
				}
			}

			var modelsWithContext []ModelWithContext
			if available || readyGated {
				modelInfos, err := s.fetchModels(ctx, pInfo.Name, cred)
				if err == nil {
					s.lastListedModels.Store(pInfo.Name, modelInfos)
					modelsWithContext = publishedModels(pInfo, modelInfos, settings)
				} else {
					available = false
					jlog.Error("computeProviders: list models from %s failed: %v", pInfo.Name, err)
					// Keep the readiness hint (e.g. "sign in") when the provider was
					// already gated unready — it's more actionable than a generic
					// model-list error, and readiness is the real reason it's down.
					if !readyGated {
						setAuthHint(humanizeModelListError(pInfo.DisplayName, err))
					}
					// The last listing that succeeded still says more about each
					// model than the static map does (see lastListedModels).
					if last, ok := s.lastListedModels.Load(pInfo.Name); ok {
						modelsWithContext = publishedModels(pInfo, last.([]provider.ModelInfo), settings)
					} else {
						modelsWithContext = modelContextFallbacks(pInfo, settings)
					}
				}
			} else if authType == provider.AuthTypeOAuthBearer && !disabled {
				// OAuth providers can be discoverable in the UI even while their
				// external CLI login has expired. Publish built-in model fallbacks so
				// the menu can show disabled choices with the authHint. One the user
				// switched off publishes nothing: it is gone, not waiting on a login.
				modelsWithContext = modelContextFallbacks(pInfo, settings)
			}
			if disabled {
				authHint, authHintMessage = "", nil
			}

			var switchTo *ProviderSwitch
			if credentialed {
				switchTo = providerSwitchFor(ctx, pInfo)
			}

			providers[idx] = ProviderStatus{
				Name:               pInfo.Name,
				DisplayName:        pInfo.DisplayName,
				Type:               pInfo.Type,
				AccountLabel:       pInfo.AccountLabel,
				Description:        pInfo.Description.English(),
				DescriptionMessage: messageOrNil(pInfo.Description),
				AuthType:           authType,
				AuthSource:         pInfo.AuthSource,
				SignInMethod:       pInfo.SignInMethod,
				AuthHint:           authHint,
				AuthHintMessage:    authHintMessage,
				ConfigKeyName:      pInfo.ConfigKeyName,
				EnvVarName:         pInfo.EnvVarName,
				APIKeyURL:          pInfo.APIKeyURL,
				KeySource:          cred.KeySource,
				Available:          available,
				Credentialed:       credentialed,
				Disabled:           disabled,
				SpawnsLocalProcess: pInfo.SpawnsLocalProcess,
				Decisions:          pInfo.Decisions,
				DecisionOnly:       pInfo.DecisionOnly,
				SwitchTo:           switchTo,
				ModelsWithContext:  modelsWithContext,
			}
		}(i, info)
	}

	wg.Wait()
	return providers
}

// fetchModels initialises a provider client just long enough to list its
// models. No caching — callers (i.e. computeProviders) own coalescing.
func (s *Server) fetchModels(ctx context.Context, providerName string, cred core.ProviderCredential) ([]provider.ModelInfo, error) {
	client, err := provider.InitializeProvider(providerName, provider.Config{
		APIKey:      cred.APIKey,
		BearerToken: cred.BearerToken,
		Headers:     cred.Headers,
		Model:       "placeholder-for-listing-models",
	})
	if err != nil {
		return nil, err
	}
	callCtx, cancel := context.WithTimeout(ctx, ProviderInitTimeout)
	defer cancel()
	return client.ListModelsWithInfo(callCtx)
}
