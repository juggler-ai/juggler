//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"sort"
	"sync"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/ops"
	"juggler/internal/jlog"
)

// managerOpKind identifies the type of operation sent to the Manager goroutine.
type managerOpKind int

const (
	mgrUpdateDeps managerOpKind = iota
	mgrSetEngineClient
	mgrClearEngineClient
	mgrGetOrCreate
	mgrInitHeadless
	mgrGet
	mgrRemove
	mgrHandleMessage
	mgrClientDisconnected
	mgrShutdown
	mgrCount
	mgrSetSyncThrottle
	mgrSystemWake
	mgrWorkers
	mgrTryRetire
	mgrConversationRestored
	mgrRecordBackgroundTaskSnapshot
)

// CancelLLMSessionFunc tears down provider-side state for an in-flight LLM
// session on ONE thread of a conversation, while preserving the resume anchor so
// the next turn stays cache-warm. Currently only the claudecode provider
// implements this with non-trivial behaviour: its persistent CLI subprocess can
// be parked inside MCP tools/call awaiting a result that the user has just
// cancelled, so the cancel must kill that subprocess without discarding the warm
// session. Other providers run one-shot LLM calls, so their cancellation is
// fully covered by ctx cancellation on the in-flight call. Safe no-op for
// unknown convIDs.
//
// threadItemID names the thread whose session to release — "" is the root
// thread, provider.CancelAllThreads every thread of the conversation. Naming it
// is what keeps one thread's Stop from killing the subprocess a sibling is
// streaming through: claudecode gives each thread its own CLI.
type CancelLLMSessionFunc func(conversationID, threadItemID string)

// StopToolCommandFunc ends the command a cancelled tool call has running, on the
// server, so the cancel does not wait on the engine that started it: an engine
// starved by the very command it is running, or not attached at all, would
// otherwise leave it running long after the call reads cancelled. The call is
// named as the engine named it when it started the command — threadItemID is the
// thread holding the tool-action, "" for the root. Safe no-op when the call has
// no command running.
type StopToolCommandFunc func(conversationID, threadItemID, toolUseID string)

// PathProviderFunc resolves a conversation id to its on-disk folder path.
// Returns ok=false if the conversation is unknown to the session store.
type PathProviderFunc func(convID string) (string, bool)

// NameProviderFunc resolves a conversation id to its human-readable tab name.
// Returns ok=false if the conversation is unknown to the session store.
//
// The name is the session store's to know — it is carried by the folder name,
// which the store owns and renames — so a worker that needs the name for a log
// filename or the auto-naming gate asks for it rather than decoding the path
// it was handed.
type NameProviderFunc func(convID string) (string, bool)

// SaveBinaryFunc persists the Yjs binary for a conversation. The
// implementation is expected to create the conversation's folder if it
// doesn't exist (e.g. for a newly-duplicated conversation) and to write
// atomically.
type SaveBinaryFunc func(convID string, data []byte) error

// BackgroundTaskSnapshot is the bounded task history persisted on its tool
// action — the shell registry's own snapshot type under the worker's name, so a
// snapshot travels from the registry to the document without being restated.
type BackgroundTaskSnapshot = ops.BackgroundTaskSnapshot

// managerOp is a message sent to the Manager's run goroutine.
type managerOp struct {
	kind           managerOpKind
	conversationID string
	authorID       string
	clientID       string
	msgType        string
	payload        json.RawMessage
	sendCallback   func(msg []byte)
	depsChange     func(*workerDeps)
	engineCallback func(convID string, msg []byte)
	syncThrottle   time.Duration
	initMessage    *InitMessage
	backgroundTask *BackgroundTaskSnapshot

	retireResult chan retirementResult
	// retireProgress is told of each worker's answer to a retirement probe
	// (TryRetire); nil tells no one.
	retireProgress func(answered, total int)

	// Response channels
	workerResult  chan *ConversationWorker
	boolResult    chan bool
	intResult     chan int
	workersResult chan map[string]*ConversationWorker
	seedResult    chan seedStarted
	done          chan struct{} // for synchronous operations (e.g., shutdown)
}

