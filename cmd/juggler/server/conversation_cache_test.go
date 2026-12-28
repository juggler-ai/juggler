//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"errors"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
)

type capabilityCacheProvider struct {
	opened *[]*capabilityCacheConversation
}

func (p *capabilityCacheProvider) Name() string { return "test_capability_cache" }
func (p *capabilityCacheProvider) ListModelsWithInfo(context.Context) ([]provider.ModelInfo, error) {
	return nil, nil
}
func (p *capabilityCacheProvider) OpenConversation(context.Context, string) (provider.Conversation, error) {
	conv := &capabilityCacheConversation{}
	*p.opened = append(*p.opened, conv)
	return conv, nil
}

type capabilityCacheConversation struct {
	closed      bool
	submits     int
	lastRequest provider.MessageRequest
	cancel      func()
	// cancelled, when set, receives the thread each Cancel names.
	cancelled chan string
}

func (c *capabilityCacheConversation) Submit(_ context.Context, req provider.MessageRequest, _ provider.StructuredStreamCallback) (*provider.StreamResult, error) {
	c.submits++
	c.lastRequest = req
	return &provider.StreamResult{}, nil
}
func (c *capabilityCacheConversation) Subscribe(provider.TurnSink) {}
func (c *capabilityCacheConversation) CacheTTL() time.Duration     { return 0 }
func (c *capabilityCacheConversation) Cancel(threadID string) {
	if c.cancel != nil {
		c.cancel()
	}
	if c.cancelled != nil {
		c.cancelled <- threadID
	}
}
func (c *capabilityCacheConversation) Close() error {
	c.closed = true
	return nil
}

func TestConversationCacheCapabilitiesArePartOfIdentity(t *testing.T) {
	const providerName = "test_capability_cache"
	var configs []provider.Config
	var opened []*capabilityCacheConversation
	provider.RegisterProvider(provider.ProviderInfo{Name: providerName}, func(cfg provider.Config) (provider.Provider, error) {
		configs = append(configs, cfg)
		return &capabilityCacheProvider{opened: &opened}, nil
	})

	cache := newConversationCache(nil)
	t.Cleanup(cache.Shutdown)
	credential := core.ProviderCredential{APIKey: "test-key"}
	firstCapabilities := provider.ModelCapabilities{ContextWindowTokens: 1000, MaxOutputTokens: 100}
	first, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", credential, firstCapabilities, "")
	if err != nil {
		t.Fatalf("first GetOrOpen: %v", err)
	}
	reused, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", credential, firstCapabilities, "")
	if err != nil {
		t.Fatalf("reused GetOrOpen: %v", err)
	}
	if reused != first {
		t.Fatal("unchanged capabilities did not reuse cached conversation")
	}
	if len(configs) != 1 || configs[0].ModelCapabilities != firstCapabilities {
		t.Fatalf("initial configs = %+v, want one config with capabilities %+v", configs, firstCapabilities)
	}

	secondCapabilities := provider.ModelCapabilities{ContextWindowTokens: 2000, MaxOutputTokens: 200}
	second, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", credential, secondCapabilities, "")
	if err != nil {
		t.Fatalf("changed GetOrOpen: %v", err)
	}
	if second == first {
		t.Fatal("changed capabilities reused incompatible cached conversation")
	}
	if len(configs) != 2 || configs[1].ModelCapabilities != secondCapabilities {
		t.Fatalf("changed configs = %+v, want second config with capabilities %+v", configs, secondCapabilities)
	}
	if len(opened) != 2 || !opened[0].closed {
		t.Fatalf("opened conversations = %+v, want old handle closed before replacement", opened)
	}
}

