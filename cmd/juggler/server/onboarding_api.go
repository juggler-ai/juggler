//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"cmp"
	"net/http"
	"slices"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/server/handlers"
)

const (
	claudeCodeProviderName = "claudecode"
	codexProviderName      = "openaicodex"
)

// onboardingDetection is what first-run setup needs in order to say something
// specific instead of "no providers configured". Each field answers a question
// that changes what the user should be told to do next, and they are reported
// separately because the interesting cases are the ones where they disagree:
// the Claude desktop app without the CLI, or a Codex login with no CLI at all.
type onboardingDetection struct {
	ClaudeDesktopApp bool `json:"claudeDesktopApp"`
	ClaudeCLI        bool `json:"claudeCLI"`
	ChatGPTApp       bool `json:"chatgptApp"`
	CodexCLI         bool `json:"codexCLI"`
	// CodexSignedIn is read from the login on disk rather than from the provider
	// cache, because the ChatGPT app writes that login without the CLI ever being
	// installed — so a machine with no codex binary can still be ready to work.
	CodexSignedIn bool `json:"codexSignedIn"`
	// LocalRuntime is the local model server setup can say the most about.
	LocalRuntime localRuntimeDetection `json:"localRuntime"`
	// AnyProviderAvailable is the completion signal: setup has nothing left to do
	// the moment one provider can actually serve a model.
	AnyProviderAvailable bool `json:"anyProviderAvailable"`
	ProvidersReady       bool `json:"providersReady"`
}

// localRuntimeDetection describes one local model server — Ollama, LM Studio
// and the like — by how far it is from serving a conversation. A runtime that
// is running, switched on and serving a model is simply an available provider,
// and setup never opens; the cases here are the ones short of that, each of
// which is one specific step away: start the server, download a model, or
// switch the provider back on.
type localRuntimeDetection struct {
	// Provider names the runtime ("ollama", "lmstudio"), or is empty when none is
	// installed or running.
	Provider string `json:"provider,omitempty"`
	// Running reports that its server answers Juggler's probe. A runtime that is
	// installed but not running is one Juggler cannot see yet.
	Running bool `json:"running"`
	// SwitchedOff reports that the user switched the provider off in Juggler,
	// which also stops Juggler listing its models.
	SwitchedOff bool `json:"switchedOff"`
	// HasModels reports that the provider lists at least one model.
	HasModels bool `json:"hasModels"`
}

// localRuntimePreference orders the local runtimes setup speaks about when
// several qualify: the two with a desktop app a newcomer is likely to have
// first, then the servers people run by hand.
var localRuntimePreference = []string{"ollama", "lmstudio", "llamacpp", "localai"}

// onboardingProbes is the seam the detection reads the world through, so the
// composition can be tested without the test's own machine deciding the answer.
type onboardingProbes struct {
	apps          func() core.InstalledApps
	claudeCLI     func() bool
	codexSignedIn func() bool
	// localRuntimes lists the local runtime providers, most preferred first.
	localRuntimes func() []string
	// running reports whether a local runtime's server answers.
	running func(providerName string) bool
	// switchedOff reports whether the user switched a provider off.
	switchedOff func(providerName string) bool
}

func realOnboardingProbes() onboardingProbes {
	return onboardingProbes{
		apps:          core.ProbeInstalledApps,
		claudeCLI:     func() bool { return provider.CheckAutoDetect(claudeCodeProviderName) },
		codexSignedIn: codexLoginPresent,
		localRuntimes: registeredLocalRuntimes,
		running:       provider.CheckAutoDetect,
		switchedOff: func(providerName string) bool {
			credStore, err := core.NewCredentialsStore()
			return err == nil && credStore.IsProviderSwitchedOff(providerName)
		},
	}
}