// Manager manages Go workers for conversations.
// Each conversation can have at most one active worker.
// A dedicated goroutine owns all state — no mutexes needed.
//
// The manager owns a parent context cancelled on Shutdown. Each worker is
// started with this ctx so a server-level shutdown propagates to every
// active LLM call without each caller having to plumb its own cancel func.
type Manager struct {
	ops    chan managerOp
	ctx    context.Context
	cancel context.CancelFunc

	// held is every project's held-send index (held_send_index.go), shared
	// with the workers that publish to it.
	held *heldSendIndex
	// attention is every project's attention summary (attention.go), shared
	// with the workers that publish to it.
	attention *attentionIndex
	// activity is every project's activity feed (activity_index.go), shared
	// with the workers that publish to it.
	activity *activityIndex
	// prepareWorker, when set, is handed each new worker before it starts.
	// Fixed at construction: the test seam that gives a worker the Manager
	// builds its clock and its scripted replies.
	prepareWorker func(*ConversationWorker)
}

// NewManager creates a new worker manager and starts its goroutine.
func NewManager() *Manager {
	return newManager(nil)
}

// newManager is NewManager with each new worker handed to prepare (when
// non-nil) before it starts.
func newManager(prepare func(*ConversationWorker)) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{
		ops:           make(chan managerOp, 64),
		ctx:           ctx,
		cancel:        cancel,
		held:          newHeldSendIndex(),
		attention:     newAttentionIndex(),
		activity:      newActivityIndex(),
		prepareWorker: prepare,
	}
	go m.run()
	return m
}

