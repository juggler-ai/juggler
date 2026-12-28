//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Worker Manager: the client's transport to the conversation workers running
 * on the backend server, one worker per conversation.
 *
 * It owns the worker entries (spawn, init, ready, terminate), the outbound
 * commands, and the ack and thread-request bookkeeping their replies settle.
 * Two jobs sit beside it in their own modules:
 *
 * - What each inbound message means is `worker-manager-inbound.js`, one
 *   handler per wire type. {@link WorkerManager#handleWorkerMessageFromWS}
 *   unwraps the envelope and hands it there.
 * - Building, loading and destroying Conversation objects is
 *   `conversation-loader.js`, reached as {@link WorkerManager#loader}.
 *
 * The engine-side request/response protocols are `worker-manager-protocols.js`.
 * @module services/worker-manager
 */

import wsService from './websocket.js';
import * as protocols from './worker-manager-protocols.js';
import { routeWorkerMessage } from './worker-manager-inbound.js';
import { ConversationLoader } from './conversation-loader.js';
import { bytesToBase64 } from '../utils/base64.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';

/**
 * One flag of the worker's `undoState` metadata.
 * @param {unknown} undoState - The stored undo state
 * @param {'canUndo'|'canRedo'} key - The flag
 * @returns {boolean} The flag, false when absent
 */
function undoFlag(undoState, key) {
  return !!(undoState && typeof undoState === 'object' && key in undoState
    && /** @type {Record<string, unknown>} */ (undoState)[key]);
}

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * @typedef {object} WorkerEntry
 * @property {string} conversationId - Associated conversation ID
 * @property {boolean} ready - Whether worker has initialized
 * @property {Array<Function>} readyCallbacks - Callbacks waiting for ready state
 * @property {Array<(err: Error) => void>} [readyRejectors] - Waiters to fail if the worker reports an error instead of becoming ready
 * @property {object|null} [metadata] - Metadata extracted from ready message (for existing conversations)
 * @property {boolean} [loadFromDisk] - Whether this entry was spawned with loadFromDisk:true
 * @property {{loadFromDisk?: boolean, [key: string]: unknown}} serialized - The conversation data this entry was spawned with, kept so its init can be re-sent (see reinitPendingConversations)
 * @property {{restart: () => void, stop: () => void}} [readyWatch] - The spawn's silence bound on its ready (see _watchReady); restarted with each init sent
 */

/**
 * Any message a worker sends a client; one shape per wire type, defined with
 * the handlers that read them.
 * @typedef {import('./worker-manager-inbound.js').WorkerMessage} WorkerMessage
 */

/**
 * @typedef {object} WorkerConfig
 * @property {string} projectPath - Project path
 */

/**
 * One {@link WorkerManager#sendWithAck} request awaiting its ack.
 * @typedef {object} PendingAck
 * @property {string} conversationId - Conversation whose worker answers it
 * @property {{type: string, ackId: string, [key: string]: unknown}} message - The request as sent
 * @property {boolean} idempotent - Whether sending it twice does what sending it once does
 * @property {number|null} sentOnLink - The link it was handed to, or null while not yet handed over
 * @property {(result: unknown) => void} resolve - Settle it with the worker's result
 * @property {(err: Error) => void} reject - Fail it
 * @property {() => void} rewatch - Restart its silence watch, for a request sent again
 */

// ============================================================================
// Worker Manager
// ============================================================================

/**
 * How long a starting conversation's link may deliver nothing towards its
 * worker's ready before the wait fails — a bound on silence, not on the wait's
 * length (see WorkerManager#_watchReady).
 */
const WORKER_READY_TIMEOUT_MS = 60000;

/**
 * Manages conversation workers
 */
/**
 * The longest {@link WorkerManager#sendWithAck} waits for an answer from a
 * worker that keeps talking. Silence is the real bound; this only stops a
 * request the worker has lost from waiting for ever behind its chatter.
 */
const ACK_CEILING_MS = 10 * 60_000;

/**
 * How often a pending ack looks at the worker's silence, and how late that look
 * may run and still count its whole gap as silence observed. A look that runs
 * later than this was this realm not being run — a slow core, a main thread
 * held elsewhere — and in that gap no reply could have been handled whatever
 * the worker sent, so the excess is not counted against the worker.
 */
const ACK_CHECK_MS = 1000;

export class WorkerManager {
  constructor() {
    /**
     * Map of conversation ID to worker entry
     * @type {Map<string, WorkerEntry>}
     * @private
     */
    this._workers = new Map();

    /**
     * Global config for new workers
     * @type {WorkerConfig|null}
     * @private
     */
    this._config = null;

    /**
     * Reference to session for getting conversation instances
     * @type {import('../model/session.js').default|null}
     * @private
     */
    this._session = null;

    /**
     * Builds, loads and destroys the conversations this manager's workers
     * serve, including the engine's auto-load of conversations it hears about
     * from a sync.
     * @type {ConversationLoader}
     */
    this.loader = new ConversationLoader(this);

    /**
     * Map of conversation ID to in-flight spawn promises
     * Used to prevent duplicate worker spawns during async spawn operations
     * @type {Map<string, Promise<void>>}
     * @private
     */
    this._spawning = new Map();

    /**
     * Callback for context requests (to call plugins on main thread)
     * @type {((request: object, conversationId: string) => void)|null}
     * @private
     */
    this._onContextRequest = null;


    /**
     * Callback for tool definitions requests
     * @type {((request: object, conversationId: string) => void)|null}
     * @private
     */
    this._onToolsRequest = null;

    /**
     * Arrival stamps for in-flight context/tools round-trips, keyed by request
     * id, so each reply can tell the worker how long it waited to be picked up
     * and how long the engine then took. Written and released in
     * worker-manager-protocols.js.
     * @type {Map<string, {sentAt: number, receivedAt: number}>}
     * @private
     */
    this._roundTripStamps = new Map();

    /**
     * Callback for subthread-spec build requests (delegatesToSubthread tools)
     * @type {((request: object, conversationId: string) => void)|null}
     * @private
     */
    this._onSubthreadSpecRequest = null;

    /**
     * Pending thread creation requests
     * (requestId -> {conversationId, resolve, reject}). The conversationId is
     * what lets {@link WorkerManager#terminate} unwind the requests belonging to
     * a conversation that is going away; see createThread for why there is no
     * timer.
     * @type {Map<string, {conversationId: string, resolve: Function, reject: Function}>}
     * @private
     */
    this._pendingThreadRequests = new Map();

    /**
     * Pending command acknowledgments, by ackId: the request, whether it is
     * safe to send twice, the link it went out on ({@link WorkerManager#_link},
     * null until handed over), and how to settle it or restart its silence
     * watch.
     * @type {Map<string, PendingAck>}
     * @private
     */
    this._pendingAcks = new Map();

    /**
     * Which link this page is on: advanced by each reconnect
     * ({@link WorkerManager#relinkPendingAcks}). An ack is answered on the
     * link its request came in on, so one owed on an earlier link never comes.
     * @type {number}
     * @private
     */
    this._link = 0;

    /**
     * Counter for generating unique ack IDs
     * @type {number}
     * @private
     */
    this._ackCounter = 0;

    /**
     * When each conversation's worker was last heard from (Date.now()), for
     * {@link WorkerManager#sendWithAck}'s bound.
     * @type {Map<string, number>}
     * @private
     */
    this._lastHeardAt = new Map();
    /**
     * Conversations whose saved document is being fetched ahead of their init
     * (beginStateFetch), each with the controller that ends its fetch.
     * @type {Map<string, AbortController>}
     */
    this._stateFetches = new Map();

    /**
     * Per-instance salt for request/ack ids. The worker broadcasts an ack to
     * every client on a conversation and matches purely by id, while
     * _ackCounter resets to 0 in each client — so a bare counter ("ack_3")
     * collides across clients and a sibling's broadcast ack could resolve the
     * wrong request. Salting with this instance id makes every id globally
     * unique.
     * @type {string}
     * @private
     */
    this._instanceId = 'wm_' + Math.random().toString(36).slice(2, 10);
  }

  /**
   * Initialize the worker manager (Store session reference)
   * @param {WorkerConfig} config - Configuration for workers
   * @param {import('../model/session.js').default} session - Session instance for accessing conversations
   */
  init(config, session) {
    this._config = config;
    this._session = session;
  }

  /**
   * The session whose conversations this manager's workers serve, or null
   * before {@link WorkerManager#init}.
   * @returns {import('../model/session.js').default|null} The session
   */
  get session() {
    return this._session;
  }

  /**
   * Handle incoming worker message from WebSocket
   * Unwraps the envelope and routes to internal message handler
   * @param {import('../protocol/server-wire-types.gen.js').WorkerMessageFrame} envelope - Worker message envelope
   */
  handleWorkerMessageFromWS(envelope) {
    const { conversationId, payload } = envelope;
    if (!conversationId || !payload) {
      console.warn('[WorkerManager] Invalid worker message envelope:', envelope);
      return;
    }
    // Parse payload if it's a string (shouldn't happen with json.RawMessage, but check)
    let parsedPayload = payload;
    if (typeof payload === 'string') {
      const payloadStr = /** @type {string} */ (payload);
      try {
        parsedPayload = JSON.parse(payloadStr);
      } catch (err) {
        console.error('[WorkerManager] Failed to parse payload string:', err);
        return;
      }
    }
    this._handleWorkerMessage(conversationId, /** @type {WorkerMessage} */ (parsedPayload));
  }

  /**
   * Set callback for context requests from workers
   * @param {(request: object, conversationId: string) => void} callback
   */
  setOnContextRequest(callback) {
    this._onContextRequest = callback;
  }


  /**
   * Set callback for tool definitions requests from workers
   * @param {(request: object, conversationId: string) => void} callback
   */
  setOnToolsRequest(callback) {
    this._onToolsRequest = callback;
  }


  /**
   * Set callback for subthread-spec build requests from workers (engine-only).
   * @param {(request: object, conversationId: string) => void} callback
   */
  setOnSubthreadSpecRequest(callback) {
    this._onSubthreadSpecRequest = callback;
  }


  /**
   * Internal implementation of worker spawn
   * Sends init message to worker via WebSocket
   * @param {string} conversationId - Conversation ID
   * @param {{loadFromDisk?: boolean, [key: string]: unknown}} serializedConversation - Serialized conversation data
   * @returns {Promise<void>} Resolves when worker is ready
   * @private
   */
  async _doSpawn(conversationId, serializedConversation) {
    if (!this._config) {
      throw new Error('[WorkerManager] Not initialized - call init() first');
    }

    // Create entry to track worker state
    /** @type {WorkerEntry} */
    const entry = {
      conversationId,
      ready: false,
      readyCallbacks: [],
      readyRejectors: [],
      loadFromDisk: !!serializedConversation.loadFromDisk,
      serialized: serializedConversation
    };
    this._workers.set(conversationId, entry);

    // Wait for ready, bounded by silence (see _watchReady). A timeout here
    // drops the conversation from the session, so it must mean nothing is
    // arriving — never merely that a large sync is taking a slow link a while.
    /** @type {Promise<void>} */
    const readyPromise = new Promise((resolve, reject) => {
      entry.readyWatch = this._watchReady(conversationId, (why) => {
        reject(new Error(`Worker initialization timeout: ${why}`));
      });
      entry.readyCallbacks.push((/** @type {object|null} */ _metadata) => {
        entry.readyWatch?.stop();
        resolve();  // Ignore metadata here - caller uses waitForWorkerReady to get it
      });
      // A worker that fails its init reports an error and then says nothing —
      // and the error path unwinds REJECTORS, so a wait registered without one
      // is a wait that answer cannot reach. This is the first wait of a load, so
      // without it the whole silence bound is spent on a conversation the server
      // has already said it cannot open.
      (entry.readyRejectors ??= []).push((/** @type {Error} */ err) => {
        entry.readyWatch?.stop();
        reject(err);
      });
    });

    // Send init message via WebSocket (or alternate transport). The silence
    // clock starts with the send: nothing can answer an init before it goes.
    this._sendInit(conversationId, serializedConversation);
    entry.readyWatch?.restart();

    try {
      await readyPromise;
    } catch (error) {
      // Clean up on failure — this spawn's entry only: one closed while
      // starting may already have been replaced by a new spawn's.
      console.error(`[WorkerManager] Worker failed for ${conversationId}, cleaning up:`, error);
      if (this._workers.get(conversationId) === entry) this._workers.delete(conversationId);
      throw error;
    }
  }

  /**
   * The bound on a starting worker's ready: {@link WORKER_READY_TIMEOUT_MS} in
   * which nothing arrives that could be bringing it closer.
   *
   * The ready is queued on this client's link behind the worker's sync, which
   * for a long conversation runs to tens of megabytes — minutes of transfer to
   * a viewer on a slow tunnel. So the wait measures silence, not age: each
   * frame of a split message the link delivers ({@link
   * WebSocketService#receiveProgress}, whichever transport) and each message
   * from this conversation's worker restarts it. Server beats do not: they say
   * the link is up, not that anything queued for it is moving.
   * @param {string} conversationId - Conversation whose worker is starting
   * @param {(why: string) => void} onExpire - Called once, with what was
   *   waited for and received, when the silence bound is reached
   * @returns {{restart: () => void, stop: () => void}} `restart` (re)starts
   *   the clock from now, for each init sent; `stop` ends the watch
   * @private
   */
  _watchReady(conversationId, onExpire) {
    let stopWatching = () => {};
    const restart = () => {
      stopWatching();
      const progress = wsService.receiveProgress;
      const sentAt = Date.now();
      const chunksAtSend = progress.chunks;
      const bytesAtSend = progress.bytes;
      stopWatching = this.watchSilence(conversationId, WORKER_READY_TIMEOUT_MS, (expiry) => {
        const heardAt = this._lastHeardAt.get(conversationId) ?? 0;
        const heard = heardAt >= sentAt
          ? `its worker last spoke ${Math.round((Date.now() - heardAt) / 1000)}s ago`
          : 'nothing from its worker';
        const chunks = progress.chunks - chunksAtSend;
        const mib = ((progress.bytes - bytesAtSend) / (1024 * 1024)).toFixed(1);
        onExpire(`waited ${Math.round(expiry.elapsedMs / 1000)}s since the init was sent, the last ` +
          `${Math.round(expiry.quietMs / 1000)}s with nothing arriving; received ${mib} MiB on the link ` +
          `(${chunks} chunk frame${chunks === 1 ? '' : 's'}) and ${heard}`);
      }, Infinity, () => progress.chunkAt);
    };
    return { restart, stop: () => stopWatching() };
  }

  /**
   * Send a worker its init message, carrying this client's Yjs state vector for
   * the conversation whenever it already holds a document to diff against.
   *
   * The vector is what makes attaching cheap. A worker that is already running
   * answers it with just the ops that vector does not cover, where a vector-less
   * init is answered with its whole document, which for a long conversation is
   * megabytes. Either answer is addressed to this client alone. A client with
   * nothing yet is not a special case to detect: the delta since an empty
   * document is the whole document.
   * @param {string} conversationId - Conversation ID
   * @param {{loadFromDisk?: boolean, [key: string]: unknown}} serializedConversation - Serialized conversation data
   * @returns {boolean} Whether the message reached the transport
   * @private
   */
  _sendInit(conversationId, serializedConversation) {
    /** @type {{type: string, conversation: object, config: object|null, stateVector?: string}} */
    const message = {
      type: 'init',
      conversation: serializedConversation,
      config: this._config
    };
    const conversation = this._session?.conversations.get(conversationId);
    if (conversation) {
      try {
        message.stateVector = bytesToBase64(conversation.getYjsStateVector());
      } catch (err) {
        // Without a vector the worker sends full state, which is correct — just
        // larger. Never let it stop the init.
        console.warn(`[WorkerManager] Couldn't read the state vector for ${conversationId}:`, err);
      }
    }
    return wsService.sendWorkerMessage(conversationId, message);
  }

  /**
   * Terminate a worker for a conversation.
   * Removes from local tracking. Backend worker cleanup happens via HTTP DELETE
   * (which calls workerManager.Remove() in HandleDeleteConversation).
   * @param {string} conversationId - Conversation ID
   */
  terminate(conversationId) {
    // A spawn still starting can never be answered once its entry is gone —
    // neither a ready nor an error finds it — so fail it and its waiters now,
    // rather than at the ready timeout, and let a new spawn start afresh
    // instead of joining it.
    const entry = this._workers.get(conversationId);
    this._workers.delete(conversationId);
    this._spawning.delete(conversationId);
    this._lastHeardAt.delete(conversationId);
    this._stateFetches.get(conversationId)?.abort();
    this._stateFetches.delete(conversationId);
    if (entry) this._abandonPendingReady(entry, `Conversation ${conversationId} was closed while its worker was starting`);
    // A createThread awaiting this conversation can never be answered now: its
    // reply arrives as a worker message for a worker this manager no longer
    // holds. Unwind it here rather than leaving the awaiter — and the closure
    // graph behind it — parked for the life of the process.
    this._rejectThreadRequests(
      (pending) => pending.conversationId === conversationId,
      `Conversation ${conversationId} was closed while its thread was running`
    );
  }

  /**
   * Reject and drop every pending create-thread request matching `match`.
   * @param {(pending: {conversationId?: string}) => boolean} match - Selector
   * @param {string} message - Rejection message
   * @private
   */
  _rejectThreadRequests(match, message) {
    for (const [requestId, pending] of [...this._pendingThreadRequests]) {
      if (!match(pending)) continue;
      this._pendingThreadRequests.delete(requestId);
      try {
        // AbortError: the thread was not answered, it was called off. Callers
        // already distinguish that from a thread that ran and failed.
        const err = new Error(message);
        err.name = 'AbortError';
        pending.reject(err);
      } catch { /* a rejection handler that throws must not strand the rest */ }
    }
  }

  /**
   * Terminate all workers and reset internal bookkeeping, the loader's
   * included. Used by test teardown so a new test starts with empty state — an
   * in-flight create left in the loader would be joined by a later create that
   * happened to reuse the same id.
   */
  terminateAll() {
    for (const entry of this._workers.values()) this._abandonPendingReady(entry, 'Worker manager terminated');
    this._workers.clear();
    this._spawning.clear();
    this.loader.reset();

    // Reject outstanding thread requests so their awaiters unwind instead of
    // hanging forever, then drop them.
    this._rejectThreadRequests(() => true, 'Worker manager terminated');

    // Reject each pending ack — the reject wrapper clears its timeout, so the
    // timers don't fire later against torn-down state.
    for (const pending of this._pendingAcks.values()) {
      try {
        pending.reject(new Error('Worker manager terminated'));
      } catch { /* ignore */ }
    }
    this._pendingAcks.clear();
  }


  /**
   * Send a message to a specific worker via WebSocket, once that worker is ready.
   *
   * For a ready worker the message is handed to the socket synchronously, inside
   * this call. For one still starting, it is held until the worker reports ready
   * and then handed over; held sends go out in the order they were made, so
   * messages to one conversation stay in call order either way.
   *
   * The promise says nothing about delivery: it resolves true once the message
   * has been handed to the transport, and false when it never got that far —
   * no worker exists for the conversation, or the transport refused it because
   * the link is down. It rejects only when a not-yet-ready worker never becomes
   * ready (init failure or ready timeout). Fire-and-forget callers are correct
   * to ignore it; an ack'd request ({@link WorkerManager#sendWithAck}) is how to
   * learn the worker acted.
   * @param {string} conversationId - Conversation ID
   * @param {{type: string, [key: string]: unknown}} message - Message to send
   * @returns {Promise<boolean>} Whether the transport took it — not whether it was delivered
   */
  async sendToWorker(conversationId, message) {
    const entry = this._workers.get(conversationId);
    if (!entry) {
      console.warn(`[WorkerManager] No worker found for ${conversationId}`);
      return false;
    }

    // Wait for ready if not already
    if (!entry.ready) {
      await this.waitForWorkerReady(conversationId);
    }

    return wsService.sendWorkerMessage(conversationId, message);
  }

  /**
   * Send approval response to worker
   * @param {string} conversationId - Conversation ID
   * @param {string} toolUseId - Tool use ID
   * @param {string} response - Approval response
   */
  sendApprovalResponse(conversationId, toolUseId, response) {
    protocols.sendApprovalResponse(this, conversationId, toolUseId, response);
  }

  /**
   * Send rendered context items response to worker
   * @param {string} conversationId - Conversation ID
   * @param {string} requestId - Request ID
   * @param {Array<{itemId: string, content: string, tokens: number}>} contexts - Rendered context item contexts
   * @param {string} [systemPrompt] - Full system prompt built by frontend
   */
  sendRenderContextItemsResponse(conversationId, requestId, contexts, systemPrompt = '') {
    protocols.sendRenderContextItemsResponse(this, conversationId, requestId, contexts, systemPrompt);
  }


  /**
   * Send tool definitions to worker
   * @param {string} conversationId - Conversation ID
   * @param {string} requestId - Request ID
   * @param {Array<object>} tools - Tool definitions
   * @param {boolean} [finishHooks] - Whether any beforeFinish hook is registered
   */
  sendToolsResult(conversationId, requestId, tools, finishHooks = false) {
    protocols.sendToolsResult(this, conversationId, requestId, tools, finishHooks);
  }


  /**
   * Send a built subthread spec (or null) back to the worker.
   * @param {string} conversationId - Conversation ID
   * @param {string} requestId - Request ID
   * @param {object|null} spec - SubthreadSpec, or null to run the tool normally
   * @param {string} [error] - Optional error reason (treated as null spec)
   */
  sendBuildSubthreadSpecResponse(conversationId, requestId, spec, error = '') {
    protocols.sendBuildSubthreadSpecResponse(this, conversationId, requestId, spec, error);
  }


  /**
   * Request user message send
   * @param {string} conversationId - Conversation ID
   * @param {string} text - Message text
   * @param {string|null} [threadItemId] - Thread item ID if sending from a thread column
   * @param {Array<{id:string,mime:string,filename:string,bytes:number,width:number,height:number}>} [attachments] -
   *   Content-addressed asset references (uploaded images) to store on the user item.
   * @param {string[]} [skills] - Agent Skill names the user explicitly chose to load
   *   before this turn; the worker injects each as a visible `skill` tool-action.
   * @param {import('../model/conversation.js').SendSchedule|null} [schedule] - Holds the send:
   *   the worker queues it and fires it at `notBefore`, or when the run ends.
   * @param {string} [shellCommand] - A command the user typed as `! cmd`; the worker
   *   posts it as an approved `bash` tool-action and starts no turn for it.
   * @param {{name: string, args?: string}|null} [slashCommand] - The slash command that
   *   expanded to `text`, recorded on the user item the worker writes.
   */
  sendMessage(conversationId, text, threadItemId, attachments, skills, schedule, shellCommand, slashCommand) {
    // Store only the reference fields on the doc item — never raw bytes / data
    // URLs. Omit the key entirely when there are no attachments so the worker
    // writes a byte-identical user item to a plain text message.
    const refs = Array.isArray(attachments) && attachments.length
      ? attachments.map((a) => ({
        id: a.id,
        mime: a.mime,
        filename: a.filename,
        bytes: a.bytes,
        width: a.width,
        height: a.height
      }))
      : undefined;
    const skillNames = Array.isArray(skills) && skills.length ? skills : undefined;
    this.sendToWorker(conversationId, {
      type: 'send-message',
      text,
      threadItemId: threadItemId || undefined,
      attachments: refs,
      skills: skillNames,
      shellCommand: shellCommand || undefined,
      notBefore: schedule?.notBefore,
      hold: schedule?.hold,
      slashCommand: slashCommand || undefined
    });
  }

  /**
   * Request conversation continue
   * @param {string} conversationId - Conversation ID
   * @param {string|null} [threadItemId] - Thread item ID if continuing from a thread column
   */
  continue(conversationId, threadItemId) {
    this.sendToWorker(conversationId, { type: 'send-message', text: '', isContinuation: true, threadItemId: threadItemId || undefined });
  }

  /**
   * Request conversation cancel
   * @param {string} conversationId - Conversation ID
   * @param {string} [reason] - What caused the cancel (`escape`, `stop button`, `undo/redo`, …).
   *   Logged by the worker so a cancelled turn says who stopped it; never shown to the user.
   */
  cancel(conversationId, reason) {
    this.sendToWorker(conversationId, { type: 'cancel', reason });
  }

  /**
   * Request a polite stop (Pause) over a thread and everything below it: the
   * work in flight there finishes and records its real result, then rests before
   * the next LLM turn. Non-destructive — the worker marks this and cancels
   * nothing. Distinct WS message type so the hot mid-turn wait-loop selects can
   * branch on Type without parsing a payload.
   * @param {string} conversationId - Conversation ID
   * @param {string} [threadItemId] - Thread the pause covers; '' (the default)
   *   is the root, which stands over the whole conversation.
   */
  pause(conversationId, threadItemId = '') {
    this.sendToWorker(conversationId, { type: 'pause', threadItemId });
  }

  /**
   * Lift the Pause standing over a thread, so its work carries on to its next
   * boundary instead of resting. Sent when the Pause button is toggled back off,
   * and by Resume. Symmetric to pause; a no-op on the worker when no mark covers
   * that thread.
   * @param {string} conversationId - Conversation ID
   * @param {string} [threadItemId] - Thread whose covering marks are lifted.
   */
  unpause(conversationId, threadItemId = '') {
    this.sendToWorker(conversationId, { type: 'unpause', threadItemId });
  }

  /**
   * Request an on-demand tab-title derivation. The worker re-derives a title
   * from the conversation's first user message and hands off to the server,
   * which renames and broadcasts the change (a no-op before the first user
   * message). Fire-and-forget: the rename arrives via the normal
   * conversations-changed broadcast.
   * @param {string} conversationId - Conversation ID
   * @param {object} [opts]
   * @param {boolean} [opts.force] - True (default) for a user-requested
   *   "auto-name now": renames whatever the tab is called and regardless of the
   *   auto-naming setting. False for a background request (/handoff), which
   *   applies only while the name is still machine-derived (`nameIsAuto`) and
   *   auto-naming is enabled.
   */
  requestAutoName(conversationId, { force = true } = {}) {
    this.sendToWorker(conversationId, { type: 'request-auto-name', force });
  }

  /**
   * Create a sub-thread on the worker (strategy-driven).
   * Blocks until the thread completes and returns its result.
   * @param {string} conversationId - Conversation ID
   * @param {{goal: string, prompt: string, parentThreadItemId?: string|null, isContinuation?: boolean}} options - Thread options
   * @param {AbortSignal} [signal] - Abort signal for cancellation
   * @returns {Promise<{threadItemId: string, result: string}>} Thread result
   */
  createThread(conversationId, { goal, prompt, parentThreadItemId = null, isContinuation = false }, signal) {
    // Salted with this instance id for the same reason as ackId below:
    // create-thread-response is broadcast to all clients and matched by
    // requestId, so a bare per-instance counter collides across clients.
    const requestId = `thread_${this._instanceId}_${++this._ackCounter}`;

    return new Promise((resolve, reject) => {
      /** @type {(() => void)|null} */
      let onAbort = null;
      // Detach the abort listener whenever the request settles — on success
      // (create-thread-response), on error, or on abort. Without this the
      // listener stays wired to the signal for the life of the AbortController,
      // leaking one handler per completed thread.
      const detachAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = null;
        }
      };
      // No wall-clock deadline here, unlike sendWithAck's 5s. The two wait for
      // different things: an ack is an immediate receipt, so any silence past a
      // few seconds means the message was lost, whereas this waits for a whole
      // sub-agent run to finish — reading files, calling a model, running its own
      // tools — which legitimately takes minutes and has no honest upper bound.
      // A timer here would abandon a thread that was working perfectly.
      //
      // What ends the wait instead is an event: create-thread-response, the
      // caller's abort, or {@link WorkerManager#terminate} for this conversation.
      // The conversationId is recorded so that last one can find this entry —
      // without it, a conversation torn down mid-thread (closed, deleted, or
      // released by the engine) leaves the awaiter hanging and the entry, with
      // the whole closure graph behind it, in the map for the process lifetime.
      this._pendingThreadRequests.set(requestId, {
        conversationId,
        resolve: (/** @type {*} */ value) => { detachAbort(); resolve(value); },
        reject: (/** @type {Error} */ err) => { detachAbort(); reject(err); },
      });

      // Wire up AbortSignal to reject + cleanup on cancellation
      if (signal) {
        onAbort = () => {
          const pending = this._pendingThreadRequests.get(requestId);
          if (pending) {
            this._pendingThreadRequests.delete(requestId);
            const err = new Error('Operation aborted');
            err.name = 'AbortError';
            pending.reject(err);
          }
        };
        if (signal.aborted) {
          this._pendingThreadRequests.delete(requestId);
          const err = new Error('Operation aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.sendToWorker(conversationId, {
        type: 'create-thread',
        requestId,
        goal,
        prompt,
        threadItemId: parentThreadItemId || undefined,
        isContinuation
      });
    });
  }

  // ========== HIGH-LEVEL OPERATIONS ==========
  // Complex atomic operations that require worker coordination

  /**
   * Clear all history (items and context items) in the worker
   * ATOMIC OPERATION: Clears both items AND context items atomically
   * @param {string} conversationId - Conversation ID
   */
  clearHistory(conversationId) {
    this.sendToWorker(conversationId, { type: 'clear-history' });
  }

  /**
   * Retry a cancelled tool approval
   * @param {string} conversationId - Conversation ID
   * @param {string} toolUseId - Tool use ID to retry
   */
  retryToolApproval(conversationId, toolUseId) {
    protocols.retryToolApproval(this, conversationId, toolUseId);
  }

  /**
   * Settle the pending {@link WorkerManager#createThread} a
   * `create-thread-response` answers. A response for a request this client
   * did not make (the worker broadcasts them) or already settled is ignored.
   * @param {string} requestId - The request the response names
   * @param {{error: string}|{threadItemId: string, result: string}} outcome -
   *   The thread's result, or why the worker made none. A caller's own abort
   *   never reaches here: it rejects with an AbortError where it is wired up.
   * @returns {void}
   */
  settleThreadRequest(requestId, outcome) {
    const pending = this._pendingThreadRequests.get(requestId);
    if (!pending) return;
    this._pendingThreadRequests.delete(requestId);
    if ('error' in outcome) {
      pending.reject(new Error(outcome.error));
      return;
    }
    pending.resolve({ threadItemId: outcome.threadItemId, result: outcome.result });
  }

  /**
   * Send a command to worker and wait for acknowledgment.
   *
   * `timeout` bounds how long the worker may say NOTHING, not how long the
   * request may take. The worker handles one conversation's messages in
   * order, so while it is still sending this conversation anything — syncs,
   * statuses, other acks — it is working through the queue in front of this
   * request, and an undo the worker is about to perform must not be rejected
   * because the core it runs on is slow: the caller would report a failure
   * for an action that then happens. A frame of a split message still
   * arriving on the link counts the same way. Only silence for the whole window, or
   * {@link ACK_CEILING_MS} with no answer however chatty the worker, rejects.
   *
   * The worker answers on the link the request came in on, so a reconnect
   * strands the ack of a request already sent: {@link WorkerManager#relinkPendingAcks}
   * sends an `idempotent` one again and fails any other.
   * @param {string} conversationId - Conversation ID
   * @param {{type: string, [key: string]: unknown}} message - Message to send (will have ackId added)
   * @param {number} [timeout=30000] - How long the worker may be silent, in ms; the default is the engine's liveness window, a worker busy with one heavy message on a slow core saying nothing for a while
   * @param {{idempotent?: boolean}} [opts] - `idempotent`: sending the request twice does what sending it once does, so a reconnect may send it again
   * @returns {Promise<*>} Resolves with result from worker (if any)
   */
  sendWithAck(conversationId, message, timeout = 30000, { idempotent = false } = {}) {
    return new Promise((resolve, reject) => {
      // Salt the ackId with this instance id. The worker broadcasts its ack to
      // ALL registered clients (callbacks.broadcast), and settleAck matches
      // purely by ackId — so a bare per-instance counter ("ack_3") collides
      // across clients and a sibling conversation's broadcast ack could resolve
      // THIS request's promise with the wrong conversation's result (observed:
      // getTransaction returning another conv's blob). The salt makes ackIds
      // globally unique, so a broadcast ack for another client's request is
      // simply absent from this client's _pendingAcks.
      const ackId = `${this._instanceId}_ack_${++this._ackCounter}`;
      // One link carries every conversation, so the ack can be queued behind a
      // long split frame for another one: a frame still arriving is the link
      // working through what is ahead of it, as for a starting worker's ready.
      const progress = wsService.receiveProgress;
      const watch = () => this.watchSilence(conversationId, timeout, (expiry) => {
        this._pendingAcks.delete(ackId);
        reject(new Error(`[WorkerManager] Ack timeout for ${message.type} (${ackId}): ${expiry.describe()}`));
      }, ACK_CEILING_MS, () => progress.chunkAt);
      let stopWatching = watch();

      /** @type {PendingAck} */
      const pending = {
        conversationId,
        message: { ...message, ackId },
        idempotent,
        sentOnLink: null,
        resolve: (result) => {
          stopWatching();
          resolve(result);
        },
        reject: (err) => {
          stopWatching();
          reject(err);
        },
        rewatch: () => {
          stopWatching();
          stopWatching = watch();
        }
      };
      this._pendingAcks.set(ackId, pending);
      this._handOverAck(ackId, pending);
    });
  }

  /**
   * Hand an ack'd request to the transport and note the link it went out on.
   * A message that never left cannot be answered, so the request fails now
   * and says so, instead of waiting out the timeout to report an "Ack
   * timeout" that reads as a worker that never replied.
   * @param {string} ackId - The request's ack id
   * @param {PendingAck} pending - The request
   * @returns {void}
   * @private
   */
  _handOverAck(ackId, pending) {
    const { conversationId, message } = pending;
    const fail = (/** @type {string} */ why) => {
      if (this._pendingAcks.get(ackId) !== pending) return;
      this._pendingAcks.delete(ackId);
      pending.reject(new Error(`[WorkerManager] ${message.type} (${ackId}) was not sent: ${why}`));
    };
    this.sendToWorker(conversationId, message).then(
      (sent) => {
        if (sent !== false) {
          pending.sentOnLink = this._link;
          return;
        }
        fail(this._workers.has(conversationId)
          ? 'the connection to the server is down'
          : `there is no worker for ${conversationId}`);
      },
      (/** @type {unknown} */ err) => fail(extractErrorMessage(err))
    );
  }

  /**
   * On a reconnect, settle every ack'd request the dropped link carried. Its
   * ack can never arrive: the worker answers the link a request came in on,
   * and a reconnect is a new one. An idempotent request goes again under the
   * same id; any other fails now, since whether the worker acted on it is
   * unknown. A request not yet handed over goes out on the new link as it is.
   * @returns {void}
   */
  relinkPendingAcks() {
    const dropped = this._link++;
    for (const [ackId, pending] of [...this._pendingAcks]) {
      if (pending.sentOnLink === null || pending.sentOnLink > dropped) continue;
      if (pending.idempotent) {
        pending.sentOnLink = null;
        pending.rewatch();
        this._handOverAck(ackId, pending);
        continue;
      }
      this._pendingAcks.delete(ackId);
      pending.reject(new Error(`[WorkerManager] ${pending.message.type} (${ackId}): the connection dropped before the worker answered, so whether it acted is unknown`));
    }
  }


  /**
   * Call `onExpire` once a conversation's worker has said nothing for
   * `silenceMs`, or `ceilingMs` has passed however much it said — the one
   * bound on waiting for something only that worker can bring about. While
   * the worker sends this conversation anything it is still working, however
   * slow the core it runs on, so only its silence (or the ceiling) is
   * expiry. Silence is counted from the call, moved on past any stretch this
   * realm was not run ({@link ACK_CHECK_MS}).
   * @param {string} conversationId - Conversation whose worker is watched
   * @param {number} silenceMs - How long the worker may say nothing
   * @param {(expiry: {silent: boolean, quietMs: number, elapsedMs: number, describe: () => string}) => void} onExpire - Called once, on expiry
   * @param {number} [ceilingMs] - The longest the watch lasts however chatty the worker
   * @param {() => number} [progressAt] - When something else that counts as
   *   progress last happened, as epoch ms; 0 for never
   * @returns {() => void} Stops the watch
   */
  watchSilence(conversationId, silenceMs, onExpire, ceilingMs = ACK_CEILING_MS, progressAt = () => 0) {
    const startedAt = Date.now();
    let quietFrom = startedAt;
    let lastCheckAt = startedAt;
    /** @type {ReturnType<typeof setTimeout>} */
    let timeoutId;
    const check = () => {
      const now = Date.now();
      const unobserved = now - lastCheckAt - ACK_CHECK_MS * 2;
      lastCheckAt = now;
      if (unobserved > 0) quietFrom += unobserved;
      const quietMs = now - Math.max(quietFrom, this._lastHeardAt.get(conversationId) ?? 0, progressAt());
      const elapsedMs = now - startedAt;
      if (quietMs < silenceMs && elapsedMs < ceilingMs) {
        timeoutId = setTimeout(check, Math.min(ACK_CHECK_MS, silenceMs - quietMs));
        return;
      }
      const silent = quietMs >= silenceMs;
      onExpire({
        silent,
        quietMs,
        elapsedMs,
        describe: () => (silent
          ? `the worker said nothing for ${Math.round(quietMs / 1000)}s`
          : `no answer in ${Math.round(elapsedMs / 1000)}s, though the worker kept talking`)
      });
    };
    timeoutId = setTimeout(check, Math.min(ACK_CHECK_MS, silenceMs));
    return () => clearTimeout(timeoutId);
  }

  /**
   * Settle the {@link WorkerManager#sendWithAck} an `ack` answers: resolved
   * with its result, or rejected when the worker says the operation failed.
   * An ack for a request this client did not make is ignored.
   * @param {string} ackId - Acknowledgment ID
   * @param {*} [result] - Optional result from worker
   * @param {string} [error] - Why the operation failed, if it did
   * @returns {void}
   */
  settleAck(ackId, result, error) {
    const pending = this._pendingAcks.get(ackId);
    if (pending) {
      // Delete before settling so a duplicate ack (worker can broadcast acks)
      // doesn't re-invoke pending.resolve and any synchronous observers
      // can't see a stale entry mid-callback.
      this._pendingAcks.delete(ackId);
      if (error) {
        pending.reject(new Error(`[WorkerManager] ${pending.message.type} (${ackId}) failed: ${error}`));
      } else {
        pending.resolve(result);
      }
    }
  }



  // ========== STATE CHANGE OPERATIONS ==========
  // These notify the worker of state changes. Worker handles saving to backend.




  /**
   * Retry a tool action (reset to pending state)
   * Worker updates its items and saves
   * @param {string} conversationId - Conversation ID
   * @param {string} toolUseId - Tool use ID to retry
   */
  retryToolAction(conversationId, toolUseId) {
    protocols.retryToolAction(this, conversationId, toolUseId);
  }

  /**
   * Re-run a turn that ran out of Max output, once, at the figure its notice offered.
   * @param {string} conversationId
   * @param {string|null} threadItemId - The thread the notice is in; null for the root
   * @param {string} noticeId - The truncation notice's item id
   */
  retryTruncatedTurn(conversationId, threadItemId, noticeId) {
    protocols.retryTruncatedTurn(this, conversationId, threadItemId, noticeId);
  }


  /**
   * Update tool action for retry (set approvalOptions and displayData)
   * Called when retrying an action - worker resets to pending, main updates options.
   * @param {string} conversationId - Conversation ID
   * @param {string} toolUseId - Tool use ID
   * @param {object} approvalOptions - Approval options for UI
   * @param {object} [displayData] - Display data for UI
   */
  updateToolActionForRetry(conversationId, toolUseId, approvalOptions, displayData) {
    protocols.updateToolActionForRetry(this, conversationId, toolUseId, approvalOptions, displayData);
  }

  /**
   * Where a conversation's worker entry stands: none at all, spawned and
   * waiting for its `ready`, or ready. Unlike {@link isWorkerReady} this says
   * nothing about the socket; a worker outlives a link drop.
   * @param {string} conversationId - Conversation ID
   * @returns {'absent'|'starting'|'ready'} The entry's state
   */
  workerState(conversationId) {
    const entry = this._workers.get(conversationId);
    if (!entry) return 'absent';
    return entry.ready ? 'ready' : 'starting';
  }

  /**
   * Record a worker's `ready` and release everything waiting on it.
   *
   * One kind of ready is not ours: an entry spawned with `loadFromDisk` waits
   * for the ready that carries metadata, which the worker sends in answer to
   * this client's init. A metadata-less one arriving first came from another
   * client's init (a viewer creating the conversation, say) and is ignored;
   * the one we want follows shortly.
   * @param {string} conversationId - Conversation ID
   * @param {object|null} metadata - The conversation metadata the ready
   *   carried, present when it answers a load from disk
   * @returns {{loadFromDisk: boolean}|null} How the entry was spawned, or null
   *   when there is no entry or the ready was not ours
   */
  markReady(conversationId, metadata) {
    const entry = this._workers.get(conversationId);
    if (!entry) return null;
    if (entry.loadFromDisk && !metadata) return null;
    entry.ready = true;
    entry.metadata = metadata || null;
    for (const callback of entry.readyCallbacks) {
      callback(entry.metadata);
    }
    entry.readyCallbacks = [];
    entry.readyRejectors = [];
    return { loadFromDisk: !!entry.loadFromDisk };
  }

  /**
   * Fail everything waiting on a worker's `ready`, because the worker said it
   * cannot start. A no-op once the worker is ready, or with nobody waiting.
   * @param {string} conversationId - Conversation ID
   * @param {string} message - The worker's reason, given to each waiter
   * @returns {void}
   */
  failPendingReady(conversationId, message) {
    const entry = this._workers.get(conversationId);
    if (entry) this._abandonPendingReady(entry, message);
  }

  /**
   * Fail everything waiting on one entry's `ready`. A no-op once it is ready,
   * or with nobody waiting.
   * @param {WorkerEntry} entry - The entry
   * @param {string} message - The reason, given to each waiter
   * @returns {void}
   * @private
   */
  _abandonPendingReady(entry, message) {
    if (entry.ready || !entry.readyRejectors?.length) return;
    const rejectors = entry.readyRejectors;
    entry.readyRejectors = [];
    entry.readyCallbacks = [];
    const err = new Error(message);
    for (const reject of rejectors) reject(err);
  }

  /**
   * Re-send an init for a conversation whose worker entry this manager still
   * holds, marking the entry not ready until the worker answers it.
   *
   * An entry outlives the Conversation that owns the document, so a fresh,
   * empty Conversation for the same id would otherwise find
   * {@link spawnWorker} short-circuit on the existing entry, and an init is
   * the only thing that asks the worker for state. A no-op when there is no
   * entry, in which case `spawnWorker` sends the init.
   * @param {string} conversationId - Conversation ID
   * @param {{loadFromDisk?: boolean, [key: string]: unknown}} serializedConversation - The init's conversation data
   * @returns {void}
   */
  reattach(conversationId, serializedConversation) {
    const entry = this._workers.get(conversationId);
    if (!entry) return;
    entry.ready = false;
    entry.loadFromDisk = !!serializedConversation.loadFromDisk;
    this._sendInit(conversationId, serializedConversation);
  }

  /**
   * On WebSocket reconnect, open the two-way catch-up with every ready worker:
   * send each conversation's state vector as a resync-request. The worker
   * answers with a `resync-response` carrying the ops this client missed AND its
   * own state vector, which {@link _handleWorkerMessage} turns into the ops the
   * WORKER missed. Both halves are deltas.
   *
   * The inbound half keeps a viewer that briefly lost its WS from silently
   * freezing; the outbound half is the only thing that carries a local edit made
   * during the outage to the worker, since the transport discards outbound
   * frames while the link is down and nothing queues them. Cheap either way:
   * applying a delta we already have is a Yjs no-op, and neither side re-sends
   * full document state, which is what made the remote tunnel burn gigabytes.
   *
   * Runs for viewers and the engine alike — the engine holds a live doc it
   * writes to (its tool-action reducer), and having no page reload to fall back
   * on, this is its only recovery.
   * @returns {void}
   */
  resyncReadyConversations() {
    if (!this._session) return;
    for (const [conversationId, entry] of this._workers) {
      if (!entry.ready || this._stateFetches.has(conversationId)) continue;
      const conversation = this._session.conversations.get(conversationId);
      if (!conversation) continue;
      try {
        const vector = conversation.getYjsStateVector();
        this.sendToWorker(conversationId, {
          type: 'resync-request',
          stateVector: bytesToBase64(vector)
        });
      } catch (err) {
        console.warn(`[WorkerManager] resync failed for ${conversationId}:`, err);
      }
    }
  }

  /**
   * Mark a conversation whose saved document is being fetched over HTTP ahead
   * of its init (ConversationLoader#_fetchSavedState). Until endStateFetch, the
   * reconnect catch-up leaves it alone: its document is still empty, so an init
   * or resync sent from it would ask the worker for the whole document — the
   * transfer the fetch, which carries on across the reconnect, exists to make
   * resumable. The load sends the init itself once the fetch ends.
   *
   * Closing the conversation ({@link terminate}) aborts the fetch through the
   * signal returned: nothing will be waiting for what it brings.
   * @param {string} conversationId - Conversation ID
   * @returns {AbortSignal} Aborted when the conversation is closed mid-fetch
   */
  beginStateFetch(conversationId) {
    this._stateFetches.get(conversationId)?.abort();
    const controller = new AbortController();
    this._stateFetches.set(conversationId, controller);
    return controller.signal;
  }

  /**
   * End what {@link beginStateFetch} began.
   * @param {string} conversationId - Conversation ID
   */
  endStateFetch(conversationId) {
    this._stateFetches.delete(conversationId);
  }

  /**
   * On WebSocket reconnect, re-send the init of every conversation still
   * waiting to boot — the other half of the catch-up, covering the
   * conversations {@link resyncReadyConversations} cannot help.
   *
   * A conversation that was spawning when the link dropped had its init
   * discarded by the transport, which queues nothing. Nothing else would ever
   * re-send it: the entry never reaches `ready`, so the resync skips it, and it
   * waits out its boot timeout and fails the load. Re-sending is safe against a
   * worker that did receive the first one — a second init lands on an
   * initialized worker, which answers it as an ordinary attach.
   * @returns {void}
   */
  reinitPendingConversations() {
    for (const [conversationId, entry] of this._workers) {
      if (entry.ready || !entry.serialized || this._stateFetches.has(conversationId)) continue;
      this._sendInit(conversationId, entry.serialized);
      // The worker answers this init from the start; time spent on the one
      // the dead link carried is no measure of it.
      entry.readyWatch?.restart();
    }
  }

  /**
   * Whether a worker exists, has booted, and is reachable right now.
   *
   * Two independent facts, and callers need both: `entry.ready` says the worker
   * announced itself, while the socket says we can still talk to it. The worker
   * lives in the server process and outlives any link drop, so a disconnect
   * never clears `entry.ready` — {@link resyncReadyConversations} relies on that
   * to know which conversations to catch up on reconnect. But every caller of
   * this method is guarding a send, and `sendWorkerMessage` discards frames
   * while the socket is down (returning `false` that nobody reads). Reporting
   * "ready" then would let those sends fall silently on the floor; reporting
   * not-ready lets each caller refuse in its own way.
   * @param {string} conversationId - Conversation ID
   * @returns {boolean} True if the worker is ready and the socket is up
   */
  isWorkerReady(conversationId) {
    const entry = this._workers.get(conversationId);
    if (!entry || !entry.ready) return false;
    return wsService.isConnected();
  }

  /**
   * Handle message from worker: hand it to its inbound handler
   * (`worker-manager-inbound.js`).
   * @param {string} conversationId - Conversation ID
   * @param {WorkerMessage} data - Message data
   * @private
   */
  _handleWorkerMessage(conversationId, data) {
    this._lastHeardAt.set(conversationId, Date.now());
    routeWorkerMessage(this, conversationId, data);
  }

  // ========== UNDO/REDO OPERATIONS ==========

  /**
   * Undo the last operation
   * @param {string} conversationId - Conversation ID
   * @returns {Promise<boolean>} True if undo was successful
   */
  async undo(conversationId) {
    return await this.sendWithAck(conversationId, { type: 'undo' });
  }

  /**
   * Redo the last undone operation
   * @param {string} conversationId - Conversation ID
   * @returns {Promise<boolean>} True if redo was successful
   */
  async redo(conversationId) {
    return await this.sendWithAck(conversationId, { type: 'redo' });
  }

  /**
   * Clear undo/redo stacks, so what was just written cannot be undone. The
   * session does this after seeding a new conversation and after duplicating
   * one; tests use it to start from an empty history.
   * @param {string} conversationId - Conversation ID
   * @returns {Promise<boolean>} True when complete
   */
  async clearUndoStacks(conversationId) {
    // Patient: a loaded pool can hold the worker's inbound queue a while
    // without anything being wrong. Clearing twice clears once.
    return await this.sendWithAck(conversationId, { type: 'clear-undo-stacks' }, 15000, { idempotent: true });
  }

  /**
   * Re-run the folded-compaction summariser over a compaction (/compact or
   * /handoff) thread: the worker clears the committed summary and re-arms the
   * thread's run trigger, so the summary is regenerated from the same source
   * with the summariser's own prompt — nothing is appended to the thread.
   * @param {string} conversationId - Conversation ID
   * @param {string} threadItemId - Compaction thread item ID
   * @returns {Promise<boolean>} True if the thread was re-armed (false when it
   *   is not a compaction thread)
   */
  async resummarizeCompactionThread(conversationId, threadItemId) {
    return await this.sendWithAck(conversationId, { type: 'resummarize-compaction-thread', threadItemId });
  }

  /**
   * Fetch the input/output blob for one LLM round-trip.
   * Resolves to the parsed blob, or null when the worker has no record of
   * that transactionId on disk (e.g. it was GC'd while still referenced
   * elsewhere — defensive only, this should not happen in practice).
   * @param {string} conversationId - Conversation ID
   * @param {string} transactionId - Round-trip id stamped on the originating item
   * @returns {Promise<object|null>} Parsed transaction blob or null
   */
  async getTransaction(conversationId, transactionId) {
    const result = await this.sendWithAck(conversationId, {
      type: 'get-transaction',
      transactionId
    }, undefined, { idempotent: true });
    return result ?? null;
  }

  /**
   * Fold the conversation into a compaction summary thread worker-side — the
   * single Go fold shared by /compact, /handoff, and the proactive
   * auto-compaction trigger. The worker performs the fold on its authoritative
   * doc, summarises it, and merges fold + summary into one undo group. Resolves
   * with the worker's result once the (fast) fold has committed; the summary
   * generates afterward and streams in via the normal doc sync.
   * @param {string} conversationId - Conversation whose worker performs the fold
   * @param {{ threadItemId?: string|null, handoffPromote?: boolean, keepRecent?: boolean, queueIfBusy?: boolean }} [opts]
   *   `threadItemId` names the thread whose history folds; absent, the root's.
   *   `queueIfBusy` queues the fold behind a running turn instead of refusing it
   * @returns {Promise<{ folded: boolean, queued?: boolean, error?: string }>} The
   *   worker's outcome (`folded` false when there was nothing to fold, or the fold
   *   was `queued`)
   */
  async compact(conversationId, { threadItemId = null, handoffPromote = false, keepRecent = false, queueIfBusy = false } = {}) {
    const result = await this.sendWithAck(conversationId, {
      type: 'compact',
      ...(threadItemId ? { threadItemId } : {}),
      handoffPromote,
      keepRecent,
      ...(queueIfBusy ? { queueIfBusy } : {})
    });
    return result ?? { folded: false };
  }

  /**
   * Check if undo is available (reads from Yjs metadata)
   * @param {string} conversationId - Conversation ID
   * @returns {boolean} True if undo is available
   */
  canUndo(conversationId) {
    const conversation = this._session?.conversations.get(conversationId);
    return undoFlag(conversation?.getMetadata('undoState'), 'canUndo');
  }

  /**
   * Check if redo is available (reads from Yjs metadata)
   * @param {string} conversationId - Conversation ID
   * @returns {boolean} True if redo is available
   */
  canRedo(conversationId) {
    const conversation = this._session?.conversations.get(conversationId);
    return undoFlag(conversation?.getMetadata('undoState'), 'canRedo');
  }

  // ============================================================================
  // Undo grouping and persistence barriers
  // ============================================================================

  /**
   * Force the worker to persist its conversation state to disk now, bypassing
   * the SaveDebounceTime debounce, and resolve once the write has completed (the
   * worker acks after saveStateToDisk returns). Rejects when the write failed:
   * the worker's ack carries the error, so a failed save is never taken for one
   * on disk.
   *
   * The worker takes inbound messages serially, so every yjs-sync sent before
   * this one is already applied when it runs — which makes the ack a genuine
   * "it's on disk" barrier, not just "it arrived". Quit teardown uses that to
   * confirm rescued drafts landed before the app terminates; persistence tests
   * use it for a deterministic mutate → save → destroy → reload without sleeping
   * past the 2s debounce, which races the save on slow/contended CI runners.
   * @param {string} conversationId - Conversation ID
   * @param {number} [timeoutMs] - Ack timeout. Defaults to a patient 30s, since
   *   a loaded pool can push the save behind a deep inbound queue and the
   *   per-test hard timeout is the fail-fast bound. Teardown callers pass
   *   something far shorter — they have a native quit waiting on them.
   * @returns {Promise<void>}
   */
  async flushPersistence(conversationId, timeoutMs = 30000) {
    await this.sendWithAck(conversationId, { type: 'flush-persistence' }, timeoutMs, { idempotent: true });
  }

  /**
   * Tell the worker's UndoManager to close its current capture window so the
   * next mutation starts a fresh undo group. Without this, browser-driven
   * mutations issued within the captureTimeout window get merged — undoing
   * then unexpectedly reverses multiple user actions at once.
   * @param {string} conversationId - Conversation ID
   * @returns {void}
   */
  stopUndoCapturing(conversationId) {
    this.sendToWorker(conversationId, { type: 'stop-undo-capturing' });
  }

  /**
   * Open an undo-coalescing bracket: tell the worker to snapshot its undo-stack
   * height now, so every group added until {@link endUndoCoalescing} collapses
   * into one. The marker reaches the worker ahead of the bracketed mutations'
   * yjs-sync frames because both go through {@link sendToWorker}, which keeps
   * one conversation's messages in call order; the snapshot therefore reflects
   * state before the first write whether or not the caller awaits.
   * @param {string} conversationId - Conversation ID
   * @returns {Promise<boolean>} {@link sendToWorker}'s promise: awaiting it
   *   surfaces a worker that never became ready, so the caller can skip the
   *   bracket.
   */
  beginUndoCoalescing(conversationId) {
    return this.sendToWorker(conversationId, { type: 'begin-undo-coalesce' });
  }

  /**
   * Close the undo-coalescing bracket: collapse every undo group added since
   * {@link beginUndoCoalescing} into a single group, so the bracketed operation
   * reverts in one undo. Ack'd so the caller can await the merge completing.
   * @param {string} conversationId - Conversation ID
   * @returns {Promise<boolean>} Resolves when the worker has merged the groups
   */
  async endUndoCoalescing(conversationId) {
    return await this.sendWithAck(conversationId, { type: 'end-undo-coalesce' });
  }

  // ============================================================================
  // Worker lifecycle: the surface ConversationLoader builds on
  // ============================================================================

  /**
   * Wait for a spawned worker to report ready. Rejects at once when there is
   * no entry, when the worker reports an error instead, or once `timeoutMs`
   * passes with nothing arriving towards it — the same silence bound as the
   * spawn's own wait (see {@link WorkerManager#_watchReady}), so a caller
   * queued behind a slow sync is not failed while it is still arriving.
   * @param {string} conversationId - Conversation ID
   * @param {number} [timeoutMs=WORKER_READY_TIMEOUT_MS] - How long nothing may arrive, in milliseconds
   * @returns {Promise<object|null>} Metadata from ready message (null for new conversations)
   */
  async waitForWorkerReady(conversationId, timeoutMs = WORKER_READY_TIMEOUT_MS) {
    const entry = this._workers.get(conversationId);
    if (!entry) {
      throw new Error(`Worker not found: ${conversationId}`);
    }
    if (entry.ready) {
      return entry.metadata || null;  // Already ready
    }

    return new Promise((resolve, reject) => {
      const progress = wsService.receiveProgress;
      const stopWatching = this.watchSilence(conversationId, timeoutMs, (expiry) => {
        reject(new Error(`Worker ${conversationId} not ready: nothing arrived for ${Math.round(expiry.quietMs / 1000)}s ` +
          `of the ${Math.round(expiry.elapsedMs / 1000)}s waited`));
      }, Infinity, () => progress.chunkAt);

      entry.readyCallbacks.push((/** @type {object|null} */ metadata) => {
        stopWatching();
        resolve(metadata || null);
      });
      // A worker that fails its init reports an error and then says nothing.
      // Without this the wait runs to its full timeout, and the user watches a
      // spinner for a minute over a failure the server already described.
      (entry.readyRejectors ??= []).push((/** @type {Error} */ err) => {
        stopWatching();
        reject(err);
      });
    });
  }

  /**
   * Spawn a worker for a conversation: create its entry and send its init. A
   * spawn already in flight for the id is joined, and an existing entry is
   * left alone (see {@link reattach} for re-sending its init).
   * @param {string} conversationId - Conversation ID
   * @param {{loadFromDisk?: boolean, [key: string]: unknown}} serializedConversation - Serialized conversation data
   * @returns {Promise<void>} Resolves once the worker reports ready
   */
  async spawnWorker(conversationId, serializedConversation) {
    // Check if already spawning (lock via in-flight promise)
    if (this._spawning.has(conversationId)) {
      console.warn(`[WorkerManager] Duplicate spawn for ${conversationId} - waiting for in-flight`);
      return await this._spawning.get(conversationId);
    }

    // Check if worker already exists
    if (this._workers.has(conversationId)) {
      console.warn(`[WorkerManager] Worker already exists for ${conversationId} - returning`);
      return;
    }

    // Start spawn (atomic)
    const promise = this._doSpawn(conversationId, serializedConversation);
    this._spawning.set(conversationId, promise);

    try {
      await promise;
    } finally {
      if (this._spawning.get(conversationId) === promise) this._spawning.delete(conversationId);
    }
  }
}

// Singleton instance
const workerManager = new WorkerManager();

export default workerManager;