// registeredLocalRuntimes returns the registered providers that run models on
// this machine and can tell whether their server is up: FreeToRun, with an
// AutoDetect probe. Ordered by localRuntimePreference, then by name.
func registeredLocalRuntimes() []string {
	var names []string
	for _, info := range provider.ListProviderInfos() {
		if info.FreeToRun && info.AutoDetect != nil {
			names = append(names, info.Name)
		}
	}
	rank := func(name string) int {
		if i := slices.Index(localRuntimePreference, name); i >= 0 {
			return i
		}
		return len(localRuntimePreference)
	}
	slices.SortFunc(names, func(a, b string) int {
		if c := cmp.Compare(rank(a), rank(b)); c != 0 {
			return c
		}
		return strings.Compare(a, b)
	})
	return names
}

// codexLoginPresent reports whether the Codex login on disk resolves to a usable
// bearer. It asks the credentials store rather than stat-ing the file, so an
// expired token counts as signed out exactly as it does everywhere else. It
// ignores the provider's on/off switch: a user who switched Codex off is still
// signed in, and the setup flow sends them to settings rather than to a login.
func codexLoginPresent() bool {
	credStore, err := core.NewCredentialsStore()
	if err != nil {
		return false
	}
	_, err = credStore.ResolveOAuthLogin(codexProviderName)
	return err == nil
}

// handleOnboardingDetect reports what is installed on this machine.
//
// `refresh=1` is the "check again" the setup flow offers after sending someone
// off to install a CLI or start a server. It discards memoised auto-detection
// first, because the whole point of the button is that the machine has changed
// since the answer was taken, and it answers from a provider list recomputed
// after that: a server started a moment ago is switched on and listed by that
// recomputation, so reading the list before it lands would report the machine
// as it was.
func (s *Server) handleOnboardingDetect(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("refresh") == "1" {
		provider.InvalidateAutoDetect()
		if _, err := s.RefreshProvidersAndWait(r.Context()); err != nil {
			// The client went away or the server is stopping; nobody reads this.
			return
		}
	}
	handlers.WriteJSON(w, r, 0, s.detectOnboarding(realOnboardingProbes()))
}

func (s *Server) detectOnboarding(probes onboardingProbes) onboardingDetection {
	apps := probes.apps()
	return onboardingDetection{
		ClaudeDesktopApp:     apps.ClaudeDesktopApp,
		ClaudeCLI:            probes.claudeCLI(),
		ChatGPTApp:           apps.ChatGPTApp,
		CodexCLI:             apps.CodexCLI,
		CodexSignedIn:        probes.codexSignedIn(),
		LocalRuntime:         s.detectLocalRuntime(probes, apps),
		AnyProviderAvailable: s.anyProviderAvailable(),
		ProvidersReady:       s.providersReadyNow(),
	}
}

// detectLocalRuntime picks the local runtime setup should speak about: the
// most preferred one that is running, or failing that the most preferred one
// installed. A running server outranks an installed one because the user has
// already done the starting; only Ollama and LM Studio are recognised on disk.
func (s *Server) detectLocalRuntime(probes onboardingProbes, apps core.InstalledApps) localRuntimeDetection {
	installed := map[string]bool{"ollama": apps.Ollama, "lmstudio": apps.LMStudio}
	names := probes.localRuntimes()
	for _, name := range names {
		if probes.running(name) {
			return localRuntimeDetection{
				Provider:    name,
				Running:     true,
				SwitchedOff: probes.switchedOff(name),
				HasModels:   s.providerListsModels(name),
			}
		}
	}
	for _, name := range names {
		if installed[name] {
			return localRuntimeDetection{Provider: name}
		}
	}
	return localRuntimeDetection{}
}

// providerListsModels reports whether the named provider is available and
// lists at least one model.
func (s *Server) providerListsModels(providerName string) bool {
	for _, p := range s.cachedProviders() {
		if p.Name == providerName {
			return p.Available && len(p.ModelsWithContext) > 0
		}
	}
	return false
}

// anyProviderAvailable mirrors the client's own completion test: a provider that
// is available but lists no model cannot start a conversation, so it does not
// count as set up. Neither does one that cannot hold a conversation at all, such
// as a decision model.
func (s *Server) anyProviderAvailable() bool {
	for _, p := range s.cachedProviders() {
		if p.Available && !p.DecisionOnly && len(p.ModelsWithContext) > 0 {
			return true
		}
	}
	return false
}