// run is the dedicated goroutine that owns all Manager state.
func (m *Manager) run() {
	workers := make(map[string]*ConversationWorker)         // conversationID -> worker
	clientConversations := make(map[string]map[string]bool) // clientID -> set of conversationIDs
	// removedConvs holds ids torn down by Remove (bin or permanent delete).
	// Remove returns before the caller moves the folder, so for that window the
	// path provider still resolves the id and a late client message would
	// recreate a worker for a conversation that is about to stop existing — one
	// whose every save is then silently dropped as unowned, and whose tab
	// outlives it. The id is cleared again by ConversationRestored.
	removedConvs := make(map[string]bool)
	// removals are the stops Remove started and did not wait for: its caller is
	// waiting to move the folder. Shutdown waits for them with the rest.
	var removals sync.WaitGroup
	var removing []<-chan struct{}
	retired := false
	// deps is what every worker is handed, the next new one included: each
	// set edits it and every live worker alike (mgrUpdateDeps).
	var deps workerDeps
	var engineClientID string
	var engineCallback func(convID string, msg []byte)
	var syncThrottle time.Duration

	// Helper to create a worker and register engine client. If requireKnown is
	// true, the conversation must not have been torn down by Remove and the
	// current pathProvider must still resolve the conversation id; this prevents
	// stale browser messages after delete/archive from recreating workers for
	// ids that no longer have active folders.
	createWorker := func(conversationID, authorID string, requireKnown bool) *ConversationWorker {
		if requireKnown {
			if removedConvs[conversationID] {
				jlog.Info("[worker.Manager] rejecting stale worker message for removed conv=%s", conversationID)
				return nil
			}
			if deps.pathProvider != nil {
				if _, ok := deps.pathProvider(conversationID); !ok {
					jlog.Info("[worker.Manager] rejecting stale worker message for unknown/deleted conv=%s", conversationID)
					return nil
				}
			}
		}
		w := NewConversationWorker(conversationID, authorID)
		if syncThrottle > 0 {
			w.SetSyncThrottle(syncThrottle)
		}
		snapshot := deps
		w.setDeps(func(d *workerDeps) { *d = snapshot })
		w.heldIndex = m.held
		w.attentionIndex = m.attention
		w.activityIndex = m.activity
		if m.prepareWorker != nil {
			m.prepareWorker(w)
		}
		w.Start(m.ctx)
		workers[conversationID] = w

		// Auto-register engine client on new workers
		if engineClientID != "" && engineCallback != nil {
			convIDCopy := conversationID
			cb := engineCallback
			w.SetCallback(engineClientID, func(msg []byte) {
				cb(convIDCopy, msg)
			})
			w.SetEngineClientID(engineClientID)
		}

		return w
	}

	for op := range m.ops {
		if op.kind != mgrShutdown && (retired || m.ctx.Err() != nil) {
			if !retired && op.retireResult != nil {
				op.retireResult <- retirementResult{err: m.ctx.Err()}
			} else {
				rejectRetired(op)
			}
			continue
		}
		switch op.kind {
		case mgrUpdateDeps:
			op.depsChange(&deps)
			for _, w := range workers {
				w.setDeps(op.depsChange)
			}

		case mgrSetSyncThrottle:
			// The one setting not carried to live workers: the batcher it sizes
			// is built before Start and is the run loop's from then on, so
			// existing workers keep their current window. Every dependency
			// reaches live workers too, which is safe because a worker holds
			// what it is handed as one snapshot replaced whole (worker_deps.go).
			syncThrottle = op.syncThrottle

		case mgrSetEngineClient:
			engineClientID = op.clientID
			engineCallback = op.engineCallback
			// Register on all existing workers
			for convID, w := range workers {
				convIDCopy := convID
				cb := op.engineCallback
				w.SetCallback(op.clientID, func(msg []byte) {
					cb(convIDCopy, msg)
				})
				w.SetEngineClientID(op.clientID)
				// Seed the newly-attached engine with the state of conversations
				// that were already loaded before it connected. A recreated
				// on-demand engine starts with an empty session and only
				// auto-loads a conversation on an incidental yjs-sync; without
				// this seed its approved tool-actions would never be observed
				// and so never execute (the "tools stuck forever" wedge).
				w.SendFromClient(op.clientID, msgResyncToOrigin, nil)
			}

		case mgrClearEngineClient:
			if engineClientID != op.clientID {
				continue
			}
			cid := engineClientID
			engineClientID = ""
			engineCallback = nil
			for _, w := range workers {
				w.RemoveCallback(cid)
			}

		case mgrGetOrCreate:
			if w, ok := workers[op.conversationID]; ok {
				op.workerResult <- w
			} else {
				op.workerResult <- createWorker(op.conversationID, op.authorID, false)
			}

		case mgrInitHeadless:
			// A load asks for a conversation already on disk, so it is refused
			// for one that is removed or unknown, as a client's first message
			// is; and a worker already loaded has had its init.
			load := op.initMessage != nil && op.initMessage.Conversation.LoadFromDisk
			w, ok := workers[op.conversationID]
			if ok && load {
				op.seedResult <- seedStarted{worker: w}
				continue
			}
			if !ok {
				w = createWorker(op.conversationID, op.authorID, load)
			}
			// The init is queued here, so it is ahead of anything routed to the
			// worker afterwards; the caller waits for it, off this goroutine.
			seed := seedStarted{worker: w}
			if w != nil && op.initMessage != nil {
				if payload, err := json.Marshal(op.initMessage); err != nil {
					seed.err = err
				} else {
					seed.initDone = w.sendWithAck(msgInit, payload)
				}
			}
			op.seedResult <- seed

		case mgrGet:
			op.workerResult <- workers[op.conversationID]

		case mgrRemove:
			// Recorded before the caller is acknowledged: the folder move
			// happens after Remove returns, so the id must already be refused
			// by createWorker when that call unblocks.
			removedConvs[op.conversationID] = true
			m.held.drop(op.conversationID)
			m.attention.drop(op.conversationID)
			m.activity.forget(op.conversationID)
			w, ok := workers[op.conversationID]
			if ok {
				// Mark deleting before acknowledging the caller. The HTTP handler
				// deletes/moves the folder immediately after Remove returns; any
				// already-queued save/flush must observe deleting=true and skip.
				w.MarkDeleting()
				delete(workers, op.conversationID)
			}
			if op.done != nil {
				op.done <- struct{}{}
			}
			if ok {
				inflight := w.hasLLMInFlight()
				jlog.Info("[worker.Remove] stopping worker conv=%s llmInFlight=%v", op.conversationID, inflight)
				finished := make(chan struct{})
				removing = append(removing, finished)
				removals.Go(func() {
					defer close(finished)
					w.StopForRemoval()
				})
			} else {
				jlog.Info("[worker.Remove] no worker for conv=%s (already gone)", op.conversationID)
			}

		case mgrConversationRestored:
			delete(removedConvs, op.conversationID)
			m.held.restore(op.conversationID)
			m.attention.restore(op.conversationID)
			if op.done != nil {
				op.done <- struct{}{}
			}

		case mgrRecordBackgroundTaskSnapshot:
			w := workers[op.conversationID]
			if w == nil || op.backgroundTask == nil {
				continue
			}
			payload, err := json.Marshal(op.backgroundTask)
			if err == nil {
				w.Send(msgBackgroundTaskSnapshot, payload)
			}

		case mgrHandleMessage:
			w, exists := workers[op.conversationID]
			if !exists {
				w = createWorker(op.conversationID, "user:main", true)
				if w == nil {
					op.boolResult <- false
					continue
				}
			}

			// Register callback — always set when provided (idempotent, avoids blocking GetCallback)
			if op.sendCallback != nil {
				w.SetCallback(op.clientID, op.sendCallback)
				if clientConversations[op.clientID] == nil {
					clientConversations[op.clientID] = make(map[string]bool)
				}
				clientConversations[op.clientID][op.conversationID] = true
			}

			w.SendFromClient(op.clientID, wireMsgType(op.msgType), op.payload)
			op.boolResult <- true

		case mgrClientDisconnected:
			convIDs, exists := clientConversations[op.clientID]
			if !exists {
				continue
			}
			for convID := range convIDs {
				if w, ok := workers[convID]; ok {
					w.RemoveCallback(op.clientID)
				}
			}
			delete(clientConversations, op.clientID)

		case mgrShutdown:
			if n := len(workers); n > 0 {
				jlog.Info("⏳ Shutting down %d conversation worker(s)...", n)
			}
			// Cancel the manager-level context first so any in-flight LLM
			// call observing the worker's ctx unblocks before w.Stop closes
			// its inbound channel.
			m.cancel()
			// Concurrently, because Stop blocks until that worker has unwound
			// its turn and written its document, and every worker shares one
			// bounded teardown window. In sequence, the last worker's LLM call
			// is not even cancelled until all the others have finished saving —
			// so a busy session runs the window out and the conversations at
			// the back of the queue never get written at all. Each Stop touches
			// only its own worker; the writes serialize behind the session
			// manager's actor either way.
			var wg sync.WaitGroup
			for _, w := range workers {
				wg.Go(w.Stop)
			}
			wg.Wait()
			removals.Wait()
			workers = make(map[string]*ConversationWorker)
			if op.done != nil {
				op.done <- struct{}{}
			}

		case mgrSystemWake:
			// The OS reported the system resumed from sleep. Any LLM request
			// that was streaming across the sleep almost certainly lost its
			// connection; cancel it now so the turn fails fast instead of
			// riding the LLMTimeout backstop. Runs in this goroutine, so the
			// per-worker reads are race-free.
			for _, w := range workers {
				w.interruptInFlightLLMForWake()
			}

		case mgrCount:
			op.intResult <- len(workers)

		case mgrWorkers:
			// Only the map is read here. What each worker is doing is asked by
			// the caller, because it takes that worker's document lock, and a
			// long hold on one document must not stop this goroutine serving
			// every other conversation.
			snapshot := make(map[string]*ConversationWorker, len(workers))
			maps.Copy(snapshot, workers)
			op.workersResult <- snapshot

		case mgrTryRetire:
			// A removal still stopping its worker holds the session.
			removing = slices.DeleteFunc(removing, func(done <-chan struct{}) bool {
				select {
				case <-done:
					return true
				default:
					return false
				}
			})
			held := len(removing) > 0
			var err error
			if !held {
				held, err = m.probeWorkers(workers, op.retireProgress)
			}
			// Committed and closed in the same actor step: no op runs between.
			retired = !held && err == nil
			op.retireResult <- retirementResult{accepted: retired, err: err}
		}
	}
}

