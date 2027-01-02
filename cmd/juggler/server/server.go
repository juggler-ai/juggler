//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/gitops"
	"juggler/cmd/juggler/jobs"
	"juggler/cmd/juggler/providers/accounts"
	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/syswake"
	"juggler/cmd/juggler/term"
	"juggler/cmd/juggler/worker"
	"juggler/cmd/juggler/workspace"
	"juggler/internal/jlog"
	"juggler/internal/pagetmpl"
	"juggler/internal/updatecheck"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
)

// Timeout configuration for background provider/model operations.
const (
	// ProviderInitTimeout bounds a single upstream model-list call. Kept short
	// so that a slow / hung upstream cannot accumulate live TLS connections
	// across repeated UI-driven /api/providers requests.
	ProviderInitTimeout = 10 * time.Second

	// ProvidersReadyTimeout bounds how long a default-model lookup waits for the
	// first provider refresh to populate the cache before deriving an answer
	// from whatever is cached. It exceeds ProviderInitTimeout so the slowest
	// provider's model discovery (e.g. the claudecode CLI) can complete.
	ProvidersReadyTimeout = ProviderInitTimeout + 2*time.Second
)

// sameOriginCheck is the WebSocket upgrader's Origin gate. Browsers send an
// Origin header on cross-origin WebSocket handshakes; a same-origin page
// either omits it or sends one whose host matches the request's Host header.
// Non-browser clients (CLI tools, integration tests) typically omit Origin,
// which we allow — the listener is on loopback, and anything from elsewhere
// arrives through the machine server, which decides who gets that far. The
// check exists to stop a different web page the user is
// browsing from opening a socket to the local agent.
//
// Every client — browsers through the machine server, the desktop app's
// windows, and the hidden engine WebView — reaches the server over plain
// http://<host>/..., so their Origin matches r.Host uniformly and the check
// needs no special cases.
func sameOriginCheck(r *http.Request) bool {
	// Modern browsers stamp Sec-Fetch-Site on the handshake; a "cross-site" value
	// is a definitive cross-origin signal even when Origin is absent or spoofed,
	// so reject it outright before trusting the Origin/Host comparison below.
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	return u.Host == r.Host
}

// unmarshalWS decodes a raw WebSocket message into T, logging a parse error and
// returning ok=false on failure. The caller should `continue` the read loop on
// ok=false.
func unmarshalWS[T any](data []byte, label string) (T, bool) {
	var v T
	if err := json.Unmarshal(data, &v); err != nil {
		jlog.Error("WebSocket: failed to parse %s: %v", label, err)
		return v, false
	}
	return v, true
}

// serverAPIs are the handler groups the /api surface is split across, each
// owning one slice of it and constructed once in New. Embedded in Server, so
// every call site still reads s.opsAPI — the grouping is for the declaration,
// not the callers.
type serverAPIs struct {
	opsAPI            *handlers.OpsAPI
	completionsAPI    *handlers.CompletionsAPI
	extensionsAPI     *handlers.ExtensionsAPI
	userCommandsAPI   *handlers.UserCommandsAPI
	skillsAPI         *handlers.SkillsAPI
	skillsRegistryAPI *handlers.SkillsRegistryAPI
	configAPI         *handlers.ConfigAPI
	modelPrefsAPI     *handlers.ModelPreferencesAPI
	decisionModelAPI  *handlers.DecisionModelAPI
	enrichModelAPI    *handlers.EnrichModelAPI
	modelTierAPI      *handlers.ModelTierAPI
	// systemPromptPresetsAPI serves user-saved system-prompt presets and the
	// chosen session-default preset id (~/.juggler/system-prompt-presets.json).
	systemPromptPresetsAPI *handlers.SystemPromptPresetsAPI
}

