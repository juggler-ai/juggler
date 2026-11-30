//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

// providerRefresh is the provider/model snapshot and the actor that recomputes
// it. Embedded in Server. Its zero value holds no list and is not ready; New
// makes refreshRequests and providersReady.
type providerRefresh struct {
	// providersList holds the most recent push-only provider/model snapshot.
	// Populated by RefreshProviders at startup and after each credential
	// mutation; read through cachedProviders by handleProviders, the
	// connect-time seed (realtime_loop.go), onboarding and model resolution
	// (model_resolution.go), and broadcast to all clients via the
	// providers-update WS event.
	providersList atomic.Pointer[[]ProviderStatus]
	// refreshRequests is the provider-refresh actor's size-1 dirty latch. A burst
	// coalesces while idle or computing; a request accepted during a computation
	// remains queued and therefore guarantees one subsequent computation.
	refreshRequests chan struct{}
	// computeProvidersFunc is an immutable test seam for deterministic refresh
	// coordination. Production leaves it nil and uses computeProviders.
	computeProvidersFunc func(context.Context) []ProviderStatus
	// passesStarted and passesFinished count the actor's recomputations: the
	// number of the last one begun, and of the last one published.
	// passFinished is closed, and replaced, as each one is published, waking
	// whoever waits on a fresh list (RefreshProvidersAndWait). All three start
	// zero; passFinished is made on first use.
	passesStarted  atomic.Int64
	passesFinished atomic.Int64
	passFinished   atomic.Pointer[chan struct{}]
	// providersReady is closed once the first provider refresh completes.
	// Lookups that derive their answer from the live provider list (the
	// implicit default-model selection) wait on it so a conversation created
	// during the startup discovery window is seeded from the real provider set
	// rather than the still-empty cache. providersReadyOnce guards the close.
	providersReady     chan struct{}
	providersReadyOnce sync.Once
	// lastListedModels holds, per provider name, the []provider.ModelInfo of
	// its last model listing that succeeded. A listing that fails says nothing
	// new about a model's limits, so computeProviders republishes these rather
	// than replace reported windows with the provider's static stand-ins — one
	// timed-out catalog request must not shrink a window to a third and compact
	// conversations against it. Starts empty; written from the per-provider
	// goroutines of one computation.
	lastListedModels sync.Map
}

// RefreshProviders queues a provider-list recomputation. Safe to call from any
// goroutine. refreshRequests is a dirty latch: bursts coalesce to one queued
// request, including while a computation is in flight. A request accepted during
// a computation remains queued for the actor's next pass.
func (s *Server) RefreshProviders() {
	if s.test.offlineProviders {
		// Tests mock the provider list; nothing will ever populate the cache, so
		// open the readiness gate immediately to keep default-model lookups from
		// waiting out the full timeout.
		s.markProvidersReady()
		return
	}
	select {
	case s.refreshRequests <- struct{}{}:
	default:
	}
}

// RefreshProvidersAndWait recomputes the provider list and answers with it:
// the list of a recomputation that began after the call, so it reflects
// whatever changed before it — a sign-in, a key, a server started. It waits on
// the recomputation itself, however long its probes take, until ctx ends.
//
// Coalescing still holds: a request that joins one already queued is served
// by that one, which has not begun yet and so is fresh enough.
func (s *Server) RefreshProvidersAndWait(ctx context.Context) ([]ProviderStatus, error) {
	if s.test.offlineProviders {
		s.RefreshProviders()
		return s.cachedProviders(), nil
	}
	want := s.passesStarted.Load() + 1
	s.RefreshProviders()
	for {
		// The channel is taken before the count is read: a pass publishes its
		// count before it closes the channel, so none is missed between the two.
		finished := s.passFinishedChan()
		if s.passesFinished.Load() >= want {
			return s.cachedProviders(), nil
		}
		select {
		case <-finished:
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-s.shutdownChan:
			return nil, errors.New("server is shutting down")
		}
	}
}

// passFinishedChan is the channel the next published recomputation closes.
func (p *providerRefresh) passFinishedChan() chan struct{} {
	for {
		if ch := p.passFinished.Load(); ch != nil {
			return *ch
		}
		ch := make(chan struct{})
		p.passFinished.CompareAndSwap(nil, &ch)
	}
}

// passPublished records that recomputation pass has been published, and wakes
// those waiting on one.
func (p *providerRefresh) passPublished(pass int64) {
	p.passesFinished.Store(pass)
	next := make(chan struct{})
	if prev := p.passFinished.Swap(&next); prev != nil {
		close(*prev)
	}
}

func (s *Server) runProviderRefreshActor() {
	for {
		select {
		case <-s.shutdownChan:
			return
		case <-s.refreshRequests:
			pass := s.passesStarted.Add(1)
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			compute := s.computeProvidersFunc
			if compute == nil {
				compute = s.computeProviders
			}
			list := compute(ctx)
			cancel()
			s.providersList.Store(&list)
			s.markProvidersReady()
			// This snapshot is the settled, post-compute list — clients that gate
			// startup decisions on real provider availability should trust it.
			s.broadcastToAll(providersUpdateFrame{Type: frameProvidersUpdate, Providers: list, Ready: true})
			s.passPublished(pass)
		}
	}
}

// markProvidersReady opens the providers-ready gate exactly once. Called when
// the first provider refresh completes (and immediately in test mode).
func (p *providerRefresh) markProvidersReady() {
	p.providersReadyOnce.Do(func() { close(p.providersReady) })
}

// providersReadyNow reports whether the first provider refresh has completed,
// without blocking. Used to stamp the connect-time seed push so clients can tell
// a pre-compute snapshot from the settled list.
func (p *providerRefresh) providersReadyNow() bool {
	select {
	case <-p.providersReady:
		return true
	default:
		return false
	}
}

// awaitProvidersReady blocks until the first provider refresh has populated the
// cache, the request context is cancelled, the server shuts down, or
// ProvidersReadyTimeout elapses — whichever comes first. In steady state the
// gate is already open and this returns immediately; it only ever waits during
// the startup discovery window (or a watchdog re-exec restart).
//
// A test server has nothing to wait for and says so by opening the gate. Its
// provider list is mocked, so no discovery will ever populate the cache, and
// the one thing that would open the gate — RefreshProviders — is called at
// startup only by the background services, which start after the engine
// connects. A test server that never reaches them keeps the gate shut for its
// whole life, and every conversation created on it is then charged the full
// timeout inside its create request, since the handler resolves the default
// model before it seeds the doc.
func (s *Server) awaitProvidersReady(ctx context.Context) {
	if s.test.offlineProviders {
		s.markProvidersReady()
		return
	}
	select {
	case <-s.providersReady:
	case <-ctx.Done():
	case <-s.shutdownChan:
	case <-time.After(ProvidersReadyTimeout):
	}
}

// cachedProviders returns the most recent provider list, or an empty slice
// if no refresh has completed yet.
func (p *providerRefresh) cachedProviders() []ProviderStatus {
	if p := p.providersList.Load(); p != nil {
		return *p
	}
	return []ProviderStatus{}
}