// updateDeps applies change to what every existing worker and any worker
// created later is handed.
func (m *Manager) updateDeps(change func(*workerDeps)) {
	m.ops <- managerOp{kind: mgrUpdateDeps, depsChange: change}
}

// SetLLMCaller sets the function used to call the LLM provider directly by
// every existing worker and any worker created later.
func (m *Manager) SetLLMCaller(fn LLMCallFunc) {
	m.updateDeps(func(d *workerDeps) { d.llmCallFunc = fn })
}

// SetWindowResolver sets the context-window resolver applied to every existing
// worker and any worker created later. See WindowResolverFunc.
func (m *Manager) SetWindowResolver(fn WindowResolverFunc) {
	m.updateDeps(func(d *workerDeps) { d.windowResolver = fn })
}

// SetAgentModelResolver sets the resolver for the model a create_thread call
// asks for, applied to every existing worker and any worker created later. See
// AgentModelResolverFunc.
func (m *Manager) SetAgentModelResolver(fn AgentModelResolverFunc) {
	m.updateDeps(func(d *workerDeps) { d.agentModelResolver = fn })
}

// SetAutoCompactGate sets the automatic-compaction gate applied to every
// existing worker and any worker created later. See AutoCompactGateFunc.
func (m *Manager) SetAutoCompactGate(fn AutoCompactGateFunc) {
	m.updateDeps(func(d *workerDeps) { d.autoCompactGate = fn })
}