// serverStores are the JSON-backed preference stores under ~/.juggler, all
// user-global rather than per-project. Embedded in Server.
//
// The global settings document is not one of them: Server.settings owns it, an
// actor that runs its own goroutine (settings.go).
type serverStores struct {
	defaultModelStore  *core.DefaultModelStore
	cheapModelStore    *core.CheapModelStore
	decisionModelStore *core.DecisionModelStore
	enrichModelStore   *core.EnrichModelStore
	standardModelStore *core.ModelTierStore
	advancedModelStore *core.ModelTierStore
	recentModelsStore  *core.RecentModelsStore
}

// wsFleet is the WebSocket side of the server: how a connection is upgraded,
// who is connected, and what is accounted. Embedded in Server.
//
// The upgrader is part of the Server literal New builds. hub and stats each
// start a goroutine, so New makes them in its last phase, which cannot fail.
type wsFleet struct {
	upgrader websocket.Upgrader
	// hub owns the set of all connected WebSocket clients — used for full-fleet
	// broadcasts (providers-update, shutdown notices).
	hub *clientHub
	// testPool is what a test pool installs on this server (see
	// test_process_pids.go); empty in a production build.
	testPool testPoolHooks
	// serverBeatIntervalNs overrides serverBeatInterval when non-zero, and with it
	// the link-check tick derived from it. Test-only seam (see link_liveness.go).
	serverBeatIntervalNs atomic.Int64
	// viewerSilenceWindowNs overrides viewerSilenceWindow when non-zero, so a test
	// need not wait out the production one. Test-only seam.
	viewerSilenceWindowNs atomic.Int64
	// stats, when non-nil (JUGGLER_WS_STATS set), accounts WebSocket payload
	// bytes per direction / message type and periodically logs a table plus the
	// modeled permessage-deflate ratio. Diagnostic only; nil in normal runs.
	stats *wsStats
}