// A conversation's workspace is part of its handle identity. Rebinding one to
// another workspace must retire the old handle: it can hold a live CLI
// subprocess rooted in the tree the conversation has just left, and a turn that
// kept talking to it would be working in the wrong place with no sign of it.
func TestConversationCacheWorkspaceIsPartOfIdentity(t *testing.T) {
	const providerName = "test_workspace_cache"
	var configs []provider.Config
	var opened []*capabilityCacheConversation
	provider.RegisterProvider(provider.ProviderInfo{Name: providerName}, func(cfg provider.Config) (provider.Provider, error) {
		configs = append(configs, cfg)
		return &capabilityCacheProvider{opened: &opened}, nil
	})

	cache := newConversationCache(nil)
	t.Cleanup(cache.Shutdown)
	credential := core.ProviderCredential{APIKey: "test-key"}
	capabilities := provider.ModelCapabilities{ContextWindowTokens: 1000, MaxOutputTokens: 100}

	first, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", credential, capabilities, "/tmp/worktree-a")
	if err != nil {
		t.Fatalf("first GetOrOpen: %v", err)
	}
	reused, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", credential, capabilities, "/tmp/worktree-a")
	if err != nil {
		t.Fatalf("reused GetOrOpen: %v", err)
	}
	if reused != first {
		t.Fatal("the same workspace did not reuse the cached conversation")
	}
	if len(configs) != 1 || configs[0].WorkspaceRoot != "/tmp/worktree-a" {
		t.Fatalf("configs = %+v, want one config rooted at /tmp/worktree-a", configs)
	}

	second, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", credential, capabilities, "/tmp/worktree-b")
	if err != nil {
		t.Fatalf("rebound GetOrOpen: %v", err)
	}
	if second == first {
		t.Fatal("a rebound conversation reused the handle rooted in its old workspace")
	}
	if len(configs) != 2 || configs[1].WorkspaceRoot != "/tmp/worktree-b" {
		t.Fatalf("configs = %+v, want a second config rooted at /tmp/worktree-b", configs)
	}
	if len(opened) != 2 || !opened[0].closed {
		t.Fatalf("opened conversations = %+v, want the old handle closed before replacement", opened)
	}
}