// SetSpendLimit sets the conversation spend-ceiling resolver applied to every
// existing worker and any worker created later. See SpendLimitFunc.
func (m *Manager) SetSpendLimit(fn SpendLimitFunc) {
	m.updateDeps(func(d *workerDeps) { d.spendLimit = fn })
}

// SetRunBudget sets the per-run budget resolver for delegated children, applied
// to every existing worker and any worker created later. See RunBudgetFunc.
func (m *Manager) SetRunBudget(fn RunBudgetFunc) {
	m.updateDeps(func(d *workerDeps) { d.runBudgetFn = fn })
}

// SetKeepRecent sets the keep-recent resolver applied to every existing worker
// and any worker created later. See KeepRecentFunc.
func (m *Manager) SetKeepRecent(fn KeepRecentFunc) {
	m.updateDeps(func(d *workerDeps) { d.keepRecent = fn })
}

// SetTxnMaxAge sets the transaction record age resolver applied to every
// existing worker and any worker created later. See TxnMaxAgeFunc.
func (m *Manager) SetTxnMaxAge(fn TxnMaxAgeFunc) {
	m.updateDeps(func(d *workerDeps) { d.txnMaxAge = fn })
}

// SetAutoNamer sets the out-of-band tab auto-naming callback applied to every
// existing worker and any worker created later. See AutoNameFunc.
func (m *Manager) SetAutoNamer(fn AutoNameFunc) {
	m.updateDeps(func(d *workerDeps) { d.autoNameFunc = fn })
}

// SetTurnSnapshot sets the turn-start snapshot callback applied to every
// existing worker and any worker created later. See TurnSnapshotFunc.
func (m *Manager) SetTurnSnapshot(fn TurnSnapshotFunc) {
	m.updateDeps(func(d *workerDeps) { d.turnSnapshot = fn })
}

// SetEngineReadyFunc sets the engine-readiness gate used by all workers before
// dispatching a strategy hook to the engine at turn-start. See
// workerDeps.engineReadyFunc.
func (m *Manager) SetEngineReadyFunc(fn func(ctx context.Context) bool) {
	m.updateDeps(func(d *workerDeps) { d.engineReadyFunc = fn })
}

// SetEngineTierClock sets the clock of the engine's scheduling tier read by
// every worker. See workerDeps.engineTierClock.
func (m *Manager) SetEngineTierClock(fn func() time.Duration) {
	m.updateDeps(func(d *workerDeps) { d.engineTierClock = fn })
}

// SetSyncThrottle sets the outbound-sync coalescing window applied to workers
// created after this call. Zero leaves the default (SyncThrottleMs). The server
// wires this from the JUGGLER_TEST_SYNC_THROTTLE_MS knob at startup.
func (m *Manager) SetSyncThrottle(d time.Duration) {
	m.ops <- managerOp{kind: mgrSetSyncThrottle, syncThrottle: d}
}

// SetCancelLLMSession registers a callback workers can invoke to abort any
// provider-side LLM session for a conversation. Used by the claudecode
// provider to release MCP tools/call handlers parked on a CLI subprocess
// after a user-initiated cancel.
func (m *Manager) SetCancelLLMSession(fn CancelLLMSessionFunc) {
	m.updateDeps(func(d *workerDeps) { d.cancelLLMSession = fn })
}

// SetStopToolCommand registers the callback every worker uses to end a
// cancelled tool call's command itself. See StopToolCommandFunc.
func (m *Manager) SetStopToolCommand(fn StopToolCommandFunc) {
	m.updateDeps(func(d *workerDeps) { d.stopToolCommand = fn })
}

// SetPathProvider sets the per-conversation path resolver applied to every
// existing worker and any worker created later. Called once at server
// startup.
func (m *Manager) SetPathProvider(fn PathProviderFunc) {
	m.updateDeps(func(d *workerDeps) { d.pathProvider = fn })
}

// SetNameProvider sets the per-conversation name resolver applied to every
// existing worker and any worker created later. Called alongside
// SetPathProvider at server startup.
func (m *Manager) SetNameProvider(fn NameProviderFunc) {
	m.updateDeps(func(d *workerDeps) { d.nameProvider = fn })
}