// Server represents the HTTP server
type Server struct {
	serverAPIs
	serverStores
	providerRefresh
	wsFleet

	router   *mux.Router
	addr     string
	listener net.Listener     // Bound listener (set after BindPort())
	devMode  bool             // Inspector / right-click menu + front-end JUGGLER_DEV_MODE (no source checkout needed)
	assets   assetSource      // Where the web/ tree is read from: the embed, or under --assets-from-disk a source checkout's
	test     testCapabilities // What a test server does differently; all off unless RegisterTestRoutes completed

	indexTemplate *pagetmpl.Template // Template for index.html with cache busting, parsed once in New; from disk, serveIndex parses its own per request
	staticVersion string             // Cache-busting segment of static paths, /v<staticVersion>/ (see mintStaticVersion)
	apiToken      string             // Per-instance token gating the sensitive /api surface + viewer WS (see api_auth.go)
	// bootID names this server instance to its clients, in the session message
	// every connection is seeded with. It is minted next to staticVersion and
	// apiToken because it stands for both: a page served by one instance carries
	// that instance's token and its cache-busted asset URLs, so against a
	// different instance every guarded API call is refused, and every dynamic
	// import 404s unless the two serve identical assets. A client that reconnects and reads an unchanged boot
	// id knows the link merely blipped and can catch up with a Yjs state-vector
	// resync; a changed one means the page itself is stale and must be reloaded.
	bootID            string
	startTime         time.Time // Server start time for health/instance endpoint
	shutdownChan      chan struct{}
	shutdownOnce      sync.Once
	lifecycleProgress func(stage string)  // Told each stage of a retirement decision or of Shutdown as it begins (SetLifecycleProgress); nil tells no one
	workerManager     *worker.Manager     // Go worker manager
	stopWake          func()              // Drops the system-wake subscription New took for workerManager; nil before New finishes
	stopProcessWatch  func()              // Drops the process-inventory subscription New took; nil before New finishes
	extraRoutes       func(r *mux.Router) // Optional Config.ExtraRoutes hook, invoked at the end of setupRoutes
	ingressSecret     string              // Config.IngressSecret: the supervisor's proof that a caller is off loopback ("" when there is no supervisor)
	supervisor        Supervisor          // Config.Supervisor: the machine server this session's exposure switches go to (zero when there is none)
	previews          *previews           // The session's web previews: loopback ports served to its viewers (preview.go)

	// conversationCache holds the per-conversation Provider.Conversation
	// handles: one handle per (convID, providerName, model), opened lazily
	// on first LLM call, closed on conversation delete or server shutdown.
	conversationCache *conversationCache

	// quickCompleteSem is a counting semaphore bounding concurrent out-of-band
	// QuickComplete calls (the /api/llm/complete endpoint + the auto-namer), so
	// plugins can't turn the endpoint into a provider firehose. Buffered to the
	// cap; a full buffer means an over-cap caller is rejected fast rather than
	// queued. Created in the server constructor.
	quickCompleteSem chan struct{}

	// cheapModelNoticeOnce holds the one nudge a run gets about there being no
	// cheap model to run micro-tasks on (see cheapModelForTask). Per-run rather
	// than persisted: the message is about configuration, so a restart is a fair
	// moment to mention it again, and nothing has to be written down.
	cheapModelNoticeOnce sync.Once

	// engine supervises the hidden engine's connection: whether its realm is
	// alive, and evicting and reviving it when it is not (engine_supervisor.go).
	engine engineSupervisor

	// The project's state (see projectState).
	projectState atomic.Pointer[projectState]

	// updateChecker polls the remote version manifest (juggler.studio) and holds
	// the latest "new version available" decision in memory. Created in New; its
	// poll loop is started by StartBackgroundServices (production only — skipped in test
	// mode so the suite never reaches the network). nil only before New finishes.
	updateChecker *updatecheck.Checker

	// settings owns the global settings document (~/.juggler/settings.json),
	// the single source of truth for the user's update mode. Created in New; the
	// update-checker's Enabled gate and the /api/settings handlers read/write
	// through it. nil only before New finishes (and in bare test Servers).
	settings *settingsStore

	// oneShot is the round-trip behind `juggler run`: one prompt handed to the
	// engine, one result back. Idle in every other run (see one_shot.go).
	oneShot oneShotRoundTrip

	// agentRuns is the session's ephemeral agent runs in flight (agent_runs.go).
	agentRuns agentRunHub
	// agentRunModelResolver, when set, replaces resolveAgentRunModel's own
	// resolution. Tests set it; production leaves it nil.
	agentRunModelResolver func(context.Context, json.RawMessage) (core.ModelRef, error)

	// topics is what clients have subscribed to (see topics.go), made by
	// topicHub on first use.
	topics     *topicHub
	topicsOnce sync.Once
	// pathWatch watches the files viewers name on the file topic (see
	// file_topic.go), made by pathWatcher on first use.
	pathWatch     *core.PathWatcher
	pathWatchErr  error
	pathWatchOnce sync.Once
	// jobs is every job, running and lately ended (see jobs.go), made by
	// jobHub on first use.
	jobs     *jobs.Hub
	jobsOnce sync.Once
	// terms is every terminal the Terminal pin shows (see terminals.go), made
	// by terminals on first use; nil until then, which those that only act on
	// existing terminals read as none.
	terms     atomic.Pointer[term.Registry]
	termsOnce sync.Once
	// gitAskpassExe is the program git runs to ask the user a question
	// (git_askpass.go); "" is this server's own binary.
	gitAskpassExe string
	// gitWatchResolve resolves the workspaces a git watch or a git job names,
	// in place of GitTrees().ResolveGit when set. Test-only seam.
	gitWatchResolve workspace.ResolveFunc
	// gitWriteScript and gitWatchScript make a git write and a git watch in
	// place of gitops's when set (see gitWrite, gitWatch). Test-only seams.
	gitWriteScript func(ctx context.Context, root string, op gitops.Op, hooks gitops.Hooks) (gitops.Result, error)
	gitWatchScript func(ctx context.Context, root string) (<-chan []gitops.Change, error)
}