// A thread switching model is retired from its old handle. While a sibling
// thread is still bound there, only the switching thread's work on it is
// cancelled — the sibling may be mid-turn; once the last thread leaves, the old
// handle is closed.
func TestConversationCacheModelSwitchRetiresOnlyThatThread(t *testing.T) {
	const providerName = "test_thread_retire_cache"
	var opened []*capabilityCacheConversation
	provider.RegisterProvider(provider.ProviderInfo{Name: providerName}, func(provider.Config) (provider.Provider, error) {
		return &capabilityCacheProvider{opened: &opened}, nil
	})

	cache := newConversationCache(nil)
	t.Cleanup(cache.Shutdown)
	credential := core.ProviderCredential{APIKey: "test-key"}
	capabilities := provider.ModelCapabilities{ContextWindowTokens: 1000, MaxOutputTokens: 100}
	open := func(threadID, model string) provider.Conversation {
		t.Helper()
		conv, err := cache.GetOrOpen(context.Background(), "conv", threadID, providerName, model, credential, capabilities, "")
		if err != nil {
			t.Fatalf("GetOrOpen(%q, %q): %v", threadID, model, err)
		}
		return conv
	}

	first := open("", "model-a")
	if open("sub", "model-a") != first {
		t.Fatal("a sibling thread on the same model did not share the handle")
	}
	old := opened[0]
	old.cancelled = make(chan string, 1)

	if open("sub", "model-b") == first {
		t.Fatal("a model switch reused the old model's handle")
	}
	select {
	case threadID := <-old.cancelled:
		if threadID != "sub" {
			t.Fatalf("old handle cancelled thread %q, want only the switching thread %q", threadID, "sub")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the switching thread's work on the old handle was never cancelled")
	}
	if old.closed {
		t.Fatal("old handle closed while the root thread was still bound to it")
	}
	if open("", "model-a") != first {
		t.Fatal("the root thread lost its handle when a sibling switched model")
	}

	open("", "model-b")
	if !old.closed {
		t.Fatal("old handle stayed open after its last thread switched away")
	}
}

func TestConversationCacheCancelDoesNotBlockOtherConversations(t *testing.T) {
	const providerName = "test_nonblocking_cancel_cache"
	var opened []*capabilityCacheConversation
	provider.RegisterProvider(provider.ProviderInfo{Name: providerName}, func(provider.Config) (provider.Provider, error) {
		return &capabilityCacheProvider{opened: &opened}, nil
	})

	cache := newConversationCache(nil)
	credential := core.ProviderCredential{APIKey: "test-key"}
	capabilities := provider.ModelCapabilities{ContextWindowTokens: 1000, MaxOutputTokens: 100}
	if _, err := cache.GetOrOpen(context.Background(), "stuck", "", providerName, "model", credential, capabilities, ""); err != nil {
		t.Fatalf("open stuck conversation: %v", err)
	}

	cancelStarted := make(chan struct{})
	releaseCancel := make(chan struct{})
	opened[0].cancel = func() {
		close(cancelStarted)
		<-releaseCancel
	}
	cancelDone := make(chan struct{})
	go func() {
		cache.CancelConversation("stuck", "")
		close(cancelDone)
	}()
	<-cancelStarted
	select {
	case <-cancelDone:
	case <-time.After(time.Second):
		t.Fatal("CancelConversation waited for provider cancellation to complete")
	}

	openDone := make(chan error, 1)
	go func() {
		_, err := cache.GetOrOpen(context.Background(), "unrelated", "", providerName, "model", credential, capabilities, "")
		openDone <- err
	}()
	select {
	case err := <-openDone:
		if err != nil {
			t.Fatalf("open unrelated conversation: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("unrelated conversation blocked behind provider cancellation")
	}

	sameDone := make(chan error, 1)
	go func() {
		_, err := cache.GetOrOpen(context.Background(), "stuck", "", providerName, "other-model", credential, capabilities, "")
		sameDone <- err
	}()
	select {
	case err := <-sameDone:
		t.Fatalf("same conversation raced provider cancellation: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	close(releaseCancel)
	select {
	case err := <-sameDone:
		if err != nil {
			t.Fatalf("switch cancelled conversation: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("same-conversation switch did not resume after cancellation")
	}
	cache.Shutdown()
}

func TestConversationCacheAdmissionContractFlowsFromProviderInfo(t *testing.T) {
	const providerName = "test_admission_contract_cache"
	var configs []provider.Config
	provider.RegisterProvider(provider.ProviderInfo{
		Name:               providerName,
		AllowUnknownLimits: true,
	}, func(cfg provider.Config) (provider.Provider, error) {
		configs = append(configs, cfg)
		opened := []*capabilityCacheConversation{}
		return &capabilityCacheProvider{opened: &opened}, nil
	})

	cache := newConversationCache(nil)
	t.Cleanup(cache.Shutdown)
	_, err := cache.GetOrOpen(context.Background(), "conv", "", providerName, "model", core.ProviderCredential{APIKey: "test-key"}, provider.ModelCapabilities{}, "")
	if err != nil {
		t.Fatalf("GetOrOpen: %v", err)
	}
	if len(configs) != 1 {
		t.Fatalf("configs = %d, want 1", len(configs))
	}
	got := configs[0].BudgetContract
	if !got.AllowUnknownLimits {
		t.Fatalf("budget contract = %+v, want unknown limits allowed", got)
	}
}

func TestConversationCacheAllowUnknownLimitsFlowsToAdmission(t *testing.T) {
	credential := core.ProviderCredential{APIKey: "test-key"}
	newCache := func() *conversationCache {
		cache := newConversationCache(nil)
		t.Cleanup(cache.Shutdown)
		return cache
	}
	register := func(name string, allowUnknown bool) *[]*capabilityCacheConversation {
		opened := &[]*capabilityCacheConversation{}
		provider.RegisterProvider(provider.ProviderInfo{Name: name, AllowUnknownLimits: allowUnknown}, func(provider.Config) (provider.Provider, error) {
			return &capabilityCacheProvider{opened: opened}, nil
		})
		return opened
	}

	// Unknown limits (zero capabilities) against a provider that did not opt
	// out must keep failing closed.
	closedName := "test_unknown_limits_closed_" + t.Name()
	register(closedName, false)
	closedConv, err := newCache().GetOrOpen(context.Background(), "conv", "", closedName, "model", credential, provider.ModelCapabilities{}, "")
	if err != nil {
		t.Fatalf("closed GetOrOpen: %v", err)
	}
	if _, err := closedConv.Submit(context.Background(), provider.MessageRequest{}, nil); err == nil {
		t.Fatal("closed provider admitted request with unknown limits")
	} else {
		var unknown *provider.UnknownContextLimitError
		if !errors.As(err, &unknown) {
			t.Fatalf("closed Submit error = %T %v, want UnknownContextLimitError", err, err)
		}
	}

	// A provider that declares AllowUnknownLimits (e.g. acp) must dispatch
	// unchecked, or every one of its turns would die at admission.
	openName := "test_unknown_limits_open_" + t.Name()
	opened := register(openName, true)
	openConv, err := newCache().GetOrOpen(context.Background(), "conv", "", openName, "model", credential, provider.ModelCapabilities{}, "")
	if err != nil {
		t.Fatalf("open GetOrOpen: %v", err)
	}
	if _, err := openConv.Submit(context.Background(), provider.MessageRequest{}, nil); err != nil {
		t.Fatalf("open provider rejected request despite AllowUnknownLimits: %v", err)
	}
	if len(*opened) != 1 || (*opened)[0].submits != 1 {
		t.Fatalf("opened = %+v, want exactly one passthrough submit", *opened)
	}
}

// switchingConversation can carry on under the models in accepts.
type switchingConversation struct {
	capabilityCacheConversation
	accepts  map[string]bool
	switched []string
}

func (c *switchingConversation) SwitchModel(model string) bool {
	if !c.accepts[model] {
		return false
	}
	c.switched = append(c.switched, model)
	return true
}

type switchingProvider struct{ opened *[]*switchingConversation }

func (p *switchingProvider) Name() string { return "test_switching_cache" }
func (p *switchingProvider) ListModelsWithInfo(context.Context) ([]provider.ModelInfo, error) {
	return nil, nil
}
func (p *switchingProvider) OpenConversation(context.Context, string) (provider.Conversation, error) {
	conv := &switchingConversation{accepts: map[string]bool{"model-b": true}}
	*p.opened = append(*p.opened, conv)
	return conv, nil
}

// A thread changing only its model, alone on a handle that can switch in
// place, keeps that handle and its live state rather than having it closed
// and reopened. A handle another thread is bound to is never switched under
// it, and one that cannot reach the model is replaced as before.
func TestConversationCacheSwitchesModelInPlace(t *testing.T) {
	const providerName = "test_switching_cache"
	var inits int
	var opened []*switchingConversation
	provider.RegisterProvider(provider.ProviderInfo{Name: providerName, AllowUnknownLimits: true}, func(provider.Config) (provider.Provider, error) {
		inits++
		return &switchingProvider{opened: &opened}, nil
	})
	cache := newConversationCache(nil)
	t.Cleanup(cache.Shutdown)
	open := func(threadID, model string) provider.Conversation {
		t.Helper()
		conv, err := cache.GetOrOpen(context.Background(), "conv", threadID, providerName, model, core.ProviderCredential{}, provider.ModelCapabilities{}, "")
		if err != nil {
			t.Fatalf("GetOrOpen(%q, %q): %v", threadID, model, err)
		}
		return conv
	}

	first := open("", "model-a")
	if open("", "model-b") != first {
		t.Fatal("a model the handle can switch to opened a new handle")
	}
	if inits != 1 || opened[0].closed || len(opened[0].switched) != 1 {
		t.Fatalf("inits=%d closed=%v switched=%v, want the one handle switched to model-b", inits, opened[0].closed, opened[0].switched)
	}
	if open("", "model-b") != first {
		t.Fatal("the switched handle is not the one cached for its new model")
	}

	// A model it cannot reach: replaced, as before.
	if open("", "model-c") == first || !opened[0].closed {
		t.Fatal("a refused switch did not replace the handle")
	}

	// With a sibling thread on the handle, switching it would move the
	// sibling's model too: a new handle instead.
	shared := open("", "model-a")
	open("sub", "model-a")
	if open("sub", "model-b") == shared {
		t.Fatal("a handle shared with another thread was switched under it")
	}
	if n := len(opened); n != 4 || len(opened[2].switched) != 0 {
		t.Fatalf("opened %d handles, the shared one switched %v; want 4 and none", n, opened[2].switched)
	}
}