// SetSaveBinary registers the persistence callback used by every worker
// to save its Yjs doc. The callback is expected to handle folder
// creation and atomic writes.
func (m *Manager) SetSaveBinary(fn SaveBinaryFunc) {
	m.updateDeps(func(d *workerDeps) { d.saveBinary = fn })
}

// SetEngineClient registers the engine client callback.
func (m *Manager) SetEngineClient(clientID string, callback func(convID string, msg []byte)) {
	m.ops <- managerOp{kind: mgrSetEngineClient, clientID: clientID, engineCallback: callback}
}

// ClearEngineClient removes the engine client callback from all workers.
func (m *Manager) ClearEngineClient(clientID string) {
	m.ops <- managerOp{kind: mgrClearEngineClient, clientID: clientID}
}

// GetOrCreate returns an existing worker or creates a new one.
func (m *Manager) GetOrCreate(conversationID, authorID string) *ConversationWorker {
	result := make(chan *ConversationWorker, 1)
	m.ops <- managerOp{kind: mgrGetOrCreate, conversationID: conversationID, authorID: authorID, workerResult: result}
	return <-result
}

// SeedNewConversation initializes a newly-created conversation's doc and saves it
// before the server announces the conversation to viewers. The worker remains
// loaded afterwards, so the creating viewer attaches through the normal init
// reconnect path.
func (m *Manager) SeedNewConversation(conversationID, name, projectPath, created string, model *core.ModelRef) error {
	// Copied rather than aliased: the seed must not change under the worker if
	// the caller reuses its ModelRef.
	var modelConfig *ModelConfig
	if model != nil && model.Provider != "" && model.Model != "" {
		seed := *model
		modelConfig = &seed
	}
	init := &InitMessage{
		Type: msgInit,
		Conversation: SerializedConversation{
			ID:          conversationID,
			Name:        name,
			Created:     created,
			ModelConfig: modelConfig,
		},
		Config: WorkerConfig{ProjectPath: projectPath},
	}
	w, err := m.initHeadless(conversationID, "server:seed", init)
	if err != nil || w == nil {
		return err
	}
	// Taken here rather than on the Manager's goroutine, which every other
	// conversation's traffic passes through.
	return w.FlushPersistence(m.ctx)
}

// initHeadless loads a worker for the conversation and initializes it with
// init, a server's init rather than a client's: its reply goes to this call
// alone, never onto the wire, and a client's later init takes the reattach
// path. A load (init.Conversation.LoadFromDisk) is refused — nil, no error —
// for a conversation that has been removed or that the path provider does not
// know, and does nothing to a worker already loaded.
func (m *Manager) initHeadless(conversationID, authorID string, init *InitMessage) (*ConversationWorker, error) {
	result := make(chan seedStarted, 1)
	m.ops <- managerOp{kind: mgrInitHeadless, conversationID: conversationID, authorID: authorID, initMessage: init, seedResult: result}
	seed := <-result
	if seed.err != nil || seed.initDone == nil {
		return seed.worker, seed.err
	}
	// Waited for here rather than on the Manager's goroutine, for the same
	// reason as SeedNewConversation's save.
	return seed.worker, seed.worker.awaitAck(m.ctx, seed.initDone)
}

// LoadHeldConversations loads every conversation the project's held-send index
// lists (held_send_index.go), so that what waits in their queues is fired at
// its time with no viewer opening them: the load's reconcile arms the
// held-send timer, or fires at once what is already due — a send whose time
// passed while the server was down, or a message queued untimed that a
// restart stranded. An entry whose conversation is gone is discarded.
//
// Call it once the engine is attached: a send fired before then asks the
// engine for its context, the request is dropped, and the turn fails. Blocks
// until every listed conversation has loaded.
func (m *Manager) LoadHeldConversations(projectPath string) {
	loaded := 0
	for _, id := range slices.Sorted(maps.Keys(m.held.entries(projectPath))) {
		init := &InitMessage{
			Type:         msgInit,
			Conversation: SerializedConversation{ID: id, LoadFromDisk: true},
			Config:       WorkerConfig{ProjectPath: projectPath},
		}
		w, err := m.initHeadless(id, "server:held-send", init)
		switch {
		case err != nil:
			jlog.Error("[worker.Manager] loading conv=%s for its held sends: %v", id, err)
		case w == nil:
			jlog.Info("[worker.Manager] held-send index lists conv=%s, which no longer exists; dropping it", id)
			m.held.discard(projectPath, id)
		default:
			loaded++
		}
	}
	if loaded > 0 {
		jlog.Info("[worker.Manager] loaded %d conversation(s) holding queued sends", loaded)
	}
}