// EngineReadyGate blocks until the always-alive hidden engine WebView is
// connected and ready to execute tools, returning true on success and false
// when the engine is not coming or ctx is done. Wired from the production
// headless path via SetEngineReadyGate (see startEngineHost in
// app/engine_lifecycle.go); it only blocks while the engine is starting or
// being revived.
type EngineReadyGate func(ctx context.Context) bool

// Config contains server configuration
type Config struct {
	SessionManager *core.SessionManager
	Host           string
	Port           int
	DevMode        bool               // If true, enable the web inspector / right-click menu (front-end dev mode); no source checkout required
	AssetsFromDisk bool               // If true, serve static files from the on-disk web/ tree with live reload; requires a source checkout
	ProjectPath    string             // Project root path (for resolving static files when AssetsFromDisk is set)
	BootLock       *core.InstanceLock // Optional boot-time instance lock; ownership transfers to server.
	// ExtraRoutes, if set, is called at the end of setupRoutes with the
	// server's router, so a wrapping distribution can register additional
	// HTTP routes without editing this package. Routes registered here pass
	// through the same router-wide middleware as built-ins: CORS, cache
	// control, and — for paths under /api/ — the per-instance
	// session-token auth (see apiAuthMiddleware). Must not shadow existing
	// routes.
	ExtraRoutes func(r *mux.Router)

	// IngressSecret is the secret a machine-server session child was spawned
	// with (internal/ingress). A request carrying it in ingress.Header is one
	// the supervisor forwarded from a caller off loopback, and is tagged as
	// remote ingress (see supervisorIngressMiddleware). Empty for any other
	// server, which then ignores the header.
	IngressSecret string

	// APIToken is the API token to serve, minted by whoever spawned this
	// session child (ingress.TokenEnv), which holds it to call the API. Empty
	// for any other server, which mints its own.
	APIToken string

	// Supervisor is the machine server that spawned this session child, which
	// owns LAN access and tunnels (see setupConnectivityRoutes). Zero for any
	// other server, which then offers no exposure switches.
	Supervisor Supervisor
}

