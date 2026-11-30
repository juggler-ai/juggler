//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/server/handlers"
)

// The /api/providers surface: the published provider list, a refresh a person
// asked for, and account usage. The list itself is computed in
// provider_status.go and published by the actor in provider_refresh.go.

// handleProviders returns the cached provider/model list. The list is
// populated at startup and on every credential change via RefreshProviders;
// this handler never makes upstream calls of its own.
//
// `ready` reports whether that first refresh has completed, exactly as the
// connect-time seed push does (see the providers-update send in
// realtime_loop.go). Until it has, the cache is empty, and an empty list is
// indistinguishable from a genuine "no providers configured" result — a caller
// that renders the list without checking this flag paints a blank page during
// the startup window. Clients that get `false` should wait for the settled
// providers-update rather than trust the array.
func (s *Server) handleProviders(w http.ResponseWriter, r *http.Request) {
	handlers.WriteJSON(w, r, 0, map[string]any{
		"providers": s.cachedProviders(),
		"ready":     s.providersReadyNow(),
	})
}

// handleRefreshProviders queues a provider/model refresh and returns the current
// cached list immediately. Clients receive the refreshed list via providers-update
// once model discovery completes.
//
// This is the only refresh that discards memoised auto-detection. It is the one a
// person asked for — the settings re-check button, and first-run setup's "check
// again" after being sent off to install a CLI — so the machine is read afresh
// rather than reported as it was at startup. The refreshes that fire on every
// credential change keep the memo, which is what stops a PATH scan running on
// each pass.
func (s *Server) handleRefreshProviders(w http.ResponseWriter, r *http.Request) {
	provider.InvalidateAutoDetect()
	providers, err := s.RefreshProvidersAndWait(r.Context())
	if err != nil {
		handlers.WriteErr(w, r, http.StatusServiceUnavailable, err)
		return
	}
	handlers.WriteSuccess(w, r, map[string]any{
		"providers": providers,
	})
}

// handleProviderUsageStats returns best-effort account/plan usage stats for
// credentialed providers that support them. Unsupported or unavailable providers
// are omitted; per-provider fetch errors are returned in `errors` so a single
// flaky upstream doesn't hide the rest of the snapshot.
//
// The optional `provider` query param scopes the fetch to one provider — the UI
// only ever shows the active conversation's usage, so it asks for just that one.
// Fetching a provider's usage can be expensive and, for CLI-backed providers,
// even provoke a login, so we never fan out across providers the user isn't
// looking at. With no param the endpoint fetches every credentialed provider
// (kept for callers that want the whole snapshot).
func (s *Server) handleProviderUsageStats(w http.ResponseWriter, r *http.Request) {
	// In test mode, fetching usage would make real upstream HTTPS calls per
	// credentialed provider — the same flake vector that bit /api/providers.
	// The model-selector menu requests this on open, so short-circuit here.
	if s.test.offlineProviders {
		handlers.WriteJSON(w, r, 0, map[string]any{
			"usage":  []provider.UsageStats{},
			"errors": map[string]string{},
		})
		return
	}

	credStore, err := core.NewCredentialsStore()
	if err != nil {
		handlers.WriteJSON(w, r, http.StatusInternalServerError, map[string]any{
			"error": fmt.Sprintf("Couldn't initialize credentials store: %v", err),
		})
		return
	}

	scope := strings.TrimSpace(r.URL.Query().Get("provider"))

	providerInfos := provider.ListProviderInfos()
	stats := make([]provider.UsageStats, 0, len(providerInfos))
	errorsByProvider := map[string]string{}

	for _, info := range providerInfos {
		if scope != "" && info.Name != scope {
			continue
		}
		cred, credErr := credStore.GetProviderCredential(info.Name)
		if credErr != nil {
			continue
		}
		usage, fetchErr := s.fetchUsageStats(r.Context(), info.Name, cred)
		if fetchErr != nil {
			errorsByProvider[info.Name] = fetchErr.Error()
			continue
		}
		if usage != nil && len(usage.Stats) > 0 {
			stats = append(stats, *usage)
		}
	}

	handlers.WriteJSON(w, r, 0, map[string]any{
		"usage":  stats,
		"errors": errorsByProvider,
	})
}

// fetchUsageStats initialises a provider client just long enough to fetch its
// optional account/plan usage stats. Providers that don't implement
// UsageStatsProvider simply report no stats.
func (s *Server) fetchUsageStats(ctx context.Context, providerName string, cred core.ProviderCredential) (*provider.UsageStats, error) {
	client, err := provider.InitializeProvider(providerName, provider.Config{
		APIKey:      cred.APIKey,
		BearerToken: cred.BearerToken,
		Headers:     cred.Headers,
		Model:       "placeholder-for-usage-stats",
	})
	if err != nil {
		return nil, err
	}
	statsProvider, ok := provider.As[provider.UsageStatsProvider](client)
	if !ok {
		return nil, nil
	}
	callCtx, cancel := context.WithTimeout(ctx, ProviderInitTimeout)
	defer cancel()
	stats, err := statsProvider.UsageStats(callCtx)
	if err != nil {
		return nil, err
	}
	// A further account of a type reports the type's name; the client matches
	// a snapshot to the account it asked for by this field.
	stats.Provider = providerName
	return &stats, nil
}