// seedStarted is what the Manager's goroutine hands back to a seed: the worker,
// and the acknowledgement of the init it queued there.
type seedStarted struct {
	worker   *ConversationWorker
	initDone <-chan error
	err      error
}

// Get returns a worker if it exists.
func (m *Manager) Get(conversationID string) *ConversationWorker {
	result := make(chan *ConversationWorker, 1)
	m.ops <- managerOp{kind: mgrGet, conversationID: conversationID, workerResult: result}
	return <-result
}

// RecordBackgroundTaskSnapshot persists task history only when its owning
// conversation is already loaded. An asynchronous task must never resurrect a
// removed conversation merely to write a late snapshot.
func (m *Manager) RecordBackgroundTaskSnapshot(conversationID string, snapshot BackgroundTaskSnapshot) {
	m.ops <- managerOp{kind: mgrRecordBackgroundTaskSnapshot, conversationID: conversationID, backgroundTask: &snapshot}
}

// FlushConversation forces the worker for conversationID (if one is loaded) to
// persist its in-memory doc to disk synchronously, then returns. It is the
// pre-step for any out-of-band read of a conversation's on-disk files (e.g. the
// server-side duplicate, which copies doc.yjs + txns directly): without it a
// freshly-edited open conversation could be copied from a stale file. No-op
// when no worker is loaded — the on-disk doc is then already authoritative.
func (m *Manager) FlushConversation(conversationID string) error {
	w := m.Get(conversationID)
	if w == nil {
		return nil
	}
	return w.FlushPersistence(m.ctx)
}

// RemoveAndPurgeLogs removes the worker for conversationID like Remove, and
// additionally — when a worker is loaded — flags it to delete its
// per-conversation log file(s) once its sink is closed (race-free on the
// worker's own goroutine, so it works on Windows too). Use this only for a
// PERMANENT delete, never a reversible bin or a plain eviction. When no worker
// is loaded the logs are left for the retention sweep (the manager has no
// project path to resolve them here).
func (m *Manager) RemoveAndPurgeLogs(conversationID string) {
	if w := m.Get(conversationID); w != nil {
		w.purgeLogs.Store(true)
	}
	m.Remove(conversationID)
}

// NameIsProvisional reports whether a conversation's name may still be replaced
// by the auto-namer. known=false when no worker is loaded: the marker lives in
// the conversation's doc, which only a loaded worker holds, and the auto-namer
// treats "can't tell" as "don't rename". Every auto-naming path starts from a
// loaded worker, so an unknown answer means the conversation was evicted
// mid-derivation. See metaProvisionalName.
func (m *Manager) NameIsProvisional(conversationID string) (provisional bool, known bool) {
	w := m.Get(conversationID)
	if w == nil {
		return false, false
	}
	return w.NameIsProvisional(), true
}

// RenameLog tells the loaded worker for conversationID (if any) to move its
// per-conversation log file to match the conversation's new name. Called by the
// rename API after the on-disk folder has been renamed; the worker re-derives
// the name from that folder, so no name needs to be passed. No-op when no worker
// is loaded — the file (if any) picks up the new name when the worker next inits.
func (m *Manager) RenameLog(conversationID string) {
	if w := m.Get(conversationID); w != nil {
		w.Send(msgRenameLog, nil)
	}
}

// DumpTape returns the per-worker event tape for the given conversation,
// JSON-encoded. Returns nil if the worker does not exist or tracing is off.
// Used by `/api/test/dump-tape` to splice worker-side events into the
// JS-side failure block at test-failure time. Returns []byte rather than the
// concrete EventTapeEntry slice so callers (test handlers package) don't
// take a worker-package dep.
func (m *Manager) DumpTape(conversationID string) any {
	w := m.Get(conversationID)
	if w == nil {
		return nil
	}
	return w.tape.DumpAll()
}

// TapeHead returns when the conversation's worker last recorded a tape entry
// (Unix milliseconds), or 0 when it has no worker or no tape. The id "*" asks
// about every worker at once (LastTapeRecordAt).
func (m *Manager) TapeHead(conversationID string) int64 {
	if conversationID == "*" {
		return LastTapeRecordAt()
	}
	w := m.Get(conversationID)
	if w == nil {
		return 0
	}
	return w.tape.Head()
}