// New creates a new server.
//
// It runs in three phases, so no half-built Server is ever reachable, no
// field is written twice, and nothing that starts a goroutine or subscribes to
// anything process-wide runs before the last error return:
//
//  1. Everything that can fail, none of which needs a Server: the preference
//     and credentials stores, the asset source and the index template. Then
//     the worker manager, the first thing that starts a goroutine.
//  2. The Server itself, as one literal holding every field that needs no
//     reference to it.
//  3. What closes over the Server, each field assigned once while still zero:
//     the project state, the conversation cache, the handler APIs, the client
//     hub, the settings actor, the update checker and the WebSocket stats, the
//     routes, and last the process-global subscriptions. Nothing here fails.
func New(cfg Config) (*Server, error) {
	if cfg.SessionManager == nil {
		return nil, fmt.Errorf("session manager is required")
	}

	// Phase 1.
	stores, systemPromptPresetStore, err := newServerStores()
	if err != nil {
		return nil, err
	}
	assets := resolveAssetSource(cfg.AssetsFromDisk, initialProjectPath(cfg))
	indexTemplate, err := parseIndexTemplate(assets)
	if err != nil {
		return nil, fmt.Errorf("failed to load index template: %w", err)
	}
	credStore, err := core.NewCredentialsStore()
	if err != nil {
		return nil, fmt.Errorf("failed to create config API: failed to create credentials store: %w", err)
	}
	apiToken := cfg.APIToken
	if apiToken == "" {
		apiToken = mintAPIToken()
	}
	wm := worker.NewManager()

	// Phase 2.
	s := &Server{
		serverStores: stores,
		providerRefresh: providerRefresh{
			refreshRequests: make(chan struct{}, 1),
			providersReady:  make(chan struct{}),
		},
		wsFleet:          wsFleet{upgrader: newWSUpgrader()},
		router:           mux.NewRouter(),
		addr:             fmt.Sprintf("%s:%d", cfg.Host, cfg.Port),
		devMode:          cfg.DevMode,
		assets:           assets,
		indexTemplate:    indexTemplate,
		staticVersion:    mintStaticVersion(assets.fromDisk),
		apiToken:         apiToken,
		bootID:           generateClientID(),
		startTime:        time.Now(),
		shutdownChan:     make(chan struct{}),
		workerManager:    wm,
		extraRoutes:      cfg.ExtraRoutes,
		ingressSecret:    cfg.IngressSecret,
		supervisor:       cfg.Supervisor,
		quickCompleteSem: make(chan struct{}, quickCompleteConcurrency),
		previews:         newPreviews(),
	}

	// Phase 3.
	s.seedProjectState(cfg)
	s.conversationCache = newConversationCache(s.ProjectPath)
	sessionAPI := s.newSessionAPI()
	s.serverAPIs = s.newServerAPIs(credStore, systemPromptPresetStore)

	s.hub = newClientHub()
	s.settings = newSettingsStore()
	s.updateChecker = s.newUpdateChecker()
	s.stats = newWSStats()

	// First, so the API auth and every handler after it see a caller the
	// supervisor vouched for as remote ingress.
	s.router.Use(s.supervisorIngressMiddleware)
	s.router.Use(s.pageHostMiddleware)
	s.router.Use(s.apiAuthMiddleware)

	s.setupSessionRoutes(sessionAPI)
	s.setupConfigRoutes(s.configAPI)
	s.setupConnectivityRoutes()
	s.setupLogsRoutes()
	s.setupPreviewRoutes()
	s.setupRoutes()

	// The provider-usage counter is process-global, so it is installed below
	// every error return, beside the other process-wide subscriptions.
	accounts.SetConversationCounter(func(providerID string) (int, error) {
		return countConversationsUsing(wm, s.ProjectPath(), providerID)
	})

	s.wireWorkerManager()
	go s.runProviderRefreshActor()

	// The process inventory is process-global as well, so its subscription is
	// taken beside the wake one, below every error return, and Shutdown drops it.
	s.stopProcessWatch = s.watchProcesses()

	// When the OS resumes from sleep, cancel any in-flight LLM request whose
	// connection the sleep likely dropped, so the turn fails fast instead of
	// riding the LLMTimeout backstop. syswake.Fire() is called from the
	// platform sleep/wake observer (darwin: the NSWorkspace DidWake hook). The
	// subscription is process-global, so it is taken last — no error return
	// below it can strand one — and Shutdown drops it.
	s.stopWake = syswake.OnWake(wm.SystemDidWake)

	return s, nil
}

// newServerStores opens the user-global preference stores, and the
// system-prompt preset store the presets API is built on. A recent-models store
// that cannot be opened is left nil, which its routes answer as unavailable.
func newServerStores() (serverStores, *core.SystemPromptPresetStore, error) {
	defaultModelStore, err := core.NewDefaultModelStore()
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create default model store: %w", err)
	}
	cheapModelStore, err := core.NewCheapModelStore()
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create cheap model store: %w", err)
	}
	decisionModelStore, err := core.NewDecisionModelStore()
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create decision model store: %w", err)
	}
	enrichModelStore, err := core.NewEnrichModelStore()
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create enrich model store: %w", err)
	}
	standardModelStore, err := core.NewModelTierStore(core.ModelTierStandard)
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create standard model store: %w", err)
	}
	advancedModelStore, err := core.NewModelTierStore(core.ModelTierAdvanced)
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create advanced model store: %w", err)
	}
	systemPromptPresetStore, err := core.NewSystemPromptPresetStore()
	if err != nil {
		return serverStores{}, nil, fmt.Errorf("failed to create system prompt preset store: %w", err)
	}
	recentModels, _ := core.NewRecentModelsStore()
	return serverStores{
		defaultModelStore:  defaultModelStore,
		cheapModelStore:    cheapModelStore,
		decisionModelStore: decisionModelStore,
		enrichModelStore:   enrichModelStore,
		standardModelStore: standardModelStore,
		advancedModelStore: advancedModelStore,
		recentModelsStore:  recentModels,
	}, systemPromptPresetStore, nil
}

