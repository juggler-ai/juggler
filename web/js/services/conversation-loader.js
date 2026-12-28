//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Conversation loader: makes the Conversation objects a WorkerManager's workers
 * serve, and tears them down again.
 *
 * The WorkerManager is the transport. It spawns workers, waits for them to
 * report ready and carries their messages. The loader sits one level above it
 * and uses only its public surface (`spawnWorker`, `waitForWorkerReady`,
 * `reattach`, `terminate`, `session`). It builds the Conversation, puts it in
 * the session before its worker can speak, and finishes the creation or load
 * contract once the worker is up. There are four ways in:
 *
 * - {@link ConversationLoader#createNew}: a conversation the server has just
 *   allocated, with no state on disk.
 * - {@link ConversationLoader#loadExisting}: one the server holds on disk.
 * - {@link ConversationLoader#autoLoad}: the engine loading a conversation it
 *   heard about from a yjs-sync or resync-offer, backing off on failure.
 * - {@link ConversationLoader#destroy}: the reverse. The conversation is torn
 *   down, then its worker entry dropped.
 *
 * `createNew` and `loadExisting` share one in-flight map keyed by id, so a
 * create that lands on a load already running for the same id joins it
 * instead of racing it. In the engine that is the ordinary case; see
 * `createNew`.
 *
 * Each WorkerManager owns one loader (`workerManager.loader`), because the
 * manager's inbound router starts auto-loads and must start them on its own
 * loader.
 * @module services/conversation-loader
 */

import { extractErrorMessage } from '../../sdk/lib/error-utils.js';
import { fetchJson, withApiToken } from './http.js';
import { apiUrl } from '../utils/api-url.js';
import { fetchSavedState } from './state-fetch.js';
import { isEngine } from '../../sdk/lib/client-role.js';

/**
 * How long to wait after a failed auto-load before trying that conversation
 * again, and the ceiling that wait grows to.
 *
 * An auto-load is triggered by a yjs-sync for a conversation this realm does
 * not know, and the worker pushes state ahead of every tool dispatch and every
 * redrive — so while anything is happening the trigger arrives continuously. A
 * conversation that keeps failing to load therefore retries at round-trip
 * cadence indefinitely, working hardest exactly when whatever is stopping it
 * loading is at its worst.
 *
 * Backing off rather than capping is deliberate: a conversation that never
 * loads is one whose tools can never run, so there is no attempt count at which
 * giving up is the right answer. The delay doubles to the ceiling and stays
 * there, which costs two attempts a minute for a conversation that is never
 * coming back and nothing at all for the common case, where the first retry
 * succeeds.
 */
const AUTO_LOAD_RETRY_BASE_MS = 500;
const AUTO_LOAD_RETRY_MAX_MS = 30000;

/**
 * How long a new conversation's worker may say nothing before the wait for its
 * items array gives up — the engine's liveness window, a worker busy with one
 * heavy message on a slow core saying nothing for a while. The array normally
 * ends the wait as it lands, so the figure is paid only by a worker that has
 * stopped.
 */
const ITEMS_ARRAY_SILENCE_MS = 30000;

/**
 * Builds, loads and destroys conversations on behalf of one WorkerManager.
 */
export class ConversationLoader {
  /**
   * @param {import('./worker-manager.js').WorkerManager} workerManager - The
   *   transport this loader spawns workers through.
   */
  constructor(workerManager) {
    /**
     * @type {import('./worker-manager.js').WorkerManager}
     * @private
     */
    this._wm = workerManager;

    /**
     * In-flight creates and loads, by conversation id. One map for both, so a
     * create and a load of the same id resolve to the same conversation.
     * @type {Map<string, Promise<import('../model/conversation.js').default>>}
     * @private
     */
    this._inFlight = new Map();

    /**
     * In-flight auto-loads, by conversation id, with the yjs-sync bytes that
     * arrived while each was running. Applied once the load completes.
     * @type {Map<string, {promise: Promise<void>, queuedBytes: Uint8Array[]}>}
     * @private
     */
    this._pendingAutoLoads = new Map();

    /**
     * Auto-load failures per conversation, so a repeated one backs off instead
     * of retrying on every sync. Cleared for a conversation the moment one of
     * its loads succeeds.
     * @type {Map<string, {failures: number, lastAttemptAt: number}>}
     * @private
     */
    this._autoLoadFailures = new Map();
  }

  /**
   * Forget every in-flight create, load and auto-load, and every recorded
   * failure. Called by `WorkerManager#terminateAll` in test teardown: a promise
   * left in the in-flight map would make the next test's create of a reused id
   * join a conversation that no longer exists.
   * @returns {void}
   */
  reset() {
    this._inFlight.clear();
    this._pendingAutoLoads.clear();
    this._autoLoadFailures.clear();
  }

  /**
   * The auto-load running for a conversation, if any.
   * @param {string} conversationId - Conversation ID
   * @returns {Promise<void>|null} Settles when that load has finished, whichever
   *   way it went; null when none is running.
   */
  pendingAutoLoad(conversationId) {
    return this._pendingAutoLoads.get(conversationId)?.promise ?? null;
  }

  // ==========================================================================
  // Create
  // ==========================================================================

  /**
   * Create a brand new conversation with no prior state on disk.
   * Caller must already have allocated the id and final name via
   * `POST /api/conversations` (the server creates the on-disk folder
   * with the canonical name before this is called). Returns a fully
   * initialized conversation with worker ready.
   * @param {string} id - Server-allocated conversation id
   * @param {string} name - Server-canonical conversation name (folder name on disk)
   * @param {import('../model/session.js').default} session - Parent session
   * @param {{workspaceId?: string, unplaced?: boolean}} [options] - `workspaceId`:
   *   the tree it will work in, which is where in the tab bar it belongs — see
   *   `Session#_placeNewConversation`. `unplaced`: the conversation has no place
   *   in the tab bar at all (an agent run's), so it is only registered — the
   *   same registration an auto-load gives it, so either may come first.
   * @returns {Promise<import('../model/conversation.js').default>} Fully initialized conversation
   */
  async createNew(id, name, session, { workspaceId = '', unplaced = false } = {}) {
    // Check if already creating (lock via in-flight promise). In the ENGINE this
    // is the normal path, not a rarity: the worker the server spawns for the new
    // conversation flushes its first yjs-sync before the create's HTTP response
    // gets back here, and a sync for an unknown conversation makes the engine
    // auto-load it (autoLoad → loadExisting, which registers here). So the
    // create joins a LOAD, which — reading a conversation that already exists —
    // seeds no built-in items. Finish the creation contract explicitly, or the
    // conversation is born without its system prompt: no editable prompt in the
    // panel, and every sub-thread clones a starting context that has none.
    const existingPromise = this._inFlight.get(id);
    if (existingPromise) {
      const conversation = await existingPromise;
      await this._ensureNewConversationSystemPrompt(conversation);
      return conversation;
    }

    // The same race with the load already over — nothing brackets an agent
    // run's create, so its auto-load is not held back and can finish before the
    // HTTP response does. The loaded conversation is the one its worker syncs
    // to. A fresh one built in its place would find the worker entry already
    // there, so its spawn sends no init, and its document is never sent anything.
    const loaded = session.getConversation(id);
    if (loaded && this._wm.workerState(id) === 'ready') {
      await this._ensureNewConversationSystemPrompt(loaded);
      return loaded;
    }

    // Start creation (atomic)
    const promise = this._doCreateNew(name, session, id, workspaceId, unplaced);
    this._inFlight.set(id, promise);

    try {
      const conversation = await promise;
      return conversation;
    } finally {
      this._inFlight.delete(id);
    }
  }

  /**
   * Give a brand-new conversation the root system-prompt placeholder, once its
   * worker's items array is in the browser doc. Seeding before the array lands
   * builds a rival root["items"] that Yjs conflict resolution then discards,
   * taking SYSTEM_1 with it — see {@link _waitForItemsArray}. Idempotent, so it
   * is safe on a conversation that already has one.
   * @param {import('../model/conversation.js').default} conversation - The new conversation
   * @returns {Promise<void>}
   * @private
   */
  async _ensureNewConversationSystemPrompt(conversation) {
    await this._waitForItemsArray(conversation);
    conversation.rootMessageThread.ensureSystemPromptPlaceholder();
  }

  /**
   * Internal implementation of new conversation creation
   * @param {string} name - Conversation name
   * @param {import('../model/session.js').default} session - Parent session
   * @param {string} id - Generated conversation ID
   * @param {string} [workspaceId] - The tree it will work in, if it is one
   * @param {boolean} [unplaced] - Register it without giving it a place in the tab bar
   * @returns {Promise<import('../model/conversation.js').default>} Fully initialized conversation
   * @private
   */
  async _doCreateNew(name, session, id, workspaceId = '', unplaced = false) {
    try {
      // 1. Create conversation instance
      const services = session.getServices();
      if (!services) {
        throw new Error('Cannot create conversation: services not set');
      }

      // The browser DOES NOT initialize the system-prompt placeholder yet —
      // doing it here would create root["items"] in the browser doc, racing
      // the worker's own ensureItems() and dropping SYSTEM_1 ~half the time.
      // The worker creates the items Y.Array in handleInit and ships it via
      // yjs-sync; the browser's ensureSystemPromptPlaceholder() below adds
      // SYSTEM_1 to that *existing* array.
      // Built carrying the workspace it is for, so it reports that binding from
      // the moment it exists. The durable write happens in initialiseConversation
      // once the worker is up, which is several renders of the tab bar away —
      // and the bar groups the strip by this answer.
      const conversation = session.buildConversation(id, name, /** @type {import('../model/session.js').ConversationServices} */ (services), { skipBuiltInContextItems: true, workspaceId });

      // CRITICAL: Add to session BEFORE spawning worker. Worker sends yjs-sync
      // messages immediately and the message handler needs to find the
      // conversation. It goes in at the TOP — of the bar, or of its workspace's
      // box — so any render that fires while the worker is still spawning
      // (broadcast echo, etc.) sees the new tab in its final position rather
      // than briefly painting it at the end of the bar, or briefly dragging a
      // workspace's whole box up there with it.
      session.adoptConversation(id, conversation, { atHead: !unplaced, workspaceId, from: 'loader.createNew' });

      // 2. Spawn worker with full metadata (LoadFromDisk: false)
      const workerInit = conversation.getWorkerInitData();
      const initData = {
        id: conversation.id,
        name: conversation.name,
        created: conversation.created,
        modelConfig: workerInit.modelConfig,
        loadFromDisk: false  // New conversation - don't load from disk
      };
      await this._wm.spawnWorker(conversation.id, initData);

      // 3. Wait for ready (no metadata expected). The worker has now flushed
      // its initial yjs-sync (with the items Y.Array creation), so the
      // browser doc's items reference is the worker's array.
      await this._wm.waitForWorkerReady(conversation.id);

      // Browser-side sync application is batched on a timer, and under load
      // the worker's initial yjs-sync (which CREATES root["items"]) can still
      // be in flight when waitForWorkerReady resolves — 'ready' is sent after
      // that sync, but the two are applied through independent batched paths.
      // A one-shot flush only applies syncs that have already arrived; if the
      // array-bearing sync hasn't, doc.root["items"] is still absent and
      // ensureSystemPromptPlaceholder() below creates a SECOND, competing
      // root["items"] in the browser doc. Yjs Map-conflict resolution then
      // keeps the worker's array and discards the browser's, dropping SYSTEM_1
      // with it — the "system-prompt missing at [0]" flake seen under multi-
      // conversation load. Positively WAIT for the worker's array so SYSTEM_1
      // is always inserted into THAT array, never a rival one.
      await this._waitForItemsArray(conversation);

      // 4. Activate Yjs sync (registers update handler, sends current state).
      conversation.activateYjsSync();

      // 5. Insert the system-prompt placeholder into the (now-present) items
      // array. ensureSystemPromptPlaceholder() is a no-op if SYSTEM_1 already
      // exists — safe to call regardless of whether worker pre-loaded items.
      await this._ensureNewConversationSystemPrompt(conversation);

      return conversation;
    } catch (error) {
      console.error(`[ConversationLoader] Failed to create conversation ${id}:`, error);
      this._wm.terminate(id);
      throw error;
    }
  }

  /**
   * Wait until the worker's root["items"] Y.Array has arrived and been applied
   * to the browser doc. This is the precondition for seeding SYSTEM_1: inserting
   * the system-prompt placeholder while the array is still absent creates a
   * competing browser-side root["items"], which Yjs Map-conflict resolution
   * later discards in favour of the worker's — dropping SYSTEM_1. Answered by
   * the document as the array lands, in the task it lands in.
   *
   * Only the worker can bring the array, so the wait is bounded by the worker
   * ({@link WorkerManager#watchSilence}), not by a span of time: on a slow core
   * the array-bearing sync can still be in flight long after any fixed figure,
   * and while the worker is still sending this conversation anything it is
   * still working through what precedes it. Expiry is the worker saying
   * nothing for {@link ITEMS_ARRAY_SILENCE_MS} — the engine's liveness window —
   * or the watch's ceiling however chatty it is. Expiry rejects: seeding into a
   * local array then would build the rival array above and lose SYSTEM_1
   * silently, so the creation fails instead (its caller terminates the worker).
   * @param {import('../model/conversation.js').default} conversation
   * @returns {Promise<true>} Resolves once the items array is present.
   * @throws {Error} When the worker falls silent, or the ceiling passes, with no array.
   * @private
   */
  async _waitForItemsArray(conversation) {
    conversation.flushPendingSyncs();
    if (conversation.hasRootItemsArray) return true;
    return new Promise((resolve, reject) => {
      let finished = false;
      /** @param {Error} [err] - Why the wait failed; absent when the array arrived */
      const done = (err) => {
        if (finished) return;
        finished = true;
        stopWatching();
        off();
        if (err) reject(err);
        else resolve(true);
      };
      const off = conversation.onDocumentChange(() => {
        if (conversation.hasRootItemsArray) done();
      });
      const stopWatching = this._wm.watchSilence(conversation.id, ITEMS_ARRAY_SILENCE_MS, (expiry) => {
        conversation.flushPendingSyncs();
        if (conversation.hasRootItemsArray) { done(); return; }
        done(new Error(`[ConversationLoader] items array never synced for ${conversation.id}: ${expiry.describe()}`));
      });
    });
  }

  // ==========================================================================
  // Load
  // ==========================================================================

  /**
   * Load an existing conversation from disk using its ID.
   * Backend extracts metadata from the .yjs file and sends it in the ready message.
   * @param {string} conversationId - Conversation ID
   * @param {import('../model/session.js').default} session - Parent session
   * @returns {Promise<import('../model/conversation.js').default>} Fully initialized conversation
   */
  async loadExisting(conversationId, session) {
    const Conversation = (await import('../model/conversation.js')).default;

    // Check if already loading (lock via in-flight promise)
    const existingPromise = this._inFlight.get(conversationId);
    if (existingPromise) {
      console.warn(`[ConversationLoader] Duplicate load for ${conversationId} - waiting for in-flight`);
      return await existingPromise;
    }

    const promise = this._doLoadExisting(conversationId, session, Conversation);
    this._inFlight.set(conversationId, promise);

    try {
      const conversation = await promise;
      return conversation;
    } finally {
      this._inFlight.delete(conversationId);
    }
  }

  /**
   * Fetch a large conversation's saved document over HTTP, in resumable pieces
   * (services/state-fetch.js), and apply it, so the worker's init carries this
   * document's state vector and is answered with only the difference. A first
   * sync over the WebSocket is all or nothing: a link that drops partway costs
   * the whole document again on reconnect.
   *
   * Viewers only, the local desktop one included: over loopback it is a plain
   * file read and a small delta in place of the whole document framed down the
   * socket. Not the engine, which the worker seeds itself, and not a viewer on
   * the juggler.studio path, whose HTTP rides the same data channel as its
   * socket and is buffered whole, so there is nothing to resume. Any failure
   * leaves the document as it was, and the load proceeds as it would have.
   *
   * While the fetch runs no init is outstanding, so the worker manager leaves
   * the conversation out of its reconnect catch-up (beginStateFetch): an init
   * sent then would carry an empty vector and be answered with everything.
   * Closing the conversation aborts the fetch, and the load with it.
   * @param {string} conversationId - Conversation ID
   * @param {import('../model/conversation.js').default} conversation - Its (empty) conversation
   * @returns {Promise<void>}
   * @private
   */
  async _fetchSavedState(conversationId, conversation) {
    if (isEngine() || /** @type {any} */ (globalThis).window?.__jugglerStudio) return;
    const signal = this._wm.beginStateFetch(conversationId);
    try {
      const state = await fetchSavedState(
        apiUrl(`/session/conversations/${encodeURIComponent(conversationId)}/state`),
        { headers: withApiToken({}), signal }
      );
      if (state) conversation.applySavedState(state);
    } catch (err) {
      // Closed mid-fetch: the load is over, not to be carried on another way.
      if (signal.aborted) throw err;
      console.warn(`[ConversationLoader] Couldn't fetch the saved state of ${conversationId}; loading it over the WebSocket:`, err);
    } finally {
      this._wm.endStateFetch(conversationId);
    }
  }

  /**
   * Internal implementation of existing conversation loading
   * @param {string} conversationId - Conversation ID
   * @param {import('../model/session.js').default} session - Parent session
   * @param {typeof import('../model/conversation.js').default} Conversation - Conversation class
   * @returns {Promise<import('../model/conversation.js').default>} Fully initialized conversation
   * @private
   */
  async _doLoadExisting(conversationId, session, Conversation) {
    try {
      // 1. Get services first
      const services = session.getServices();
      if (!services) {
        throw new Error('Cannot load conversation: services not set');
      }

      // 2. Reuse the stub created by SessionPersistence.load if present — replacing it
      // would break tab-element bindings and tab-bar references. Auto-load
      // and other direct callers fall through to create a fresh one.
      let conversation = session.conversations.get(conversationId);
      if (!conversation) {
        // Its name is the session's to know (the manifest's folder names).
        conversation = new Conversation(
          conversationId,
          session,
          services,
          { skipBuiltInContextItems: true }
        );
        // Must be in the session before spawnWorker — yjs-sync messages from
        // the worker arrive immediately and need to find it.
        session.adoptConversation(conversationId, conversation, { from: 'loader.loadExisting' });
      }

      // 3. A document this viewer holds none of is fetched over HTTP first when
      // it is large, so the init below carries its state vector.
      if (!conversation.hasRootItemsArray) {
        await this._fetchSavedState(conversationId, conversation);
      }

      // 4. Spawn worker with LoadFromDisk flag
      const initData = {
        id: conversationId,
        loadFromDisk: true  // Backend will load from disk and send metadata
      };
      // A worker entry outlives the Conversation object that owns the
      // document. SessionPersistence.load replaces every conversation with a fresh,
      // EMPTY one but leaves the manager's entries alone, so spawnWorker's
      // "already exists" short-circuit would skip the init — and an init is
      // the only thing that asks the worker for state. Re-attach explicitly:
      // the worker answers this document's state vector with the ops it lacks.
      if (!conversation.hasRootItemsArray) {
        this._wm.reattach(conversationId, initData);
      }
      await this._wm.spawnWorker(conversationId, initData);

      // 5. Wait for ready and get metadata from backend
      const metadata = await this._wm.waitForWorkerReady(conversationId);
      if (!metadata) {
        throw new Error(`Worker did not provide metadata for existing conversation ${conversationId}`);
      }

      // 6. Populate stub with metadata (properties are mutable). The name
      // comes from the on-disk folder name, populated when the manifest
      // was loaded — don't overwrite it from worker metadata.
      const metadataObj = /** @type {{ created?: string; defaultModelConfig?: any; currentStrategyId?: string }} */ (metadata);
      const defaultModelConfig = metadataObj.defaultModelConfig ?? null;
      conversation.created = metadataObj.created || new Date().toISOString();
      conversation.restoreWorkerMetadata({
        modelConfig: defaultModelConfig,
        currentStrategyId: metadataObj.currentStrategyId || 'default'
      });

      // Fetch context window if model is set (fire-and-forget)
      if (defaultModelConfig) {
        // Use ensureContextWindow which internally calls _fetchContextWindow
        conversation.ensureContextWindow();
      }

      // Note: Permissions come from worker Yjs sync, no need to set here

      // Browser-side sync application is batched on a 50ms timer; the worker's
      // initial yjs-sync (with the loaded items array and all messages) may
      // have arrived but not yet been applied. Flush so callers that read
      // conv.rootItems immediately after this call see the synced state.
      conversation.flushPendingSyncs();

      // 7. Activate Yjs sync. All yjs-sync was captured from the start, so the
      // doc is already complete here.
      conversation.activateYjsSync();

      // Cover callers that bypass the load queue (clone, refreshFromServer).
      if (conversation.loadState !== 'loaded') {
        conversation.setLoadState('loaded');
      }

      return conversation;
    } catch (error) {
      console.error(`[ConversationLoader] Failed to load conversation ${conversationId}:`, error);
      // Keep the stub in session.conversations with loadState=error so the
      // panel can render a retry affordance and the next reload retries.
      // Dropping it instead would lose the conversation permanently.
      const stub = session.conversations.get(conversationId);
      if (stub && stub.loadState !== 'error') stub.setLoadState('error');
      this._wm.terminate(conversationId);
      throw error;
    }
  }

  // ==========================================================================
  // Destroy
  // ==========================================================================

  /**
   * Destroy conversation and terminate worker (atomic operation)
   * Enforces proper cleanup order: stop operations → destroy resources → terminate worker
   * @param {import('../model/conversation.js').default} conversation - Conversation to destroy
   * @returns {Promise<void>}
   */
  async destroy(conversation) {
    const conversationId = conversation.id;

    try {
      // 1. Destroy conversation resources (this also stops active operations)
      //    Conversation.destroy() calls llmState.stop() and cancelPendingApprovals()
      conversation.destroy();

      // 2. Terminate worker
      this._wm.terminate(conversationId);
    } catch (error) {
      console.error(`[ConversationLoader] Error destroying ${conversationId}:`, error);
      // Still terminate worker even if conversation cleanup failed
      this._wm.terminate(conversationId);
      throw error;
    }
  }

  // ==========================================================================
  // Engine auto-load
  // ==========================================================================

  /**
   * How long a conversation must be left alone after `failures` consecutive
   * failed auto-loads: doubling from the base, up to the ceiling.
   * @param {number} failures - Consecutive failed loads for this conversation.
   * @returns {number} Milliseconds to wait before the next attempt.
   */
  autoLoadRetryDelayMs(failures) {
    // The first failure is the documented race — the worker's first-init
    // 'ready' arriving before it has processed our init — and the next sync is
    // exactly when it will have. Retry that one immediately; only a SECOND
    // failure says something is actually wrong.
    if (failures <= 1) return 0;
    return Math.min(AUTO_LOAD_RETRY_MAX_MS, AUTO_LOAD_RETRY_BASE_MS * 2 ** (failures - 2));
  }

  /**
   * Auto-load a conversation that the engine doesn't know about yet.
   * Queues yjs-sync bytes and applies them after load completes.
   * Deduplicates concurrent loads for the same conversation.
   *
   * The bytes are optional: an incidental yjs-sync arrives with the ops that
   * prompted the load and must not lose them, but a resync-offer is only a
   * pointer to a conversation, and the load itself brings the state.
   * @param {string} conversationId - Conversation to load
   * @param {Uint8Array} [update] - The yjs-sync update to apply once loaded
   * @returns {void}
   */
  autoLoad(conversationId, update) {
    // Skip internal conversations
    if (conversationId.startsWith('_internal:')) return;

    const existing = this._pendingAutoLoads.get(conversationId);
    if (existing) {
      // Load already in flight — just queue the bytes
      if (update !== undefined) existing.queuedBytes.push(update);
      return;
    }

    // A conversation that has just failed to load is left alone until its
    // backoff elapses. The bytes go with it: they are an update to a document
    // this realm does not have, and the load itself is what brings the state.
    const failure = this._autoLoadFailures.get(conversationId);
    if (failure && Date.now() - failure.lastAttemptAt < this.autoLoadRetryDelayMs(failure.failures)) {
      return;
    }

    /** @type {Uint8Array[]} */
    const queuedBytes = update === undefined ? [] : [update];

    const promise = (async () => {
      try {
        const session = this._wm.session;
        if (!session) return;
        // The worker the server made for a conversation this realm is itself
        // creating syncs before the create has adopted it. Loading it here
        // would race the create for the worker: whichever spawns second is
        // told the worker exists, and its conversation is one the worker never
        // syncs to. So the create is let finish, and its conversation takes
        // the bytes; only a create that adopted nothing leaves this to load.
        const creating = session.sync?.whenLocalCreateSettles?.(conversationId);
        if (creating) {
          await creating;
          const adopted = session.getConversation?.(conversationId);
          if (adopted) {
            for (const bytes of queuedBytes) adopted.handleYjsSyncMessage(bytes);
            return;
          }
        }
        console.log(`[ConversationLoader] Auto-loading unknown conversation ${conversationId}`);
        const conversation = await this.loadExisting(conversationId, session);
        // It loaded: whatever was wrong has passed, so the next unrelated blip
        // gets the fast first retry rather than an inherited backoff.
        this._autoLoadFailures.delete(conversationId);

        // Apply all queued yjs-sync updates
        for (const bytes of queuedBytes) {
          conversation.handleYjsSyncMessage(bytes);
        }
      } catch (err) {
        const failures = (this._autoLoadFailures.get(conversationId)?.failures ?? 0) + 1;
        this._autoLoadFailures.set(conversationId, { failures, lastAttemptAt: Date.now() });
        console.error(
          `[ConversationLoader] Failed to auto-load conversation ${conversationId} (attempt ${failures}, next no sooner than ${this.autoLoadRetryDelayMs(failures)}ms):`,
          err
        );
        // The engine's console is invisible in a shipped build and in headless
        // runs alike, and a repeated auto-load failure means no tool execution
        // for the conversation — worth a line in the server's application log
        // (handlers.HandleClientReport). Fire-and-forget.
        void fetchJson(apiUrl('/client/report'), {
          method: 'POST',
          body: {
            source: 'engine-autoload',
            event: 'error',
            // i18n-ignore: an application-log line, never shown in the UI
            message: `conv=${conversationId} attempt=${failures}: ${extractErrorMessage(err)}`,
          },
          fallback: null,
        });
        // The first failure is usually a race: the worker's first-init
        // 'ready' (triggered by whichever client booted the worker) lands in
        // our entry before the worker has processed *our* init, so we get a
        // ready without metadata. Drop the stub so the next yjs-sync
        // re-triggers autoload — by then the worker is initialized and our
        // init takes the "Client attached" path with metadata.
        this._wm.session?.forgetConversation(conversationId, 'engine-auto-load-failed');
      } finally {
        this._pendingAutoLoads.delete(conversationId);
      }
    })();

    this._pendingAutoLoads.set(conversationId, { promise, queuedBytes });
  }
}