// Remove stops and removes a worker, and refuses to recreate one for that
// conversation from a later client message. Blocks until the worker is stopped.
// Reserved for binning and permanent deletion — a conversation removed here
// only becomes workable again through ConversationRestored.
func (m *Manager) Remove(conversationID string) {
	done := make(chan struct{}, 1)
	m.ops <- managerOp{kind: mgrRemove, conversationID: conversationID, done: done}
	<-done
}

// ConversationRestored lifts the block Remove placed on a conversation id, so a
// conversation brought back out of the bin, or one whose bin or delete failed,
// can load a worker again. Blocks until
// the manager has recorded it, so the restore endpoint cannot answer the client
// before a reopened tab would be served.
func (m *Manager) ConversationRestored(conversationID string) {
	done := make(chan struct{}, 1)
	m.ops <- managerOp{kind: mgrConversationRestored, conversationID: conversationID, done: done}
	<-done
}

// HandleMessageWithClient routes a message to the appropriate worker.
func (m *Manager) HandleMessageWithClient(conversationID, clientID, msgType string, payload json.RawMessage, sendCallback func(msg []byte)) bool {
	result := make(chan bool, 1)
	m.ops <- managerOp{
		kind:           mgrHandleMessage,
		conversationID: conversationID,
		clientID:       clientID,
		msgType:        msgType,
		payload:        payload,
		sendCallback:   sendCallback,
		boolResult:     result,
	}
	return <-result
}

// ClientDisconnected removes all callbacks for a client across all conversations.
func (m *Manager) ClientDisconnected(clientID string) {
	m.ops <- managerOp{kind: mgrClientDisconnected, clientID: clientID}
}

// HandleMessage routes a message to the appropriate worker (legacy API).
// Deprecated: Use HandleMessageWithClient for proper multi-client support.
func (m *Manager) HandleMessage(conversationID string, msgType string, payload json.RawMessage, sendCallback func(msg []byte)) bool {
	return m.HandleMessageWithClient(conversationID, "legacy-client", msgType, payload, sendCallback)
}

// Shutdown stops all workers. Blocks until all workers are stopped.
func (m *Manager) Shutdown() {
	// Cancellation ends a retirement decision waiting on a worker before this
	// op reaches the actor.
	m.cancel()
	done := make(chan struct{}, 1)
	m.ops <- managerOp{kind: mgrShutdown, done: done}
	<-done
}

// SystemDidWake notifies the manager that the OS resumed from sleep so every
// worker can cancel any in-flight LLM request whose connection the sleep is
// likely to have dropped. Wired from the platform sleep/wake observer via
// the syswake package. Fire-and-forget: the op is queued on the manager
// goroutine and never blocks the (possibly main-thread) wake callback.
func (m *Manager) SystemDidWake() {
	m.ops <- managerOp{kind: mgrSystemWake}
}

// Count returns the number of active workers.
func (m *Manager) Count() int {
	result := make(chan int, 1)
	m.ops <- managerOp{kind: mgrCount, intResult: result}
	return <-result
}

// AnyActive reports whether any conversation worker is actively running a turn:
// doc-native activity != none AND not merely parked on a pending tool approval
// (see isActivelyRunning). An approval-parked turn is interrupting nothing, so
// it is excluded.
func (m *Manager) AnyActive() bool {
	for _, w := range m.workers() {
		if w.isActivelyRunning() {
			return true
		}
	}
	return false
}

// ActiveConversationIDs returns conversation IDs that are actively running a
// turn — activity != none and not merely parked on a pending tool approval
// (see isActivelyRunning). Approval-parked conversations are excluded.
func (m *Manager) ActiveConversationIDs() []string {
	ids := make([]string, 0)
	for convID, w := range m.workers() {
		if w.isActivelyRunning() {
			ids = append(ids, convID)
		}
	}
	sort.Strings(ids)
	return ids
}

// workers returns the live workers by conversation id, as of the moment the
// manager answered. Each answers for itself (isActivelyRunning takes its own
// document lock), so callers ask them here, off the manager's goroutine.
func (m *Manager) workers() map[string]*ConversationWorker {
	result := make(chan map[string]*ConversationWorker, 1)
	m.ops <- managerOp{kind: mgrWorkers, workersResult: result}
	return <-result
}