// newSessionAPI builds the /api/session handlers over this server's session,
// worker manager and broadcasts.
func (s *Server) newSessionAPI() *handlers.SessionAPI {
	sessionAPI := handlers.NewSessionAPI(s.SessionManager, s.workerManager, serverBroadcaster{srv: s}, func(convID string) {
		// Releases conversation-scoped provider resources on delete without
		// SessionAPI depending on this package's types.
		if cc := s.conversationCache; cc != nil {
			cc.CloseConversation(convID)
		}
	}, s.resolveDefaultModel)
	sessionAPI.SetAgentRunBinder(s.bindAgentRun)
	sessionAPI.SetWorkspaceResolver(func(id string) (workspace.Workspace, error) { return s.Workspaces().Resolve(id) })
	sessionAPI.SetBoardLiveness(func() core.BoardLiveness {
		// nil only on a Server built without New.
		if s.hub == nil {
			return core.BoardLiveness{}
		}
		return boardLiveness(s.hub.viewerClients())
	})
	return sessionAPI
}

// newServerAPIs builds the handler groups the /api surface is split across,
// over this server's stores and accessors and the stores New opened for them.
func (s *Server) newServerAPIs(credStore *core.CredentialsStore, systemPromptPresetStore *core.SystemPromptPresetStore) serverAPIs {
	configAPI := handlers.NewConfigAPI(credStore, s.ProjectPath, s.RefreshProviders, func() {
		s.broadcastToAll(pluginChangedFrame{Type: framePluginChanged, Path: "config/plugins"})
	})
	// Hand the config API the customisable half of the built-in auto-name prompt
	// so the settings UI shows it verbatim as the custom-instruction placeholder.
	// The fixed data guard is appended server-side and never surfaced.
	configAPI.AutoNameDefaultPrompt = autoNameTitleInstruction

	skillsAPI := handlers.NewSkillsAPI(s.ProjectPath)
	return serverAPIs{
		// Every handler that acts on a conversation's tree resolves it through
		// the server's one resolver (Server.Workspaces), which reads the live
		// project and session on each request.
		opsAPI:            s.newOpsAPI(),
		completionsAPI:    handlers.NewCompletionsAPI(s.Workspaces().Resolve),
		extensionsAPI:     createExtensionsAPI(s.assets),
		userCommandsAPI:   handlers.NewUserCommandsAPI(s.ProjectPath),
		skillsAPI:         skillsAPI,
		skillsRegistryAPI: handlers.NewSkillsRegistryAPI(s.ProjectPath, skillsAPI),
		configAPI:         configAPI,
		modelPrefsAPI:     handlers.NewModelPreferencesAPI(s.defaultModelStore, s.cheapModelStore, s.recentModelsStore, s.resolveDefaultModel, s.resolveCheapModel),
		decisionModelAPI:  handlers.NewDecisionModelAPI(s.decisionModelStore, s.resolveDecisionModel),
		enrichModelAPI:    handlers.NewEnrichModelAPI(s.enrichModelStore, s.resolveEnrichModel, s.enrichModelServes),
		modelTierAPI: handlers.NewModelTierAPI([]*core.ModelTierStore{s.standardModelStore, s.advancedModelStore},
			s.resolveAgentModel, s.resolveModelSpec),

		systemPromptPresetsAPI: handlers.NewSystemPromptPresetsAPI(systemPromptPresetStore),
	}
}
