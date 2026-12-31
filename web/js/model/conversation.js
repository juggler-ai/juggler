//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import ResponseHandler from '../services/response-handler.js';
import providersCache from '../services/providers-cache.js';
import recentModels from '../services/recent-models.js';
import { DEFAULT_TRUNCATION_BUDGET } from 'juggler/context-item';
import { CHARS_PER_TOKEN } from '../utils/token-estimate.js';
import ConversationDocument from './conversation-document.js';
import slashCommandHandler, { parseInvocation } from '../services/slash-command-handler.js';
import { shellShortcutCommand } from '../services/shell-shortcut.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';
import { isConversationalItemType, itemField, MESSAGE_TYPES } from '../../sdk/lib/message.js';
import MessageThread from './message-thread.js';
import { sameModelConfig } from './model-config.js';
import { plainToYMap, plain, plainRecord, arrayItems, isItemView } from './item-accessor.js';
import { foldStubTarget, isSupersededFold } from './thread-alias.js';
import { settleRunCancelled } from './run-records.js';
import { statusHoldsTurn } from './processing-status.js';
import strategyRegistry from '../registries/strategy-registry.js';
import contextItemRegistry from '../registries/context-item-registry.js';
import { TURN_CANCELLED_NOTICE } from '../utils/constants.js';
import { t, serverText } from '../../sdk/lib/i18n.js';
import { displayConversationName } from './conversation-naming.js';
import { recordTape } from '../utils/event-tape.js';
import { uiPort } from '../services/ui-port.js';
import { openSettings } from '../services/settings-launcher.js';
import { ENGINE_DERIVED_ORIGIN } from '../utils/document-sync-manager.js';
import { bytesToBase64 } from '../utils/base64.js';
import {
  findThreadForArray,
  findParentInArray,
  threadAncestry,
  walkThreads,
  findItemByIdRecursive,
  hasUnsettledToolInTree,
  hasPendingApprovalInTree
} from './thread-navigation.js';
import {
  saveAutoApprovalPermission,
} from './conversation-tool-actions.js';
import { setupYjsObservers } from './conversation-observers.js';
import { HeldSendFlag } from './held-send-flag.js';
import { CONVERSATION_RULES_KEY, CONVERSATION_PATHS_KEY } from './message-thread-permissions.js';
import {
  waitForApproval as orchestrationWaitForApproval,
  continueThread as orchestrationContinueThread,
  retryTruncatedTurn as orchestrationRetryTruncatedTurn,
} from './conversation-orchestration.js';
import { recordUsage } from '../services/guidance/usage-signals.js';

/**
 * The validation-error codes for a send the worker refused before writing the
 * user item (handleSendMessage), so the composer is owed the message back. The
 * other codes end a turn that already holds the message in the transcript;
 * handing it back then would put an already-sent message in the box. Held to
 * the worker by unit:wire-protocol-parity and TestWireParityValidationCodes
 * (web/js-tests/fixtures/wire-protocol.json).
 * @type {ReadonlySet<string>}
 */
const BOUNCING_VALIDATION_CODES = new Set(['no-model']);

/**
 * Item types the transcript never draws a row for (createBubblesForEvent):
 * what the worker writes for the model alone — the per-call meter and other
 * reminders, strategy guidance, meta-tool results, provider continuation state.
 * A delete takes them with the span they stand in, but the person counts rows.
 * @type {ReadonlySet<string>}
 */
const ROWLESS_ITEM_TYPES = new Set([
  MESSAGE_TYPES.SYSTEM_REMINDER,
  MESSAGE_TYPES.GUIDANCE,
  MESSAGE_TYPES.META_TOOL_RESULT,
  MESSAGE_TYPES.PROVIDER_STATE,
]);

/**
 * Doc-metadata key naming the workspace a conversation works in. The Go worker
 * reads the same key and puts it on every LLM request, so the turn's provider
 * is spawned where the conversation's work is (see `worker/workspace_binding.go`).
 */
export const WORKSPACE_ID_KEY = 'workspaceId';

/**
 * Doc-metadata key recording that a conversation's workspace has been chosen
 * and its root-relative seeding has run.
 */
export const INITIALISED_KEY = 'initialised';

/**
 * Doc-metadata key holding the saved document's size in whole megabytes, which
 * the worker records on a save once a conversation is a few megabytes in
 * (`recordDocSize`, `worker/persistence.go`).
 */
export const DOC_SIZE_MB_KEY = 'docSizeMB';

/**
 * Doc-metadata key naming the tree the seeding pass has already been run
 * against — `''` for the project, absent for a conversation that has never been
 * seeded at all. Seeding happens before the binding does, so this is what says
 * whether the pass that would run at the binding has anything left to do.
 */
const SEEDED_FOR_KEY = 'seededFor';

/**
 * Doc-metadata key the server writes on a conversation it imported from
 * another agent's transcript (`worker.BuildImportedConversation`): history
 * that was never seeded here, however long it is.
 */
const IMPORTED_FROM_KEY = 'importedFrom';

/**
 * Doc-metadata key marking a conversation nobody is attending — a headless
 * `juggler run` (see Conversation.setUnattended). The Go worker reads the same
 * key (`worker/unattended.go`).
 */
const UNATTENDED_KEY = 'unattended';

/** Metadata key for a conversation's own default bash timeout (see Conversation.setDefaultShellTimeout). */
const SHELL_TIMEOUT_KEY = 'defaultShellTimeoutMs';

/** Metadata key marking a conversation whose runs skip beforeFinish hooks (see Conversation.skipFinishHooks). */
const NO_FINISH_HOOKS_KEY = 'noFinishHooks';

/**
 * Doc-metadata key holding the skills a conversation is to load with its first
 * message (see {@link Conversation#startSkills}).
 */
const START_SKILLS_KEY = 'startSkills';

/**
 * How long the worker may say nothing while a cancel settles before the wait
 * fails — the engine's liveness window, as for an acked request. A worker
 * that keeps talking is still carrying the cancel out, however slow its core.
 */
const CANCEL_SILENCE_MS = 30000;

/**
 * The share of the model's context window a single tool result may occupy.
 * {@link DEFAULT_TRUNCATION_BUDGET} against a 200k window, so a model of that
 * size is bounded exactly as the flat constant bounded it.
 */
const TOOL_RESULT_WINDOW_FRACTION = 0.0375;

/**
 * Ceiling on a single tool result whatever the window claims. Past this a read
 * is costing more to carry for the rest of the conversation than reading the
 * rest of the file later would cost, and an implausible window figure from a
 * provider cannot turn one result into the whole request.
 */
const MAX_TRUNCATION_BUDGET = 200000;

/**
 * @typedef {import('./session.js').default} Session
 */

/**
 * Model configuration: a concrete (provider, model) pair. Mirrors the worker's
 * ModelRef (cmd/juggler/core/model_ref.go), which always writes both names;
 * an empty one means no model is resolvable.
 * @typedef {object} ModelConfig
 * @property {string} provider - Provider name (e.g., 'anthropic', 'openai', 'google')
 * @property {string} model - Model identifier (e.g., 'claude-sonnet-4-20250514')
 * @property {string} [thinking] - Optional canonical thinking level ('off'|'low'|'medium'|'high'|'max'); absent ⇒ provider default. Inherits atomically with the model down the thread tree.
 * @property {string} [serviceTier] - Optional serving class, by the id the model advertised (e.g. 'priority'); absent ⇒ standard serving.
 */

/**
 * When a held ("Send later") send may go out. The worker queues it at once and
 * fires it itself, at `notBefore` or when the thread's run ends — whether or
 * not any client is connected then.
 * @typedef {object} SendSchedule
 * @property {number} [notBefore] - Epoch ms before which the send waits.
 * @property {'run-end'} [hold] - Wait for the thread's run to end or rest.
 */

/**
 * Conversation - Represents a single conversation thread
 *
 * Each conversation owns its own ResponseHandler to ensure complete
 * isolation between concurrent conversations.
 *
 * ARCHITECTURE:
 * - conversation.items[] is the single source of truth (messages + transaction markers)
 * - Transaction markers are embedded in the list when LLM calls complete
 * - getMessages() and getTransactions() filter items[] to return each type
 * - Streaming and tool execution are managed directly by the Conversation class
 * - ResponseHandler processes tool calls and manages the agentic loop
 * @class
 */

class Conversation {
  /**
   * Its name is not an argument: {@link Conversation#name} reads the session's
   * name cache, which the session seeds (Session.buildConversation).
   * @param {string} id - Unique conversation ID
   * @param {Session} session - Parent session
   * @param {object} services - Required services
   * @param {import('../services/llm-state.js').default} services.llmState
   * @param {import('../services/action-executor.js').default} services.actionExecutor - Action executor for cancellation
   * @param {import('../services/worker-manager.js').default} services.workerManager - The worker transport every command to this conversation's worker goes through
   * @param {object} [options] - Optional configuration
   * @param {boolean} [options.isTransient=false] - If true, conversation won't be persisted to backend
   * @param {string} [options.strategyId] - Strategy ID to use (defaults to 'default')
   * @param {boolean} [options.skipBuiltInContextItems=false] - If true, skip initializing built-in context items (for loaded conversations)
   * @param {'unloaded'|'loading'|'loaded'|'error'} [options.loadState='loaded'] - Initial lazy-load lifecycle state. Stubs created during session bootstrap pass 'unloaded'; freshly-created conversations default to 'loaded'.
   * @param {string} [options.workspaceId] - The tree this conversation is being created to work in. Reported as its binding until the durable one is written — see {@link Conversation#workspaceId}.
   */
  constructor(id, session, services, options = {}) {
    // Identity
    /** @type {string} */
    this.id = id;

    /** @type {Session} */
    this._session = session;

    /** @type {string} */
    this.created = new Date().toISOString();

    /** @type {boolean} - If true, this conversation is not persisted to backend */
    this._isTransient = options.isTransient || false;

    /** @type {'unloaded'|'loading'|'loaded'|'error'} @private - per-client lazy-load state, not Yjs */
    this._loadState = options.loadState || 'loaded';

    /** @type {string} @private - the workspace it was created for, until the doc carries one */
    this._createdForWorkspaceId = typeof options.workspaceId === 'string' ? options.workspaceId : '';

    // Data - all state lives in Yjs document (use getters/setters for access)
    /** @type {ConversationDocument} - Yjs document for main thread (source of truth for conversation state) */
    this._doc = new ConversationDocument(id, 'user:main');

    /** @type {MessageThread} - Root message thread (operates on _doc.root) */
    this._rootMessageThread = new MessageThread(this, this._doc.root, null, options.strategyId);

    /** @type {number|null} - Root model's context window, per client; null while unknown */
    this.contextWindow = null;

    /** @type {Set<string>} @private - Tool-actions with handleNewToolAction in flight */
    this._handlingNewToolAction = new Set();

    /** @type {boolean} - Flag to prevent observers from firing during construction (read by conversation-observers.js) */
    this._initializing = true;

    // Initialize document as client (no UndoManager, sync only)
    // and set up Yjs observers
    this._setupYjsObservers();

    /** @type {HeldSendFlag} @private - Whether a queue holds a held send; read by the tab clock */
    this._heldSendFlag = new HeldSendFlag(this._doc.doc, this._doc.root);

    // LLM call state
    /** @type {number} - Current iteration in agentic loop */
    this._iterationCount = 0;

    // Permission system - controls auto-approval of actions.
    // permissions is a getter that reads from Yjs metadata (no stored field).

    // Services
    /** @type {import('../services/llm-state.js').default} */
    this._llmState = services.llmState;

    /** @type {import('../services/action-executor.js').default} @private */
    this._actionExecutor = services.actionExecutor;

    /** @type {import('../services/worker-manager.js').default} @private */
    this._workerManager = services.workerManager;

    // A batch this document failed to take is fetched again from the worker;
    // one that cannot be is the user's to know about, since what this tab shows
    // then differs from the conversation it stands for.
    this._doc.setSyncRecovery({
      requestResync: (vector) => this._requestResync(vector),
      onLost: () => this.showWarning(t('This conversation stopped receiving updates and may be out of date. Reload the window to bring it up to date.'), 0)
    });

    // Each conversation owns its own ResponseHandler so streaming state
    // can't bleed across conversations.

    /** @type {ResponseHandler} */
    this._responseHandler = new ResponseHandler({
      conversation: this
    });

    // State change listeners for event-based approval waiting
    // Transient (not persisted) - used to wake up waitForApproval() callers
    /** @type {Set<() => void>} @private */
    this._stateChangeListeners = new Set();

    // Yjs observers for automatic event emission (stored for cleanup)
    // The observers and their guards are installed by conversation-observers.js,
    // the extract that owns them.
    /** @type {((events: Array<import('yjs').YEvent<import('yjs').AbstractType<unknown>>>, transaction: import('yjs').Transaction) => void)|null} */
    this._yjsItemsObserver = null;
    /** @type {((event: import('yjs').YMapEvent<unknown>) => void)|null} */
    this._yjsMetadataObserver = null;

    /** @type {boolean} - Guard flag to prevent recursive observer calls */
    this._inItemsObserver = false;

    /** @type {number} - When the items observer last ran, for the trace's inter-tick gap (0 = never) */
    this._lastObserverTickTs = 0;

    // Initialize built-in context items (system prompt)
    // Skip for loaded conversations - items come from worker Yjs sync
    if (!options.skipBuiltInContextItems) {
      this._initBuiltInContextItems();
    }

    // Mark initialization as complete - observers can now fire
    this._initializing = false;
  }

  // ========================================================================
  // YJS OBSERVERS AND SYNCHRONIZATION
  // ========================================================================
  // Observer wiring lives in conversation-observers.js. The factory below
  // installs items + metadata observers on c._doc and returns a cleanup
  // function. The class stores the returned cleanup as _yjsCleanup.

  _setupYjsObservers() {
    this._yjsCleanup = setupYjsObservers(this);
  }


  /**
   * Save auto-approval permission for a 'yes-always' response.
   * @param {import('../../sdk/lib/message.js').ToolActionMessage} ymap - The tool-action Y.Map
   * @param {import('./message-thread.js').default} messageThread
   */
  _saveAutoApprovalPermission(ymap, messageThread) {
    saveAutoApprovalPermission(this, ymap, messageThread);
  }



  // ── Thread Navigation (thin wrappers around thread-navigation.js) ──

  /**
   * Resolve which MessageThread contains a given Y.Map item.
   * @param {unknown} ymap - The Y.Map item
   * @returns {MessageThread} The matching message thread
   */
  _resolveMessageThreadForMap(ymap) {
    const parent = ymap && typeof ymap === 'object' && 'parent' in ymap ? ymap.parent : undefined;
    return parent ? this._resolveMessageThreadForArray(parent) : this._rootMessageThread;
  }

  /**
   * Resolve which MessageThread owns the given Y.Array.
   * @param {unknown} yarray - The Y.Array that fired the event
   * @returns {MessageThread} The matching message thread
   */
  _resolveMessageThreadForArray(yarray) {
    const rootArr = this._doc.root.get('items');
    if (yarray === rootArr) return this._rootMessageThread;
    const found = findThreadForArray(rootArr, yarray);
    if (found) return new MessageThread(this, found, found.get('itemId') ?? null);
    return this._rootMessageThread;
  }

  /**
   * Find the parent thread's Y.Map for a given threadItemId.
   * @param {string} threadItemId - Thread item ID
   * @returns {import('./item-accessor.js').ItemView|null|undefined} The parent thread Y.Map, null if at root, undefined if not found
   */
  findParentContainer(threadItemId) {
    return findParentInArray(this._rootMessageThread.yarray, threadItemId);
  }

  /**
   * Get all MessageThread instances: root + nested threads.
   * @returns {MessageThread[]} All message threads
   */
  getAllMessageThreads() {
    /** @type {MessageThread[]} */
    const threads = [this._rootMessageThread];
    this._forEachThreadContext(thread => threads.push(thread));
    return threads;
  }

  /**
   * Walk all thread contexts, calling callback for each.
   * @param {(thread: MessageThread) => void} callback
   * @private
   */
  _forEachThreadContext(callback) {
    walkThreads(this._rootMessageThread.items, (threadYMap) => {
      callback(new MessageThread(this, threadYMap, threadYMap.get('itemId') ?? null));
    });
  }

  /**
   * Find an item by itemId across the entire thread tree.
   * @param {string} id - Item ID to find
   * @returns {import('./item-accessor.js').ItemView|null} Y.Map or null
   */
  findItemById(id) {
    return findItemByIdRecursive(this._rootMessageThread.items, id);
  }

  /**
   * Resolve the MessageThread for a given threadItemId.
   * @param {string|null|undefined} threadItemId - Thread item ID, or null/undefined for root
   * @returns {MessageThread} The matching message thread
   */
  resolveMessageThread(threadItemId) {
    if (!threadItemId) {
      return this._rootMessageThread;
    }
    const threadItem = this.findItemById(threadItemId);
    if (threadItem && threadItem.get('type') === 'thread') {
      return new MessageThread(this, threadItem, threadItemId);
    }
    throw new Error(`[BUG] Thread item not found: ${threadItemId}`);
  }

  /**
   * Find the MessageThread that contains a tool-action with the given toolUseId.
   * Searches root items, then thread items.
   * @param {string} toolUseId
   * @returns {MessageThread|null} The MessageThread containing the tool-action, or null
   */
  findMessageThreadForToolUse(toolUseId) {
    // Check root items
    for (const item of this._rootMessageThread.items) {
      if (item.get('type') === 'tool-action' && item.get('toolUseId') === toolUseId) {
        return this._rootMessageThread;
      }
    }
    // Search all threads recursively
    /** @type {MessageThread|null} */
    let found = null;
    this._forEachThreadContext(thread => {
      if (found) return;
      for (const item of thread.items) {
        if (item.get('type') === 'tool-action' && item.get('toolUseId') === toolUseId) {
          found = thread;
          return;
        }
      }
    });
    return found;
  }

  /**
   * Whether this conversation has any content. A conversation has content
   * once any item has been stamped with a transactionId (i.e. at least one
   * LLM round-trip has run).
   * @returns {boolean} True if conversation has at least one stamped item
   */
  hasContent() {
    for (const item of this._rootMessageThread.items) {
      if (item.get?.('transactionId')) return true;
    }
    return false;
  }

  /**
   * Whether this conversation has a first root user message the auto-namer can
   * derive a conversation title from. Mirrors the worker's `firstRootUserMessageText`:
   * the first root-level user item, non-empty once its text is trimmed. False
   * for a freshly created tab with no messages yet (or an image-only first
   * message), so callers can hide the "auto-name now" control when it would be
   * a no-op.
   * @returns {boolean} True if there is a non-empty first user message.
   */
  hasAutoNameSource() {
    for (const item of this._rootMessageThread.items) {
      if (item.get?.('type') === 'user') {
        return (item.get?.('content') || '').trim() !== '';
      }
    }
    return false;
  }

  /**
   * Whether the root items Y.Array exists in this client's document yet. The
   * worker creates it and it arrives over sync, so a caller that must not race
   * that (see ConversationLoader#_waitForItemsArray) waits on this rather than
   * reaching into the document.
   * @returns {boolean} True once the root items array is present.
   */
  get hasRootItemsArray() {
    return !!this._doc?.root?.get('items');
  }

  /**
   * Wait for the worker's root items array to arrive — {@link whenDocument}
   * asking {@link hasRootItemsArray}.
   * @param {number} timeoutMs - How long to wait before giving up.
   * @returns {Promise<boolean>} True once the array is present, false at the deadline.
   */
  whenItemsArray(timeoutMs) {
    return this.whenDocument(() => this.hasRootItemsArray, timeoutMs);
  }

  /**
   * Wait until `ready()` holds of this conversation's document.
   *
   * For state the worker pushes over sync that a caller must not act before:
   * updates already sitting in the batch are applied first, then `ready` is
   * asked again after every transaction on the document — a synced batch, a
   * local write, a change nested anywhere — so the wait ends in the task the
   * state lands in. `ready` must be cheap and must not write to the document.
   * @param {() => boolean} ready - The question, asked of the current document.
   * @param {number} timeoutMs - How long to wait before giving up.
   * @returns {Promise<boolean>} True once `ready()` held, or its answer at the deadline.
   */
  whenDocument(ready, timeoutMs) {
    this.flushPendingSyncs();
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (/** @type {boolean} */ answer) => {
        clearTimeout(timer);
        off();
        resolve(answer);
      };
      const off = this.onDocumentChange(() => { if (ready()) finish(true); });
      const timer = setTimeout(() => finish(ready()), timeoutMs);
    });
  }

  /**
   * Hear every change to this conversation's document: called after each
   * transaction — a synced batch from the worker or a local write, anywhere in
   * the document. For a caller re-asking a question the document answers
   * (busy? present?) rather than reading a particular key; a conversation with
   * no document yet never calls it.
   * @param {() => void} listener - Called with no arguments, synchronously after the transaction.
   * @returns {() => void} Unsubscribe
   */
  onDocumentChange(listener) {
    const ydoc = this._doc?.doc;
    if (!ydoc) return () => {};
    const handler = () => listener();
    ydoc.on('afterTransaction', handler);
    return () => ydoc.off('afterTransaction', handler);
  }

  /**
   * Read-only accessor for the root items array.
   * Used for rendering bootstrap (e.g., connection-manager on reconnect).
   * @returns {MessageThread['items']} Root items array
   */
  get rootItems() {
    return this._rootMessageThread.items;
  }

  /**
   * Human-readable conversation name. Derived from the session registry's
   * name cache, which mirrors the on-disk folder name shipped by
   * GET /api/session.
   * @returns {string} Current display name, or '' if not yet known.
   */
  get name() {
    return this._session ? this._session.getConversationName(this.id) : '';
  }

  /**
   * The current model config, read from Yjs metadata via the root message thread.
   * @returns {ModelConfig|null} The model config object
   */
  get modelConfig() {
    return this._rootMessageThread.modelConfig;
  }

  /**
   * The root MessageThread for this conversation.
   * @returns {import('./message-thread.js').default} The root message thread
   */
  get rootMessageThread() {
    return this._rootMessageThread;
  }

  /**
   * Whether this conversation is parked on a tool approval anywhere in its tree.
   *
   * This is the subtraction that turns the published status into a useful notion
   * of "busy". The worker keeps publishing `processing_tools` for the whole time
   * the user deliberates over an approval, so a status check alone reports a
   * parked conversation as busy indefinitely — it executes nothing and can sit
   * there for as long as the user likes. The server's own activity signal
   * (GET /api/health/active) subtracts exactly this case; callers that must
   * agree with it read this rather than re-deriving it.
   *
   * The whole tree is searched, so an approval parked deep inside a sub-thread
   * still counts.
   * @returns {boolean} True while a tool-action anywhere below is awaiting approval
   */
  isAwaitingApproval() {
    return hasPendingApprovalInTree(this.rootMessageThread?.items);
  }

  /**
   * Whether any thread of this conversation holds a held send ("Send later")
   * in its queue — what the tab's clock shows. Cheap to ask on every render:
   * see {@link HeldSendFlag}.
   * @returns {boolean} True while a held send waits anywhere in the tree.
   */
  get hasHeldSend() {
    return this._heldSendFlag.value;
  }

  /**
   * Ask the worker to act on one queued user message, by its item id:
   * `release-queued` (Send now) drops the hold its send carries, and
   * `remove-queued` takes the send off the queue together with the context
   * items queued for it. The worker resolves the send, so every client's
   * action means the same thing.
   * @param {'release-queued'|'remove-queued'} type - The action.
   * @param {string|null} threadItemId - The thread whose queue holds it; null for the root.
   * @param {string} itemId - The queued user message.
   * @returns {Promise<boolean>} Whether the transport took the request.
   */
  queuedAction(type, threadItemId, itemId) {
    return this._workerManager.sendToWorker(this.id, { type, threadItemId: threadItemId || undefined, itemId });
  }

  /**
   * Get config data needed to initialize a worker. The model is the only piece
   * of conversation state init carries: strategy, permission rules and allowed
   * paths all live in the Yjs doc and reach the worker by sync, so sending them
   * here would only be a second, ignored copy of them.
   * @returns {{modelConfig: ModelConfig|null}} Worker init data
   */
  getWorkerInitData() {
    return {
      modelConfig: this._rootMessageThread.modelConfig || null
    };
  }

  /**
   * Restore metadata from worker-loaded conversation.
   *
   * IMPORTANT: do NOT write modelConfig back to Yjs here. The worker just
   * loaded its doc from disk and is broadcasting that state via yjs-sync;
   * by the time the loader's loadExisting calls this, the local doc already has the
   * worker's modelConfig (flushPendingUpdates was just called). Writing it
   * again produces a redundant Yjs update that RACES against concurrent
   * writers: a viewer auto-loading the conversation would write its stale
   * modelConfig back over a `set-model` another viewer makes at the same
   * moment, leaving the wrong modelConfig in the document. yjs-sync
   * delivers the authoritative value; no JS-side write needed.
   *
   * The same holds for the strategy, and more strongly: the ready message
   * carries the metadata the worker had when it answered, which a document
   * already holding a later switch has overtaken. So its `currentStrategyId`
   * is not installed over the document's; the root only brings its instance
   * into step with the document (MessageThread#syncStrategy).
   * @param {{modelConfig?: unknown, currentStrategyId?: string}} _metadata
   */
  restoreWorkerMetadata(_metadata) {
    this._rootMessageThread.syncStrategy();
  }

  /**
   * Run a user-driven delete with full orchestration: cancels pending
   * approvals, stops any live turn, seals the undo group around the delete, and
   * announces a span removal so the column footer can offer an undo.
   *
   * Every user-facing multi-item delete goes through here, so the announcement
   * cannot be forgotten by a new call site.
   *
   * Synchronous: a live turn is stopped (`stopProcessing`, which cancels the
   * running tool actions with it) but not waited for, so the delete goes ahead
   * while the cancel is still on its way to the worker. A caller that must not
   * delete under a live turn settles it first — the panel delete controls ask
   * and await `cancelAndSettle()` before calling in. Neither the stop nor the
   * delete asks the user; that is the caller's business.
   * The count is of the rows the person removed: items the transcript draws
   * no row for (ROWLESS_ITEM_TYPES) go with the span but are not counted, so
   * the Undo offer names what was seen to go.
   * @param {import('./message-thread.js').default} messageThread
   * @param {() => number} deleteFn - Performs the delete
   * @returns {number} How many rows were deleted
   * @private
   */
  _deleteWithCleanup(messageThread, deleteFn) {
    messageThread.cancelPendingApprovals();

    if (this._llmState &&
            this._llmState.isConversationProcessing(this.id)) {
      this.stopProcessing('items deleted');
    }

    const rowIds = new Set(messageThread.items
      .filter(item => !ROWLESS_ITEM_TYPES.has(String(item.get('type') ?? '')) && !isSupersededFold(item))
      .map(item => item.get('itemId')));

    // Seal the undo group on both sides. The worker's UndoManager merges
    // whatever lands inside its capture window, so without this the delete can
    // share a group with an unrelated neighbouring edit — and an Undo offer
    // that silently reverses one of those too is worse than no offer at all.
    this._workerManager.stopUndoCapturing(this.id);
    deleteFn();
    this._workerManager.stopUndoCapturing(this.id);

    for (const item of messageThread.items) rowIds.delete(item.get('itemId'));
    const removed = rowIds.size;

    // Every delete that took something out is offered back, one item included:
    // rewinding to a last message that never got its reply removes exactly
    // one, and a rewind with no confirmation reads as one that did nothing.
    if (removed > 0) {
      this._session?.events?.notify('conversation:items-removed', {
        conversation: this,
        messageThread,
        removed,
      });
    }
    return removed;
  }

  /**
   * Delete items from fromIndex to end (inclusive) with full cleanup.
   * @param {import('./message-thread.js').default} messageThread
   * @param {number} fromIndex
   * @returns {number} How many rows were deleted (_deleteWithCleanup)
   */
  deleteRangeWithCleanup(messageThread, fromIndex) {
    return this._deleteWithCleanup(messageThread, () => messageThread.deleteRange(fromIndex));
  }

  /**
   * Cut a freshly forked copy at its fork point in the root thread. A fork at a
   * user message drops that message and everything after it, since the message
   * goes back to the composer to be edited and sent again. A fork at a reply
   * keeps the reply and drops only what follows it, so the next message carries
   * on from it. The tool calls a reply went on to make come after it, so they go:
   * each call is one item holding both the call and its result, so no call is
   * ever left without its answer.
   * @param {string} itemId - The message the fork was taken at
   * @returns {boolean} Whether the root thread holds that message
   */
  cutAtForkPoint(itemId) {
    const root = this._rootMessageThread;
    const index = root.findIndexByItemId(itemId);
    if (index < 0) return false;
    const from = root.items[index].get('type') === 'user' ? index : index + 1;
    this.deleteRangeWithCleanup(root, from);
    return true;
  }

  /**
   * Delete every user-deletable item after index (exclusive) with full cleanup.
   * @param {import('./message-thread.js').default} messageThread
   * @param {number} index
   * @returns {number} How many rows were deleted (_deleteWithCleanup)
   */
  deleteAfterWithCleanup(messageThread, index) {
    return this._deleteWithCleanup(messageThread, () => messageThread.deleteAfter(index));
  }

  /**
   * Delete every user-deletable item before index (exclusive) with full cleanup.
   * @param {import('./message-thread.js').default} messageThread
   * @param {number} index
   * @returns {number} How many rows were deleted (_deleteWithCleanup)
   */
  deleteUpToWithCleanup(messageThread, index) {
    return this._deleteWithCleanup(messageThread, () => messageThread.deleteUpTo(index));
  }

  /**
   * Cancel all pending approvals across root and all threads.
   */
  cancelAllPendingApprovals() {
    // Cancel in root and all threads recursively
    this._rootMessageThread.cancelPendingApprovals();
    this._forEachThreadContext(thread => thread.cancelPendingApprovals());
  }


  // =========================================================================
  // Strategy/LLM Orchestration — delegates to ./conversation-orchestration.js
  // =========================================================================

  /**
   * @param {import('./message-thread.js').default} mt
   * @param {string} toolUseId
   * @returns {Promise<string>} 'yes', 'no', 'yes-always', or 'cancel'
   */
  async waitForApproval(mt, toolUseId) { return orchestrationWaitForApproval(this, mt, toolUseId); }

  /**
   * @param {import('./message-thread.js').default} mt
   * @param {(() => void)} [beforeContinue] - Run only if the continue goes ahead.
   * @returns {Promise<boolean>} True when a continuation was dispatched
   */
  async continueThread(mt, beforeContinue) { return orchestrationContinueThread(this, mt, beforeContinue); }

  /**
   * @param {import('./message-thread.js').default} mt
   * @param {string} noticeId - The truncation notice's item id
   * @returns {Promise<boolean>} True when the retry was sent
   */
  async retryTruncatedTurn(mt, noticeId) { return orchestrationRetryTruncatedTurn(this, mt, noticeId); }

  /** @private */
  _initBuiltInContextItems() {
    this._rootMessageThread.initBuiltInContextItems();
  }

  /**
   * Whether ANY of this conversation's threads is currently processing.
   *
   * The conversation-wide question: is there work here at all. Several threads
   * can be running at once — a parent and its read-only children — so a caller
   * deciding what to do about ONE thread (send to it, continue it, offer it a
   * button) must ask isThreadProcessing instead, or a busy sibling refuses work
   * the worker would have taken.
   * @returns {boolean} Whether the conversation is currently processing
   */
  get isProcessing() {
    return this._llmState.isConversationProcessing(this.id);
  }

  /**
   * Whether ONE thread is currently being driven.
   * @param {string|null} [threadItemId] - Thread item id (null/omitted = root)
   * @returns {boolean} True while that thread has a run in flight
   */
  isThreadProcessing(threadItemId) {
    return this._llmState.isThreadProcessing(this.id, threadItemId ?? null);
  }

  // ========================================================================
  // BASIC GETTERS AND STATE ACCESS
  // ========================================================================

  /**
   * Get parent session
   * @returns {Session} Parent session instance
   */
  get session() {
    return this._session;
  }

  /**
   * Whether this conversation is a local scratch copy that is never persisted
   * to the backend (and so never appears in the saved conversation order).
   * @returns {boolean} True for a transient conversation.
   */
  get isTransient() {
    return this._isTransient;
  }

  /**
   * Lazy-load lifecycle state (per-client view state, not Yjs).
   * @returns {'unloaded'|'loading'|'loaded'|'error'} Current state in the lazy-load FSM
   */
  get loadState() {
    return this._loadState;
  }

  /**
   * Current worker processing state from the Yjs doc metadata.
   * Includes `activity` ('' | 'calling_llm' | 'awaiting_llm'), `status`, and the
   * Pause projection — `politeStops` (one entry per paused thread, each
   * reporting whether it has `landed`) and its conversation-wide `politePending`
   * alias, the server-authoritative source for the "Pausing…" and "Paused" cues
   * across reloads.
   * Read-only — the worker is the sole writer.
   * @returns {{activity?: string, status?: string, [key: string]: unknown} | undefined} Plain object snapshot of the worker's processingState, or undefined when nothing has been written yet
   */
  get processingState() {
    if (!this._doc) return undefined;
    const raw = this._doc.metadata.get('processingState');
    if (!raw) return undefined;
    return /** @type {{activity?: string, status?: string, [key: string]: unknown}|undefined} */ (plainRecord(raw));
  }

  /**
   * Monotonic count of worker turns that have completed (reached idle). The
   * worker bumps it atomically on every idle transition (see
   * cmd/juggler/worker/worker.go sendStatus), so it is a durable fence that
   * survives Yjs sync batching: even when a fast turn's busy→idle window
   * coalesces into a single broadcast, this value still advances. Observe
   * *this* to detect "a turn happened" — never the transient `status` edge,
   * which can be batched away entirely.
   * @returns {number} Completed-turn count (0 before the worker first idles)
   */
  get completedTurns() {
    return Number(this._doc?.metadata.get('completedTurns')) || 0;
  }

  /**
   * Character budget for a single tool result's LLM-facing output. Items read
   * it through `ContextItem#truncationBudget()` / `truncateForLLM()` rather
   * than reaching in here, so the conversation stays the one place the budget
   * can grow a policy (per-model window, per-turn call count).
   *
   * The budget is a share of the model's own window, floored at the default so
   * a small or unreported window behaves as it always has. One result may take
   * {@link TOOL_RESULT_WINDOW_FRACTION} of the window, which is what 30k chars
   * is to the 200k window the constant was chosen against — held steady, a
   * model with room to spare reads a large file in one call instead of paging
   * through it, and a turn's worth of reads still cannot crowd out the
   * conversation.
   * @returns {number} Maximum characters of tool output to hand the LLM
   */
  get truncationBudget() {
    const window = Number(this.contextWindow);
    if (!Number.isFinite(window) || window <= 0) return DEFAULT_TRUNCATION_BUDGET;
    const scaled = Math.round(window * CHARS_PER_TOKEN * TOOL_RESULT_WINDOW_FRACTION);
    return Math.min(MAX_TRUNCATION_BUDGET, Math.max(DEFAULT_TRUNCATION_BUDGET, scaled));
  }

  /**
   * Transition the lazy-load lifecycle and notify the session so listeners
   * (tab bar, conversation panel) can re-render. No-op when the state is
   * unchanged.
   * @param {'unloaded'|'loading'|'loaded'|'error'} state
   */
  setLoadState(state) {
    if (this._loadState === state) return;
    this._loadState = state;
    this._session?.events?.notify('conversation:loadstate-changed', {
      conversationId: this.id,
      loadState: state
    });
  }

  /**
   * Start the status observer that turns worker processing-state frames into
   * LLM status. Called by the tab that shows this conversation.
   *
   * The conversation holds no reference to that tab: the view keeps the lookup
   * (`ConversationBar#getTabElement`). The tab hands its own columns the
   * conversation, paints status from its own subscription to
   * {@link onStatusChange}, scrolls on `conversation:turn-requested`, and
   * answers the conversation's other requests of its view
   * (`composer:*-requested`, `conversation:thread-open-requested`,
   * `conversation:warning-requested`) in its visible composer.
   */
  startStatusObserver() {
    this._llmState.registerConversation(this);
  }

  /**
   * Ask for the box showing `threadId` to be emptied, on the session feed as
   * `composer:clear-requested`. The tab showing this conversation answers, and
   * only when its visible box is bound to that thread, so a send to a hidden
   * thread leaves the visible column's draft alone. Given
   * `onlyIfText`, it also answers only when the box holds exactly that text.
   * @param {string|null} threadId - The thread the send went to (null for root).
   * @param {string} [onlyIfText] - Clear only a box holding this text (compared trimmed).
   * @private
   */
  _requestComposerClear(threadId, onlyIfText) {
    this._session?.events.notify('composer:clear-requested', { conversationId: this.id, threadId, onlyIfText });
  }

  /**
   * The thread-item id a send is targeting (null for root), taking the
   * MessageThread when given and falling back to the explicit id.
   * @param {import('./message-thread.js').MessageThread|null|undefined} messageThread
   * @param {string|null} threadItemId
   * @returns {string|null} The targeted thread-item id, or null for root.
   * @private
   */
  _targetThreadId(messageThread, threadItemId) {
    return (messageThread?.threadItemId ?? threadItemId) ?? null;
  }

  // ========== APPROVAL MANAGEMENT ==========

  /**
   * Enable auto-approve mode for headless testing.
   * When enabled, all approval requests are immediately granted.
   * @param {boolean} enabled - Whether to auto-approve all actions
   */
  setAutoApprove(enabled) {
    this._autoApprove = enabled;
  }

  /**
   * Mark this conversation as having nobody to answer it — a headless run
   * (`juggler run`). It is then not offered the tools only a person can
   * resolve (services/thread-tool-inventory.js), and a call that would wait for
   * a person is refused rather than parked (model/conversation-tool-actions.js),
   * so the model hears no and carries on instead of the run ending on a wait
   * nobody will answer. The worker reads the same marker
   * (cmd/juggler/worker/unattended.go, metaUnattended) to go on past a turn
   * its output limit cut off, where a person would have said "continue".
   *
   * It is doc metadata rather than a field on this object, so the worker can
   * see it and a reload of the conversation mid-run keeps it.
   * @param {boolean} enabled - Whether nobody is attending this conversation
   */
  setUnattended(enabled) {
    this.setMetadata(UNATTENDED_KEY, !!enabled);
  }

  /**
   * End this conversation's runs without asking any beforeFinish hook. For an
   * agent run, whose caller limits how many model responses it may take. The
   * worker reads the marker (cmd/juggler/worker/unattended.go, metaNoFinishHooks).
   */
  skipFinishHooks() {
    this.setMetadata(NO_FINISH_HOOKS_KEY, true);
  }

  /** @returns {boolean} Whether nobody is attending this conversation (see setUnattended) */
  get unattended() {
    return this.getMetadata(UNATTENDED_KEY) === true;
  }

  /**
   * Give this conversation its own default timeout for a foreground bash
   * command the model names none for (`juggler run --shell-timeout`). Doc
   * metadata, so sub-threads and a reload mid-run see it.
   * @param {number} ms - The default, in milliseconds
   */
  setDefaultShellTimeout(ms) {
    this.setMetadata(SHELL_TIMEOUT_KEY, ms);
  }

  /** @returns {number|null} This conversation's own default bash timeout in ms, or null for the tool's (see setDefaultShellTimeout) */
  get defaultShellTimeoutMs() {
    const ms = this.getMetadata(SHELL_TIMEOUT_KEY);
    return typeof ms === 'number' && ms > 0 ? ms : null;
  }

  /**
   * The skills this conversation loads with its first message: its
   * workspace's start skills, recorded when it was created
   * (`conversation-seeder.js`). {@link sendMessage} adds them to the first
   * send the worker takes, and they are forgotten once it has. Doc metadata,
   * so a reload before that send keeps them, and whichever client sends first
   * loads them.
   * @returns {string[]} The skill names, empty once loaded
   */
  get startSkills() {
    const names = this.getMetadata(START_SKILLS_KEY);
    return Array.isArray(names) ? names.filter((n) => typeof n === 'string' && n) : [];
  }

  /**
   * Set the skills this conversation loads with its first message (see
   * {@link startSkills}); an empty list forgets them.
   * @param {string[]} names - Skill names
   */
  setStartSkills(names) {
    this.setMetadata(START_SKILLS_KEY, Array.isArray(names) && names.length ? [...names] : null);
  }

  // ========== APPROVAL MANAGEMENT ==========

  /**
   * @returns {Promise<void>} Resolves on next state change
   *     */
  _waitForStateChange() {
    return new Promise(resolve => {
      /** @type {() => void} */
      const listener = () => {
        this._stateChangeListeners.delete(listener);
        resolve();
      };
      this._stateChangeListeners.add(listener);
    });
  }

  _emitStateChange() {
    for (const listener of this._stateChangeListeners) {
      listener();
    }
  }

  /**
   * Re-run a tool action. Resets it locally and re-evaluates immediately.
   * Also tells the worker (for batchCompleteSignal reset if strategy loop is active).
   *
   * A re-run means "go again from here", which a live turn contradicts: the
   * worker cannot queue the re-run's LLM call behind one already in flight, so
   * the tool would re-run under a reply that never reads its new result. Any
   * live turn is stopped and settled first (cancelAndSettle tells the user), and
   * the re-run then drives an LLM call of its own.
   * @param {string} toolUseId - The tool use to re-run
   */
  async retryToolApproval(toolUseId) {
    await this.cancelAndSettle('tool re-run');

    // Tools whose result IS the user's input (e.g. AskUserQuestion) must be
    // re-asked on re-run, not silently replayed with the stored answer. Ask
    // the owning plugin which behaviour applies.
    const ActionClass = this._toolActionClass(toolUseId);
    if (ActionClass?.rerunRequiresReprompt?.()) {
      // Re-ask path: worker resets to 'pending' and clears result +
      // approvalResponse so the approval/question UI re-renders. The user's
      // fresh answer then drives execution exactly like a first-time ask.
      this._workerManager.retryToolApproval(this.id, toolUseId);
      return;
    }
    // Re-run path: worker clears the result (the "has been run" flag) and
    // sets state='approved'. The document change triggers the observer which
    // re-evaluates and re-executes the tool.
    this._workerManager.retryToolAction(this.id, toolUseId);
  }

  /**
   * Resolve the context-item plugin class that owns a tool-action. Public
   * accessor for UI (e.g. the properties panel gating the Re-run control on
   * {@link ContextItem.isRerunnable}). Delegates to {@link _toolActionClass}.
   * @param {string} toolUseId
   * @returns {typeof import('juggler/context-item').default|undefined} The plugin class, or undefined if not found
   */
  toolActionClass(toolUseId) {
    return this._toolActionClass(toolUseId);
  }

  /**
   * Resolve the context-item plugin class that owns a tool-action, searching
   * all threads (the tool-action may live in a sub-thread).
   * @param {string} toolUseId
   * @returns {typeof import('juggler/context-item').default|undefined} The plugin class, or undefined if not found
   * @private
   */
  _toolActionClass(toolUseId) {
    for (const thread of this.getAllMessageThreads()) {
      const toolAction = thread.getToolAction(toolUseId);
      if (toolAction) {
        return contextItemRegistry.getByToolName(toolAction.get('toolName') ?? '');
      }
    }
    return undefined;
  }

  // ========================================================================
  // Undo/Redo (Yjs CRDT operations)
  // ========================================================================

  /**
   * Undo the last operation in the conversation
   * @returns {Promise<boolean>} True if undo was successful
   */
  async undo() {
    if (!this._workerManager.isWorkerReady(this.id)) {
      return false;
    }
    const result = await this._workerManager.undo(this.id);
    // Flush any pending Yjs updates so state is current after undo
    this._doc.flushPendingUpdates();
    return result;
  }

  /**
   * Apply every sync update that has arrived but is still sitting in the
   * document's batch timer, so the caller reads the freshest doc.
   *
   * The escape hatch for code that must act on state the worker pushed ahead of
   * a command through the same ordered mailbox: applySyncUpdate batches behind a
   * timer, so without this the item the command refers to may have arrived and
   * not yet been applied.
   * @returns {void}
   */
  flushPendingSyncs() {
    this._doc?.flushPendingUpdates?.();
  }

  /**
   * Redo the last undone operation
   * @returns {Promise<boolean>} True if redo was successful
   */
  async redo() {
    if (!this._workerManager.isWorkerReady(this.id)) {
      return false;
    }
    const result = await this._workerManager.redo(this.id);
    // Flush any pending Yjs updates so state is current after redo
    this._doc.flushPendingUpdates();
    return result;
  }

  /**
   * Check if undo is available - Query worker for undo state
   * @returns {boolean} True if can undo
   */
  canUndo() {
    // Query worker manager for cached undo state
    // Worker is the source of truth for undo (main thread has no UndoManager)
    return this._workerManager.canUndo(this.id);
  }

  /**
   * Check if redo is available - Query worker for redo state
   * @returns {boolean} True if can redo
   */
  canRedo() {
    // Query worker manager for cached redo state
    // Worker is the source of truth for undo (main thread has no UndoManager)
    return this._workerManager.canRedo(this.id);
  }

  // ========================================================================
  // Message Editing (Pure Yjs CRDT operations)
  // ========================================================================

  /**
   * Get response handler
   * @returns {ResponseHandler} Response handler instance
   */
  get responseHandler() {
    return this._responseHandler;
  }

  // =========================================================================
  // Metadata Observation API (delegates to _doc)
  // =========================================================================

  /**
   * Observe metadata changes on the conversation document
   * @param {(event: import('yjs').YMapEvent<unknown>, transaction: import('yjs').Transaction) => void} callback
   */
  observeMetadata(callback) {
    this._doc.observeMetadata(callback);
  }

  /**
   * Stop observing metadata changes
   * @param {(event: import('yjs').YMapEvent<unknown>, transaction: import('yjs').Transaction) => void} callback
   */
  unobserveMetadata(callback) {
    this._doc.unobserveMetadata(callback);
  }

  /**
   * Get a metadata value by key
   * @param {string} key
   * @returns {unknown} The metadata value
   */
  getMetadata(key) {
    return this._doc.metadata.get(key);
  }

  /**
   * Set a metadata value. Authored under the conversation's authorId.
   * @param {string} key
   * @param {unknown} value
   */
  setMetadata(key, value) {
    this._doc.setMetadata(key, value);
  }

  /**
   * Get all metadata entries as an iterator
   * @returns {IterableIterator<[string, unknown]>} Metadata entries
   */
  getMetadataEntries() {
    return this._doc.metadata.entries();
  }

  /**
   * The workspace this conversation works in — where its tools run and where
   * its provider is spawned. `''` is the project itself, which is what every
   * conversation meant before workspaces existed.
   *
   * It lives in doc metadata, so it rides a clone (the server copies doc.yjs
   * whole) and sits outside the UndoManager's `items` scope — no undo can take
   * a conversation's workspace away from it mid-turn.
   *
   * Until that metadata is written, a conversation created for a workspace
   * answers with the workspace it was created for. The write happens once the
   * worker has spawned, and a conversation is in the session's map — and so in
   * the tab bar, which groups the strip by this very answer — several renders
   * before that. Without the fallback those renders draw a new tab flat in the
   * strip and its box a member short, and the tab then jumps into the box a
   * moment later. So placing a conversation and binding it have to be one
   * transaction, and the doc write is the slower half of it.
   * @returns {string} The bound workspace id, or '' for the project.
   */
  get workspaceId() {
    const id = this.getMetadata(WORKSPACE_ID_KEY);
    if (typeof id === 'string') return id;
    return this._createdForWorkspaceId;
  }

  /**
   * Bind this conversation to a workspace. Written once, when the conversation
   * is initialised — see {@link Session#initialiseConversation}, which is the
   * only thing that should call this.
   * @param {string} id - The workspace id, or '' for the project.
   */
  set workspaceId(id) {
    this.setMetadata(WORKSPACE_ID_KEY, typeof id === 'string' ? id : '');
  }

  /**
   * The directory this conversation works in, resolved from its binding against
   * the session's workspace table.
   *
   * `null` means the binding cannot be honoured — the workspace is still being
   * built, was closed, has lost its root, or the session has never heard of it.
   * That is not the same as the project, and must never be treated as it:
   * running in the project root because a binding went stale edits the wrong
   * tree and looks exactly like working. See {@link Session#workspaceRoot},
   * which refuses the same four ways the server does.
   * @returns {string|null} The root to work in, or null if the binding is unusable.
   */
  get workspaceRoot() {
    return this.session.workspaceRoot(this.workspaceId);
  }

  /**
   * Whether a provider spawned as a subprocess would run in the right place for
   * this conversation. See {@link Session#workspaceHostsLocalProviders}: it is
   * the model picker's question, asked of where this conversation works.
   * @returns {boolean} True when a CLI provider can serve this conversation.
   */
  get workspaceHostsLocalProviders() {
    return this.session.workspaceHostsLocalProviders(this.workspaceId);
  }

  /**
   * Whether this conversation has been initialised: its workspace chosen and
   * its root-relative seeds run.
   *
   * An explicit flag rather than an inference from the document, because both
   * tempting inferences are wrong. An EMPTY system-prompt item is the most
   * common fully-initialised state (the default preset writes nothing), and an
   * ABSENT one is what `worker-manager.js`'s merge-race guard exists to treat
   * as a fault — if absence became legal, that guard could no longer tell a
   * conversation waiting to be seeded from one that lost its system prompt.
   * @returns {boolean} True once the conversation has been initialised.
   */
  get initialised() {
    return this.getMetadata(INITIALISED_KEY) === true;
  }

  /**
   * @param {boolean} value - True once the seeds have run.
   */
  set initialised(value) {
    this.setMetadata(INITIALISED_KEY, value === true);
  }

  /**
   * Whether this conversation has yet to be recorded as initialised, which is
   * what the root-relative passes wait for.
   *
   * Not merely the absence of {@link initialised}, because that absence is also
   * what every conversation written before the flag existed looks like. Those
   * have history behind them and a binding that resolves to the project, which
   * is where they have always worked — the choice was made, and the only thing
   * left to do about it is {@link ensureInitialised} recording that it was. A
   * conversation with something in it is never asked this.
   * @returns {boolean} True while the conversation still has to choose.
   */
  get awaitingSetup() {
    if (this.initialised) return false;
    return !this._hasConversationalHistory();
  }

  /**
   * The tree this conversation's seeds were built for, or null if they never
   * have been.
   *
   * Distinct from {@link initialised}, and deliberately so: the seeds are built
   * for whichever tree is on offer, which is a question answered long before the
   * conversation commits to working anywhere. When the two agree at binding
   * time, the pass has already run against the right tree and must not run
   * again — re-running it would resurrect seeds the user deleted while looking
   * at them.
   * @returns {string|null} A workspace id, `''` for the project, or null.
   */
  get seededFor() {
    const value = this.getMetadata(SEEDED_FOR_KEY);
    return typeof value === 'string' ? value : null;
  }

  /**
   * @param {string|null} value - The tree just seeded for, or null to forget.
   */
  set seededFor(value) {
    this.setMetadata(SEEDED_FOR_KEY, typeof value === 'string' ? value : null);
  }

  /**
   * The tree this conversation works in, or — before it is bound to anything —
   * the one it is about to.
   *
   * The binding is the answer for every conversation that has one, and the only
   * answer anything durable may use. An unbound conversation is a different
   * case: it is showing the context its first turn would carry, built out of the
   * tree currently on offer, and a reader of those items that resolved them
   * against the project instead would show the right filenames holding the wrong
   * bytes.
   * @returns {string} A workspace id, or '' for the project.
   */
  get workingWorkspaceId() {
    if (this.initialised) return this.workspaceId;
    // An uninitialised conversation is one written before the flag existed. Its
    // seeds, if it has any, were built for whatever it was seeded against; its
    // binding is the answer for everything else.
    return this.seededFor ?? this.workspaceId;
  }

  /**
   * Where {@link workingWorkspaceId} lands on disk, with the same null-means-
   * refuse contract as {@link workspaceRoot}.
   * @returns {string|null} The root, or null if it cannot be honoured.
   */
  get workingWorkspaceRoot() {
    const id = this.workingWorkspaceId;
    return id === this.workspaceId ? this.workspaceRoot : (this.session?.workspaceRoot?.(id) ?? null);
  }

  /**
   * Initialise this conversation if it has not been already: the commit hop
   * every path that puts content into a conversation takes first, so the
   * seeding runs against the workspace the conversation is going to work in
   * rather than whichever one it was created next to.
   *
   * Idempotent and safe to race — an already-initialised conversation returns
   * immediately, and concurrent callers share the one in-flight pass.
   * @returns {Promise<void>}
   */
  async ensureInitialised() {
    if (this.initialised) return;

    // A conversation with history behind it was initialised long before the
    // flag existed — every conversation already on disk is in exactly this
    // state, and seeding one again would resurrect the items its user had
    // deleted and clear the undo history behind their work. Record what is
    // already true instead, so it is only ever asked once. An imported
    // conversation is the exception: its history was written by another agent,
    // and this project's standing context has never been seeded into it.
    if (this._hasConversationalHistory() && !this.getMetadata(IMPORTED_FROM_KEY)) {
      this.initialised = true;
      return;
    }

    // Everything else is a conversation from before the flag with nothing in it
    // yet. It works where it is bound, which it has been since it was created.
    await this.session?.initialiseConversation?.(this);
  }

  /**
   * Whether anything has actually been said in this conversation. Counted with
   * `isConversationalItemType` rather than by item count: a conversation is
   * never empty in the document — standing context items are seeded into it —
   * and the mention reads a send makes are context items too, so counting those
   * would make a first message look like history.
   * @returns {boolean} True when the conversation holds real history.
   * @private
   */
  _hasConversationalHistory() {
    const items = this.rootMessageThread?.items || [];
    for (const item of items) {
      if (isConversationalItemType(item?.get?.('type'))) return true;
    }
    return false;
  }

  /**
   * Run a Yjs mutation atomically under the conversation's authorId. The
   * sanctioned entry point for any code outside this class that needs to
   * modify the Yjs document — do not reach through `_doc.doc.transact`.
   * @param {() => void} txFn
   */
  atomicUpdate(txFn) {
    this._doc.doc.transact(txFn, this._doc.authorId);
  }

  /**
   * Run a Yjs mutation atomically, tagged as engine-derived rather than
   * authored. Use this — never `atomicUpdate` — for writes that are pure
   * derivations of state the engine just observed (stamping `executor`,
   * `approvalOptions`, `displayData`, `reviewStatus`, the APPROVED→RUNNING
   * claim). The worker's UndoManager skips this origin, so undoing the
   * originating item pops the item itself instead of peeling off a derivation
   * the engine would immediately recompute.
   * @param {() => void} txFn
   */
  engineDerivedUpdate(txFn) {
    this._doc.doc.transact(txFn, ENGINE_DERIVED_ORIGIN);
  }

  /** @returns {string} The authorId this conversation tags its writes with. */
  get authorId() {
    return this._doc.authorId;
  }

  // =========================================================================
  // Thread Transaction API
  // =========================================================================

  /**
   * Stop a single thread's subtree — the one primitive behind every "stop a
   * thread" affordance (parent tile button, an in-thread footer Stop): worker
   * truth first, then settle the run.
   *
   * Crucially, the worker-cancel SCOPE equals the settle TARGET. We preempt the
   * single conversation worker only when this thread's subtree is what it is
   * actually driving — the live processing column is this thread or one of its
   * descendants, or a tool-action in the subtree is awaiting approval
   * (`_threadOwnsActiveWork`). A dormant/queued thread owns no in-flight work,
   * so stopping it must NOT kill whatever unrelated thread the worker is running
   * — we just settle its run. (Today only one thread runs at a time; this
   * scoping is also what makes the model correct once threads run in parallel.)
   *
   * When we do preempt: cancelAllPendingApprovals() rejects any browser-side
   * approval dialogs in the subtree, then cancelAndSettle() cancels the in-flight
   * turn (the worker cancels its tools, writing state='cancelled') and waits for
   * the worker to go idle, so a live tool can no longer keep the subtree "busy".
   * The worker settles the run it was driving on its way out, so the settle here
   * only bites for a thread it never started — one spawned and left queued,
   * whose caller would otherwise wait forever. The thread itself stays perfectly
   * able to run again.
   * @param {unknown} threadYMap - The Yjs Y.Map for the thread item
   * @returns {Promise<void>}
   */
  async cancelThread(threadYMap) {
    await this.interruptThread(threadYMap);
    this.atomicUpdate(() => {
      settleRunCancelled(threadYMap, () => this._nextItemId());
    });
  }

  /**
   * Interrupt a thread's in-flight work and leave its run OPEN: cancel any
   * pending approvals in its subtree and preempt the worker turn it owns, but
   * record no outcome. The thread reads as still working, so its column keeps
   * the composer and the user can carry on with it.
   *
   * This is the "stop from the thread's own vantage" action: Escape while
   * focused in the sub-thread, and the sub-thread's footer Stop, both route
   * here. Settling the run as cancelled — which is what a parked caller reads
   * to stop waiting — happens only when the thread is stopped from its PARENT's
   * vantage: `cancelThread` (the parent tile's Stop) or `settleOpenSubThreads`
   * (a root/parent Escape).
   * @param {unknown} threadYMap - The thread Y.Map.
   * @returns {Promise<void>}
   */
  async interruptThread(threadYMap) {
    if (this._threadOwnsActiveWork(threadYMap)) {
      this.cancelAllPendingApprovals();
      await this.cancelAndSettle('thread interrupt');
    }
  }

  /**
   * Settle every sub-thread's open run as cancelled. This is the settling half
   * of a root/parent-vantage stop (Escape while focused on the root, the root
   * footer Stop): the caller has already preempted the worker turn; this marks
   * the runs as no longer in flight, which is what a parked parent reads to stop
   * waiting. A run that already settled is left as it is, and no summary is
   * written. Threads at every nesting depth are walked.
   * @returns {void}
   */
  settleOpenSubThreads() {
    /** @type {import('./item-accessor.js').ItemView[]} */
    const open = [];
    walkThreads(this._rootMessageThread.items, (threadYMap) => {
      open.push(threadYMap);
    });
    if (open.length === 0) return;
    this.atomicUpdate(() => {
      for (const t of open) settleRunCancelled(t, () => this._nextItemId());
    });
  }

  /**
   * Whether the conversation worker's current activity belongs to this thread's
   * subtree — i.e. stopping this thread should preempt the worker rather than
   * only settle its run. True when (a) a tool-action anywhere in the subtree is
   * awaiting approval, or (b) a running thread is this thread itself or one of
   * its descendants. False for a dormant/queued thread while unrelated siblings
   * run: that thread owns no in-flight work.
   *
   * Every running thread is considered, not just the one the top-level
   * projection names — a parent and its read-only children run together, and a
   * subtree with any of them in it owns work worth preempting.
   * @param {unknown} threadYMap - The thread Y.Map.
   * @returns {boolean} True if the worker is driving this subtree.
   * @private
   */
  _threadOwnsActiveWork(threadYMap) {
    if (!isItemView(threadYMap)) return false;
    const items = threadYMap.get('items');
    if (hasPendingApprovalInTree(items)) return true;
    const own = threadYMap.get('itemId');
    for (const liveId of Object.keys(this._llmState?.getLiveThreadMessages(this.id) || {})) {
      if (!liveId) continue; // the root thread is nobody's descendant
      if (liveId === own) return true;
      if (items && findItemByIdRecursive(items.toArray(), liveId)) return true;
    }
    return false;
  }

  /**
   * Interrupt the sub-thread the conversation's projected run names, if any.
   *
   * ONE thread, because the caller is a keypress: this is the fallback for a
   * bare Escape, where nobody has said which column they meant. The held
   * status thread (`llmState.getStatusThreadId`) sticks to a thread while it
   * runs, so parallel siblings streaming together do not retarget it mid-press;
   * with several live it can differ between windows, and the user can press
   * again, or use a column's own Stop, to reach the others.
   * When it points at a sub-thread, that thread is INTERRUPTED
   * (`interruptThread`): the worker turn is preempted but the thread stays
   * open, so its column keeps the composer and the user can keep interacting
   * with it.
   *
   * Must be called BEFORE any llmState.stop()/idle write, since those clear the
   * status threadId. Returns false (caller falls back to the root-turn cancel)
   * when the projected run is the root or nothing is processing.
   * @returns {Promise<boolean>} True if a sub-thread was interrupted.
   */
  async cancelActiveTurn() {
    const activeThreadId = this._llmState?.getStatusThreadId(this.id) ?? null;
    if (!activeThreadId) return false;
    const threadItem = this.findItemById(activeThreadId);
    if (!threadItem || threadItem.get?.('type') !== 'thread') return false;
    await this.interruptThread(threadItem);
    return true;
  }

  // =========================================================================
  // Move / copy items primitive
  // =========================================================================
  //
  // The single shape every relocation uses: snapshot via toJSON → rebuild via
  // plainToYMap → insert at destination → (move only) delete from source. The
  // shape /compact already used, generalised so compact, expand-in-place,
  // promote-to-tab and the Move/Copy picker are all thin callers.

  /**
   * Deep-clone a toJSON snapshot, minting a fresh itemId for the node and
   * every descendant so a copy collides with nothing. Uses `minter` (a
   * conversation's _nextItemId) so cross-doc copies live in the dest id space.
   * @param {unknown} snapshot - Plain object/array/primitive from toJSON.
   * @param {() => string} minter - Fresh-id generator.
   * @returns {unknown} Re-id'd deep clone.
   * @private
   */
  _remintItemIds(snapshot, minter) {
    if (Array.isArray(snapshot)) {
      return snapshot.map(s => this._remintItemIds(s, minter));
    }
    if (snapshot && typeof snapshot === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(snapshot)) {
        out[k] = this._remintItemIds(v, minter);
      }
      if (Object.prototype.hasOwnProperty.call(out, 'itemId')) {
        out.itemId = minter();
      }
      return out;
    }
    return snapshot;
  }

  /**
   * Normalise indices: dedupe, drop out-of-range, sort ascending.
   * @param {number[]} indices
   * @param {number} length
   * @returns {number[]} Cleaned, ascending index list.
   * @private
   */
  _normalizeIndices(indices, length) {
    return [...new Set(indices)]
      .filter(i => Number.isInteger(i) && i >= 0 && i < length)
      .sort((a, b) => a - b);
  }

  /**
   * Move items at `indices` from `source` into `dest` at `position`.
   *
   * Same-doc → ONE atomic, undoable transaction (insert + delete together).
   * Cross-doc is NOT one transaction (undo can't cross docs) and is handled by
   * the promote-to-tab path (step 9); this method throws on a cross-doc call so
   * callers don't silently get a non-atomic move.
   * @param {import('./message-thread.js').default} source - Source message thread.
   * @param {number[]} indices - Indices in source to move.
   * @param {import('./message-thread.js').default} dest - Destination message thread.
   * @param {number} [position] - Insert index in dest (defaults to end).
   * @returns {number} Count of items moved.
   */
  moveItems(source, indices, dest, position) {
    const sorted = this._normalizeIndices(indices, source.length);
    if (!sorted.length) return 0;
    if (source.conversation._doc.doc !== dest.conversation._doc.doc) {
      throw new Error('moveItems: cross-doc moves are not atomic — use the promote-to-tab path');
    }
    const snapshots = sorted.map(i => source.items[i].toJSON());
    const insertPos = position ?? dest.length;
    const sameContainer = source.container === dest.container;
    this.atomicUpdate(() => {
      // Delete from source first (descending) so indices stay valid.
      for (let k = sorted.length - 1; k >= 0; k--) source.deleteAt(/** @type {number} */ (sorted[k]));
      // When moving within one container, deletions before the insert point
      // shift it left.
      let pos = insertPos;
      if (sameContainer) {
        pos -= sorted.filter(i => i < insertPos).length;
      }
      const ymaps = snapshots.map(s => plainToYMap(s));
      const arr = dest.ensureYarray();
      arr.insert(Math.max(0, Math.min(pos, arr.length)), ymaps);
    });
    return sorted.length;
  }

  /**
   * Copy items at `indices` from `source` into `dest` at `position`, minting
   * fresh itemIds for every copied node. Same-doc → one atomic transaction.
   * @param {import('./message-thread.js').default} source - Source message thread.
   * @param {number[]} indices - Indices in source to copy.
   * @param {import('./message-thread.js').default} dest - Destination message thread.
   * @param {number} [position] - Insert index in dest (defaults to end).
   * @returns {number} Count of items copied.
   */
  copyItems(source, indices, dest, position) {
    const sorted = this._normalizeIndices(indices, source.length);
    if (!sorted.length) return 0;
    if (source.conversation._doc.doc !== dest.conversation._doc.doc) {
      throw new Error('copyItems: cross-doc copies are not atomic — use the promote-to-tab path');
    }
    const minter = () => dest.conversation._nextItemId();
    const snapshots = sorted.map(i => this._remintItemIds(source.items[i].toJSON(), minter));
    const insertPos = position ?? dest.length;
    this.atomicUpdate(() => {
      const ymaps = snapshots.map(s => plainToYMap(s));
      const arr = dest.ensureYarray();
      arr.insert(Math.max(0, Math.min(insertPos, arr.length)), ymaps);
    });
    return sorted.length;
  }

  /**
   * Expand a thread in place: splice its items back into the parent at the
   * thread's index and drop the tile. The inverse of folding a selection into
   * a sub-thread (compact / move-into-thread). Same-doc → ONE atomic, fully
   * undoable transaction.
   *
   * Refuses to expand a thread with live/unsettled work in its subtree (mirror
   * of compact's skip of un-resulted threads) so we never strand a running
   * tool at the parent level. Refuses a fold whose result is the model's own
   * note (`handedOff`) too: Undo is what reverses one, since expanding would drop
   * the note it reads from and splice back a call that says its context was
   * replaced. Refuses a superseded fold, which the live fold that superseded it
   * stands for: expanding it would leave that fold's stub naming nothing.
   *
   * A fold that superseded earlier ones nests a stub for each (`foldRef`). Its
   * fold stands beside this one, superseded, with its transcript, so expanding
   * drops the stub and makes that fold live again where it stands, in the same
   * transaction: a stub spliced up would be a second copy of a summary whose
   * original is hidden, pointing at a fold that no longer supersedes it.
   * @param {string} threadItemId - The thread to expand.
   * @returns {boolean} True if expanded.
   */
  expandThread(threadItemId) {
    const threadYMap = this.findItemById(threadItemId);
    if (!threadYMap || threadYMap.get?.('type') !== 'thread') return false;
    if (threadYMap.get('handedOff') === true) return false;
    if (isSupersededFold(threadYMap)) return false;
    if (hasUnsettledToolInTree(threadYMap.get('items'))) return false;

    const parentContainer = this.findParentContainer(threadItemId);
    const parentThread = parentContainer
      ? new MessageThread(this, parentContainer, parentContainer.get('itemId') ?? null)
      : this._rootMessageThread;
    const idx = parentThread.findIndexByItemId(threadItemId);
    if (idx < 0) return false;

    // Flatten the thread's items into the parent. Drop the thread's own
    // SYSTEM_1 placeholder: every container (root or a parent thread) already
    // owns exactly one, so carrying the child's up would duplicate it. Only the
    // placeholder is stripped; every other item moves up unchanged.
    const nested = threadYMap.get('items');
    /** @type {import('yjs').Map<unknown>[]} */
    const revived = [];
    const snapshots = arrayItems(nested).flatMap(it => {
      const target = foldStubTarget(it, [parentThread.items]);
      if (target) {
        if (target.get('superseded') === threadItemId) revived.push(target);
        return [];
      }
      const snapshot = plainRecord(it);
      return snapshot && !(snapshot.itemId === 'SYSTEM_1' || snapshot.type === 'system-prompt') ? [snapshot] : [];
    });

    // Nothing to splice means this would be a delete wearing expand's name: the
    // tile goes and nothing takes its place, so whatever the tile itself
    // carried — a compaction fold's summary is the case that bites — is gone
    // with no route back. Expand only ever trades a tile for its contents.
    if (!snapshots.length) return false;

    this.atomicUpdate(() => {
      for (const fold of revived) fold.delete('superseded');
      parentThread.deleteAt(idx);
      const ymaps = snapshots.map(s => plainToYMap(s));
      parentThread.ensureYarray().insert(idx, ymaps);
    });
    return true;
  }

  /**
   * Prepare item snapshots for insertion into a new conversation root. Root-only
   * system-prompt placeholders are omitted because the destination root already
   * owns its SYSTEM_1; every remaining item gets fresh IDs in the destination
   * conversation's id space.
   * @param {unknown[]} items - Source Y.Map items.
   * @param {Conversation} destConversation - Destination conversation.
   * @returns {unknown[]} Plain snapshots ready for plainToYMap.
   * @private
   */
  _snapshotsForNewRoot(items, destConversation) {
    return items.flatMap(it => {
      const snapshot = plainRecord(it);
      return this._isRootTopLevelItem(snapshot)
        ? [this._remintItemIds(snapshot, () => destConversation._nextItemId())]
        : [];
    });
  }

  /**
   * Whether a plain item snapshot may live at the TOP LEVEL of a conversation
   * root. The `SYSTEM_1` / `system-prompt` placeholder is the one thread-specific
   * item that must be dropped when flattening a sub-thread into a new root: the
   * destination root seeds its own, so a copied one would duplicate the system
   * prompt.
   * @param {Record<string, unknown>|undefined} plain - Plain snapshot from a Y.Map's toJSON().
   * @returns {boolean} True if the item belongs at a conversation root top level.
   * @private
   */
  _isRootTopLevelItem(plain) {
    if (!plain) return false;
    if (plain.itemId === 'SYSTEM_1' || plain.type === 'system-prompt') return false;
    return true;
  }

  /**
   * Give a conversation started from one of this conversation's threads the
   * settings that thread works under:
   *   - the thread's effective model config, thinking level and service tier
   *     included;
   *   - its system prompt as it stands, edits included;
   *   - this conversation's own permission rules and allowed paths, the
   *     file-editing toggle among them. Project-scoped ones belong to the
   *     project, so the new conversation has them already.
   *
   * The strategy is not written here: it goes to `createConversation` as
   * `strategyId` (the thread's `getEffectiveStrategyId()`), which seeds a
   * conversation for the strategy it starts on — its instruction files
   * included. This runs after that seeding, so what it copies wins over the
   * defaults.
   *
   * With `model: false` the model is left as the new conversation was seeded
   * (the default model for new conversations).
   * @param {Conversation} destConversation - The new conversation.
   * @param {import('./message-thread.js').default} sourceThread - The thread it was started from.
   * @param {{model?: boolean}} [opts] - Whether to copy the model (default true).
   * @returns {void}
   */
  copySettingsTo(destConversation, sourceThread, { model = true } = {}) {
    const destRoot = destConversation.rootMessageThread;
    // Written whole, not through setModelConfig, which skips a config naming
    // the same model — and with it a different thinking level.
    const modelConfig = model ? sourceThread.modelConfig : null;
    if (modelConfig) destRoot.modelConfig = { ...modelConfig };
    const convRules = this.getMetadata(CONVERSATION_RULES_KEY);
    const convPaths = this.getMetadata(CONVERSATION_PATHS_KEY);
    if (convRules !== undefined) {
      destConversation.setMetadata(CONVERSATION_RULES_KEY, plain(convRules));
    }
    if (convPaths !== undefined) {
      destConversation.setMetadata(CONVERSATION_PATHS_KEY, plain(convPaths));
    }
    const sourcePrompt = (sourceThread.contextItems || []).find(item => item.type === 'system-prompt');
    const destPrompt = (destRoot.contextItems || []).find(item => item.type === 'system-prompt');
    if (sourcePrompt && destPrompt) {
      destRoot.updateContextItem(destPrompt.id, { data: { ...plainRecord(sourcePrompt.data) } });
    }
  }

  /**
   * Copy arbitrary items into a new top-level conversation tab. Cross-doc copies
   * are necessarily two-document operations; the new conversation gets fresh itemIds and
   * root-owned context, and the source document is unchanged.
   * @param {import('./message-thread.js').default} source - Source message thread.
   * @param {number[]} indices - Source indices to copy.
   * @param {{activate?: boolean, name?: string}} [options]
   * @returns {Promise<string|null>} New conversation ID, or null when nothing copied.
   */
  async copyItemsToNewTab(source, indices, options = {}) {
    const sorted = this._normalizeIndices(indices, source.length);
    if (!sorted.length || !this.session?.createConversation) return null;
    const sourceItems = sorted.map(i => source.items[i]);
    const hasCopyableItem = sourceItems.some(it => this._isRootTopLevelItem(plainRecord(it)));
    if (!hasCopyableItem) return null;

    const newId = await this.session.createConversation(options.name || 'Copied items', {
      activate: !!options.activate,
      origin: 'copy-items',
      // The copied items are about the tree this conversation works in, so the
      // tab they land in works there too.
      workspaceId: this.workspaceId,
      strategyId: source.getEffectiveStrategyId()
    });
    const newConv = this.session.getConversation(newId);
    if (!newConv) return null;
    const snapshots = this._snapshotsForNewRoot(sourceItems, newConv);

    newConv.atomicUpdate(() => {
      const arr = newConv.rootMessageThread.ensureYarray();
      arr.insert(arr.length, snapshots.map(s => plainToYMap(s)));
    });

    this.copySettingsTo(newConv, source);
    if (options.activate) this.session.switchConversation?.(newId);
    return newId;
  }

  /**
   * Move arbitrary items into a new top-level conversation tab. This is an
   * explicit two-step cross-doc move: copy into the new doc, then delete from
   * the source doc. Undo cannot cross the document boundary.
   * @param {import('./message-thread.js').default} source - Source message thread.
   * @param {number[]} indices - Source indices to move.
   * @param {{activate?: boolean, name?: string}} [options]
   * @returns {Promise<string|null>} New conversation ID, or null when not moved.
   */
  async moveItemsToNewTab(source, indices, options = {}) {
    const sorted = this._normalizeIndices(indices, source.length);
    if (!sorted.length) return null;
    const newId = await this.copyItemsToNewTab(source, sorted, options);
    if (!newId) return null;
    source.transact(() => source.removeItemsAt(sorted));
    return newId;
  }

  /**
   * Promote a sub-thread into a new top-level conversation tab.
   *
   * Cross-document undo cannot be atomic, so this is intentionally a COPY-style
   * promote: the original thread remains in place and the new conversation receives fresh
   * itemIds. UX can offer a separate "remove original" action later, but this
   * primitive never pretends that a cross-doc move is undoable.
   *
   * State carry-over policy:
   *   - Items: copied into the new root, fresh itemIds recursively. Every thread
   *     is isolated and carries everything it needs in its own items.
   *   - SYSTEM_1: new conversation owns its root context; promoted SYSTEM_1
   *     placeholders are dropped, and the thread's system prompt is copied into
   *     the new root's own.
   *   - Settings: the thread's strategy, effective model config and the
   *     conversation-scoped permissions ({@link copySettingsTo}).
   * @param {string} threadItemId - Thread item ID to promote.
   * @param {{activate?: boolean, name?: string}} [options]
   * @returns {Promise<string|null>} New conversation ID, or null if not promoted.
   */
  async promoteThreadToNewTab(threadItemId, options = {}) {
    const threadYMap = this.findItemById(threadItemId);
    if (!threadYMap || threadYMap.get?.('type') !== 'thread') return null;
    if (hasUnsettledToolInTree(threadYMap.get('items'))) return null;
    if (!this.session?.createConversation) return null;

    const sourceThread = this.resolveMessageThread(threadItemId);
    const nested = threadYMap.get('items');
    const sourceItems = nested?.toArray?.() || [];
    // Every thread is isolated and carries its own history, so the promoted
    // items are exactly the thread's own items.
    const promotedItems = sourceItems;
    const hasCopyableItem = promotedItems.some((/** @type {unknown} */ it) => this._isRootTopLevelItem(plainRecord(it)));
    if (!hasCopyableItem) return null;

    const goal = threadYMap.get('goal') || 'Promoted thread';
    const newId = await this.session.createConversation(options.name || goal, {
      activate: !!options.activate,
      origin: 'promote-thread',
      // A promoted thread carries on the work it was already doing, in the
      // tree it was already doing it in.
      workspaceId: this.workspaceId,
      strategyId: sourceThread?.getEffectiveStrategyId()
    });
    const newConv = this.session.getConversation(newId);
    if (!newConv) return null;

    const snapshots = this._snapshotsForNewRoot(promotedItems, newConv);

    newConv.atomicUpdate(() => {
      const root = newConv.rootMessageThread;
      const arr = root.ensureYarray();
      arr.insert(arr.length, snapshots.map(s => plainToYMap(s)));
    });

    if (sourceThread) this.copySettingsTo(newConv, sourceThread);

    if (options.activate) this.session.switchConversation?.(newId);
    return newId;
  }

  // =========================================================================
  // Status Message API (delegates to _llmState)
  // =========================================================================

  /**
   * The shared LLM state service, for callers that need this conversation's
   * live turn status — the status message and its thread, throughput, live
   * input usage, "is it processing". Read-only: everything that CHANGES the
   * status goes through the conversation's own methods, so a view can't start
   * or stop a turn behind the model's back.
   * @returns {import('../services/llm-state.js').default} The LLM state service.
   */
  get llmState() {
    return this._llmState;
  }

  /**
   * Subscribe to status changes for THIS conversation. The callback takes no
   * argument — the conversation is the one you subscribed to — and fires after
   * every start/stop/reset/updateStatus tick, including the per-usage-chunk
   * ticks a streaming turn emits. Query {@link llmState} for the new state.
   * @param {() => void} fn - Called on each status change for this conversation.
   * @returns {() => void} Unsubscribe function.
   */
  onStatusChange(fn) {
    if (typeof this._llmState?.addStatusObserver !== 'function') return () => {};
    return this._llmState.addStatusObserver((/** @type {string} */ id) => {
      if (id === this.id) fn();
    });
  }

  /**
   * Set a custom status message for this conversation
   * @param {string} statusText
   */
  setStatusMessage(statusText) {
    this._llmState.updateStatus(this.id, 'custom', { message: statusText });
  }



  // ========================================================================
  // MESSAGE SENDING AND LLM INTERACTION
  // ========================================================================

  /**
   * Send a message in this conversation
   * @param {string} userMessage - User's message content
   * @param {string|null} [threadItemId] - Thread item ID if sending from a thread column
   * @param {import('./message-thread.js').MessageThread} [messageThread] - Column-scoped message thread
   * @param {{preemptProcessing?: boolean, consumeComposer?: boolean, interpretCommands?: boolean, attachments?: Array<{id:string,mime:string,filename:string,bytes:number,width:number,height:number}>, skills?: string[], schedule?: SendSchedule, shellCommand?: string, slashCommand?: {name: string, args?: string}, reviewNotes?: string[]}} [options] -
   *   When `preemptProcessing` is set, an in-flight turn is cancelled-and-settled
   *   (worker truth) before this message is delivered, instead of the message
   *   being silently dropped by the "already processing" guard. A visible notice
   *   is shown if a live turn was actually cancelled. `attachments` carries
   *   content-addressed asset references (uploaded images) to store on the user
   *   item.
   *
   *   The two `false` options are for a message the user never typed into a box —
   *   a review submitted from a Pinboard, and anything else generated whole.
   *   `consumeComposer: false` says this send has no claim on the composer: its
   *   text, draft and pasted blobs belong to a message that has
   *   not been sent, so the box is not cleared, the history the up-arrow walks is
   *   not added to, and a later validation failure restores nothing over it.
   *   `interpretCommands: false` says the text is a message whatever it starts
   *   with, so generated text that happens to begin with `/` is sent rather than
   *   run.
   *
   *   `slashCommand` names the slash command whose expanded prompt
   *   `userMessage` is; the worker records it on the user item it writes.
   *
   *   `shellCommand` is a command the user typed as `! cmd`: the worker posts
   *   it as an approved bash call and starts no turn for it.
   *
   *   `schedule` holds the send ("Send later"): the worker queues it at once,
   *   even on an idle thread, and fires it itself. It takes the queueing path —
   *   never refused as busy, never dismissing a pending approval — and asks for
   *   no turn now. A held slash command is held as the send running it would
   *   make (a user-defined `send`-mode command's expanded prompt, `/shell`'s
   *   command line), or refused with the reason it can't be
   *   (SlashCommandHandler.resolveScheduled).
   *
   *   `reviewNotes` are the ids of the thread's notes on code that the message
   *   carries (the composer wrote them into it). They leave the thread's review
   *   draft at the moment the box is cleared, so a send refused before that
   *   keeps them, and a note written while the send was on its way is kept.
   * @returns {Promise<string|null>} null when the message was delivered (or a
   *   slash command was handled); otherwise a short reason describing which
   *   guard dropped it. The drop is silent for users (the UI guard normally
   *   catches it first); the test harness checks the reason so a dropped
   *   message fails the test at the send, not as a downstream fence timeout.
   */
  async sendMessage(userMessage, threadItemId = null, messageThread, options = {}) {
    const consumeComposer = options.consumeComposer !== false;
    const schedule = options.schedule;
    let interpretCommands = options.interpretCommands !== false;
    // What goes to the worker.
    let outgoingMessage = userMessage;
    let shellCommand = options.shellCommand;
    let slashCommand = options.slashCommand ?? null;
    // The command a held send resolved from, reported as a use of it once the
    // send commits: it is held rather than run, so the handler never sees it.
    let heldCommandId = '';
    // `! cmd` is how `/shell cmd` is typed: from here on it is that command, so
    // both spellings run, schedule and report alike. `typed` is still what the
    // box holds, and is what up-arrow history keeps.
    const typed = userMessage;
    if (interpretCommands) {
      const shortcut = shellShortcutCommand(userMessage);
      if (shortcut !== null) userMessage = `/shell ${shortcut}`;
    }

    // A command runs here and now, and the worker that fires a held send can
    // only deliver a message (or a user shell command, which it runs itself).
    // So a held send that reads as a command is held as the send running it
    // would make, and is not run; one that would do anything else is refused,
    // saying why, its text left in the box.
    if (schedule && interpretCommands && /^\/[a-zA-Z]/.test(userMessage)) {
      const held = await slashCommandHandler.resolveScheduled(userMessage);
      if ('refusal' in held) {
        this.showWarning(held.refusal, 8000);
        return 'slash command scheduled';
      }
      outgoingMessage = held.text;
      if (held.shellCommand) shellCommand = held.shellCommand;
      if (held.slashCommand) slashCommand = held.slashCommand;
      heldCommandId = held.slashCommand?.name ?? (held.shellCommand ? 'shell' : '');
      interpretCommands = false;
    }

    // Check for slash commands first (these work even when processing)
    if (interpretCommands && userMessage.startsWith('/')) {
      // Clear the box BEFORE running the command, not after. A command like
      // /handoff clones the conversation part-way through execute(), and the
      // clone is taken from the source's persisted draft — so if the command
      // text is still sitting in the box when the snapshot happens, it
      // reappears prefilled in the new conversation's input. Clearing first
      // means the clone captures an empty draft. Gated on the same pattern
      // slashCommandHandler.execute() treats as handled (`/foo`, not a bare
      // "/" or "/123"), so genuinely-unhandled input still falls through to a
      // normal send and survives a validation failure in the box. Guarded so a
      // command run for a hidden thread doesn't wipe the visible column's
      // in-progress draft. (A command that sets a draft — 'draft' run mode's
      // setDraft side effect — runs after this, so it isn't clobbered.)
      //
      // Only clear when the box's current text IS this command — i.e. the user
      // typed `/foo` and submitted it, so the box holds exactly what we're about
      // to consume. When the command was invoked another way (picked from the
      // slash/commands menu or a programmatic send) the box instead holds an
      // unrelated in-progress draft; clearInput() would destroy it
      // non-undoably (setText('') wipes the native undo stack), so leave it be.
      // The request is answered synchronously, so the box is judged as it
      // stands before the command can change the active column.
      //
      // A command that doesn't exist is refused before the box is touched, so a
      // typo is left there to correct rather than retyped from scratch.
      if (/^\/[a-zA-Z]/.test(userMessage)) {
        await slashCommandHandler.init();
        const { name: commandName } = parseInvocation(userMessage);
        if (!slashCommandHandler.hasCommand(commandName)) {
          this.showWarning(t('Unknown command: /{command}', { command: commandName }), 3000);
          return 'unknown slash command';
        }
        this._requestComposerClear(this._targetThreadId(messageThread, threadItemId), typed);
      }
      // A command is content too: /clear re-seeds, /handoff clones, and both
      // want a conversation that has already chosen where it works.
      await this.ensureInitialised();
      const result = await slashCommandHandler.execute(userMessage, messageThread);
      if (result.handled) {
        // A shell command is recalled with up-arrow as typed, like a message.
        // The bash call it sends runs without the composer, so this is the only
        // point that knows the user typed it.
        if (consumeComposer && !result.error && /^\/shell\s/.test(userMessage)) {
          this._session.addMessageToHistory({ content: typed, attachments: [] });
        }
        if (result.message) {
          this.showWarning(result.message, 3000);
        }
        if (result.sideEffects) {
          this._handleCommandSideEffects(result.sideEffects, messageThread);
        }
        return null;
      }
    }

    // Refuse to start an LLM turn when no strategy is enabled. Every strategy
    // ships in `@juggler/core`; with it (or all strategy plugins) disabled
    // there is nothing to drive a turn, so the worker/engine would otherwise
    // spin the inert fallback to no effect. Tell the user — at the moment
    // they try to send — and leave their message in the box. Slash commands
    // were already handled above, so the Extensions settings stay reachable.
    if (!strategyRegistry.hasAnyStrategy()) {
      this.showWarning(t("Can't start a conversation — the core Juggler extension is turned off. Re-enable it in Extensions settings to continue."), 8000);
      return 'no strategy enabled';
    }

    // Refuse a turn whose selected model belongs to a provider that is not
    // currently available — Claude Code toggled off, an API key removed, etc.
    // The model picker blocks *selecting* such a model, but a conversation can
    // already be sitting on one: selection is sticky and a later provider
    // toggle never retargets it. Without this guard the turn reaches the
    // backend, which rejects it with a developer string ("provider X is not
    // enabled"). Catch it at the send site and offer the same fix the picker
    // does. Slash commands were handled above, so settings stay reachable.
    // Fresh install with no API key: the model picker is empty, nothing is
    // selected, and the worker would bounce with an unsatisfiable "select a
    // model" warning. Surface the real problem — no provider configured — with a
    // jump to Provider Settings. Fire only when there is genuinely nothing to
    // send with: no model already selected AND a positive "list settled and
    // empty" signal. Settled, not merely received: every connect is seeded with
    // the server's list before availability is computed, and that seed is empty
    // on a fresh server whatever is configured. An un-hydrated startup, or a
    // conversation that already has a model, never trips this — the latter is
    // handled just below.
    const selectedConfig = messageThread?.modelConfig || this.modelConfig;
    const hasSelectedModel = !!(selectedConfig && selectedConfig.provider);
    if (!hasSelectedModel && providersCache.isReady() && !providersCache.hasAvailableProvider()) {
      await this._showNoProviderConfigured();
      return 'no provider configured';
    }

    const unavailableProvider = this._unavailableSelectedProvider(messageThread);
    if (unavailableProvider) {
      await this._showProviderUnavailable(unavailableProvider);
      return 'provider unavailable';
    }

    // Refuse a turn whose provider Juggler would spawn as a subprocess here,
    // for a conversation that works somewhere this machine only reaches over a
    // wire. The picker does not offer that pairing, but a selection is sticky
    // and a rebind never retargets it — and the failure is the quiet kind: the
    // CLI runs in a directory that is not the one the turn's file operations
    // use, and the answers merely stop making sense.
    const strandedProvider = this._providerNeedingALocalWorkspace(messageThread);
    if (strandedProvider) {
      // The provider's name comes from the server's provider registry: data.
      const root = this.workspaceRoot || '';
      this.showWarning(
        t("Can't send: {provider} can only work on this computer, but this conversation works in {known, select, yes {{root}} other {a remote workspace}}. Pick a model that isn't tied to this computer.",
          { provider: strandedProvider.displayName || strandedProvider.name, known: root ? 'yes' : 'no', root }),
        8000);
      return 'provider cannot reach this workspace';
    }

    // A conversation whose workspace cannot be worked in is refused here, in a
    // sentence, rather than in the engine. The composer knows nothing about
    // workspaces, so a message typed after somebody else finished with one went
    // through, cleared the box, started a turn, and died in the server with
    // "workspace X was closed" — which is the same refusal, arriving too late to
    // be any use. The ways out are the two buttons on the banner above the
    // transcript, which is what the sentence points at.
    const unusable = this._unusableWorkspace();
    if (unusable) {
      this.showWarning(this._unusableWorkspaceNotice(unusable), 8000);
      return 'workspace cannot be worked in';
    }

    // Refuse an unreachable worker BEFORE the box is cleared below. A send is
    // fire-and-forget over the socket: with the link down `sendWorkerMessage`
    // drops the frame and returns a `false` nobody reads, so clearing first and
    // discovering it afterwards would take the message and lose it. Checked
    // ahead of the processing branches so a link drop reports itself as one
    // rather than as a busy turn.
    if (!this._workerManager.isWorkerReady(this.id)) {
      this.showWarning(t('Still connecting to the engine — try again in a moment.'), 5000);
      return 'worker not ready';
    }

    // When a turn is already in flight ON THE THREAD BEING SENT TO, the message
    // is QUEUED rather than refused — the worker parks it in that thread's
    // pendingItems and drains it at the next boundary (see
    // worker/pending_items.go). Asked of the target thread alone: a busy
    // sibling is not this thread's turn, and queueing behind one would hold a
    // message the worker was ready to run. The only path that still can't queue
    // is the worker-less fallback (it would start a second concurrent strategy
    // on the main thread), so it keeps refusing. A held send is queued whatever
    // the thread is doing.
    const targetBusy = this.isThreadProcessing(this._targetThreadId(messageThread, threadItemId));
    const isQueueing = (targetBusy || !!schedule) && this._workerManager.isWorkerReady(this.id);
    if (options.preemptProcessing) {
      await this.cancelAndSettle('new message preempted');
    } else if (targetBusy && !isQueueing) {
      return `conversation ${this.id} is processing`;
    }

    // The send is going through, so this is the conversation's commit: bind and
    // seed it before the worker writes the message or starts the turn, so the
    // turn meets a conversation whose standing context is already there. Placed
    // after the refusals — a message that was turned away has put nothing into
    // the conversation, and must not make a choice on the user's behalf.
    await this.ensureInitialised();
    if (heldCommandId) recordUsage(`slash:${heldCommandId}`);

    // Save the message before clearing, so a refusal can hand it back or resend
    // it. The WHOLE message: the box is about to be emptied and the worker has
    // written nothing, so this record is the only copy of the images too. It
    // also carries whether handing it BACK is allowed: a message the box never
    // held is one the box must never be given, however the send ends.
    //
    // A held send is not recorded. The worker writes it into the queue as it
    // arrives, so it is never refused unwritten; and its turn comes long after,
    // so a refusal of some other turn in between must neither hand it back nor
    // resend it while it still waits in the queue.
    if (!schedule) {
      this._pendingUserMessage = {
        content: userMessage,
        attachments: options.attachments || [],
        restorable: consumeComposer,
        threadItemId: this._targetThreadId(messageThread, threadItemId),
      };
    }

    // Validation passed locally - now clear the input, in the box showing the
    // thread we sent to and no other (see _requestComposerClear).
    if (consumeComposer) {
      this._requestComposerClear(this._targetThreadId(messageThread, threadItemId));
    }
    if (options.reviewNotes?.length && messageThread) {
      messageThread.removeReviewComments(options.reviewNotes);
    }

    // Cancel any pending approval dialogs for this conversation — but NOT
    // when queueing: a message typed while a tool awaits approval must not
    // dismiss that approval; the queued message waits its turn.
    if (!isQueueing) {
      messageThread?.cancelPendingApprovals();
    }

    // Add to session-level message history for input navigation. An image-only
    // send has empty text — don't push a blank entry into up-arrow history.
    // History is the box's own: it is what has been typed into it, and pressing
    // up must not walk back into text that was generated elsewhere.
    if (consumeComposer && typed) {
      this._session.addMessageToHistory({ content: typed, attachments: options.attachments || [] });
    }

    // Auto-recents: a send is a genuine local user action, so float this
    // conversation to the absolute top of the tab list now. This is the ONLY
    // user-action bump trigger — driven from the action site, never from
    // observing replicated Yjs state, so loading/refreshing a window (pure
    // hydration, no send) leaves every window's settled order untouched.
    this._session.bumpConversation?.(this.id, { forceTop: true });

    // Announce the turn the moment the user sends, so the tab can move to the
    // end of the conversation rather than making them wait out the round-trip
    // to see anything happen (conversation-tab.js scrolls its root column on
    // this). This is the responsiveness half only: the guarantee that the
    // message is shown is rule 3/8b in conversation-area-selection.js, which
    // runs when the message itself lands in the DOM. A held send asks for no
    // turn now.
    if (!schedule) this.announceTurnRequested();

    // Route to worker - the worker owns the strategy loop. Turns are driven
    // exclusively by the Go worker; there is no viewer-side fallback loop.
    if (this._workerManager.isWorkerReady(this.id)) {
      // The start skills ride the first send into the root thread, after any
      // the message names itself, and are forgotten only now the worker has
      // it: a send refused above has loaded nothing.
      const startSkills = this._targetThreadId(messageThread, threadItemId) ? [] : this.startSkills;
      const skills = startSkills.length
        ? [...new Set([...(options.skills ?? []), ...startSkills])]
        : options.skills;
      this._workerManager.sendMessage(this.id, outgoingMessage, messageThread?.threadItemId || threadItemId, options.attachments, skills, schedule, shellCommand, slashCommand);
      if (startSkills.length) this.setStartSkills([]);
      const acceptedConfig = messageThread?.modelConfig || this.modelConfig;
      if (acceptedConfig?.provider && acceptedConfig?.model) {
        recentModels.record(acceptedConfig.provider, acceptedConfig.model, acceptedConfig.thinking, acceptedConfig.serviceTier);
      }
      // Worker will emit state patches that update proxy, which triggers UI updates
      // Processing state is managed by worker via state patches
      return null;
    }

    // Reachable at the top of this method but not now: the only gap is the
    // `preemptProcessing` cancel above, which the socket can die across. The
    // box has been cleared by this point, so hand the text back before
    // refusing — the user retries with their message still in front of them.
    this.showWarning(t('Still connecting to the engine — try again in a moment.'), 5000);
    this.restorePendingMessage();
    return 'worker not ready';
  }


  /** @type {Set<Function>} */
  _stopHandlers = new Set();

  /**
   * Missing-model self-heal one-shot latch (see trySelfHealMissingModel): set
   * when a "no-model" validation error triggers a model-config resync +
   * auto-resend (see services/llm-state.js), cleared on the next accepted turn.
   * Prevents a resend loop if the self-heal doesn't take.
   * @type {boolean}
   */
  _modelSelfHealAttempted = false;

  /**
   * The message a send handed to the worker, held from the moment the box is
   * cleared until the worker accepts the turn. One record, text and images
   * together, because a refusal has to hand back (or resend) the whole message
   * and nothing else is holding either half by then.
   *
   * `restorable` is what separates the two kinds of sender. A composer send is
   * restorable: the box was emptied on its behalf and a refusal owes it back. A
   * generated send is not: the box never held this text, and writing it there on
   * a failure would replace whatever the user is in the middle of. Resending is
   * unaffected either way — a refused turn is worth retrying whoever wrote it.
   *
   * `threadItemId` is the thread the send went to (null for the root), so that
   * thread's accepted turn, and no other, retires the record
   * ({@link settlePendingMessage}).
   * @type {{content: string, attachments: Array<import('../utils/attachments.js').AssetRef>, restorable?: boolean, threadItemId?: string|null}|null}
   */
  _pendingUserMessage = null;

  /**
   * Optimistic Pause marks, keyed as the worker keys its own: `''` is the root
   * thread, and every mark stands over its thread and everything nested below
   * it. Local-only, and only until the worker's marks reach the doc — they are
   * the truth, and `politeStopState` drops these the moment it can read one.
   * @type {Set<string>}
   */
  _politeStops = new Set();

  /**
   * Finish processing and clean up
   *     */
  _finishProcessing() {
    // Stopping tells the status observers, so the tab drops its spinner.
    this._llmState.stop(this.id);
    this._session.events.notify('processing:stopped', this.id);
  }

  /**
   * Announce that a turn has been asked for in this conversation, on the
   * session feed as `conversation:turn-requested`. The tab showing it scrolls
   * to the end on it; the model itself touches no view.
   */
  announceTurnRequested() {
    this._session?.events.notify('conversation:turn-requested', { conversationId: this.id });
  }

  /**
   * Handle an error during processing
   * @param {string} message - Error message
   */
  _handleError(message) {
    console.error(`[Conversation] Error: ${message}`);

    // The Go worker writes the error item via Yjs sync.

    this._finishProcessing();
  }

  /**
   * Handle final response from backend. Only the usage is read: the Go worker
   * owns the turn — it writes the response's blocks and decides what follows —
   * so the viewer's part is recording the counts against the right thread.
   * @param {import('./message-thread.js').MessageThread} messageThread - The thread the response is for
   * @param {{inputTokens?: number, outputTokens?: number, cachedTokens?: number}} usage - Token counts (cachedTokens: prompt tokens served from cache)
   */
  handleResponse(messageThread, { inputTokens = 0, outputTokens = 0, cachedTokens = 0 }) {
    // Check if this conversation is still processing
    if (!this._llmState.isConversationProcessing(this.id)) {
      console.warn('[Conversation] handleResponse called but conversation not processing');
      return;
    }

    try {
      // Update status, against the thread this response is for. Omitting the
      // thread would target the conversation's projected run — the single
      // thread it nominates as its headline — which is this one only by
      // coincidence once several threads run at once, and a token count filed
      // under a sibling is a meter reporting another thread's prompt.
      this._llmState.updateStatus(this.id, 'processing_tools', {
        inputTokens,
        outputTokens,
        cachedTokens
      }, messageThread?.threadItemId ?? null);

      // The Go worker owns the turn: it adds text/thinking blocks during
      // streaming (processStreamChunk) and drives tool execution. The status
      // update above is all the viewer needs to do here.
    } catch (error) {
      console.error('[Conversation] Error in handleResponse:', error);
      this._handleError(extractErrorMessage(error));
    }
  }

  // ========================================================================
  // ERROR HANDLING AND CANCELLATION
  // ========================================================================

  /**
   * Handle error for this conversation
   * @param {string} error - Error message
   */
  handleError(error) {
    console.error(`[ESSENTIAL] [Conversation] Error in ${this.id}: ${error}`);

    if (!this._llmState.isConversationProcessing(this.id)) {
      return;
    }

    // Every error frame is a failure: no producer reports a cancellation
    // through this path, so the text is never inspected for one.
    this._handleError(error);
  }

  /**
   * Register a cleanup function to be called when stopProcessing() fires.
   * Returns an unregister function. Used by strategies to abort their own
   * in-progress operations without coupling conversation.js to strategy internals.
   * @param {Function} fn - Cleanup function
   * @returns {() => void} Unregister function
   */
  registerStopHandler(fn) {
    this._stopHandlers.add(fn);
    return () => this._stopHandlers.delete(fn);
  }

  /**
   * Fire only the registered stop handlers — e.g. the plan strategy aborting
   * its _driveExecution controller — WITHOUT the rest of stopProcessing's
   * teardown. The engine calls this when the worker reports the conversation
   * was cancelled, so engine-driven strategy execution (onWorkerIdle) unwinds
   * promptly. The worker has already cancelled the tools/turn; running full
   * stopProcessing here would loop a cancel back to the worker.
   */
  cancelStrategyExecution() {
    for (const fn of this._stopHandlers) fn();
  }

  /**
   * Stop all processing for this conversation (actions, LLM calls, etc.).
   * For the user's own Stop, use addCancellationMessage() instead, which also
   * clears this client's processing state at once.
   * @param {string} [reason] - What caused the stop, for the worker's log. Every
   *   caller names its gesture so a cancelled turn is attributable after the fact.
   */
  stopProcessing(reason) {
    // Call all registered stop handlers (e.g. plan strategy aborting its drive controller).
    for (const fn of this._stopHandlers) fn();

    // Cancel this conversation's running actions (shells, etc.). The executor
    // spans every conversation the realm holds, so the cancel is scoped to this
    // one: other conversations' tools, concurrent agent runs included, run on.
    this.cancelLocalActions();

    // Cancel worker if active
    if (this._workerManager.isWorkerReady(this.id)) {
      this._workerManager.cancel(this.id, reason);
    }
  }

  /**
   * Request a polite stop (Pause) over a thread and everything below it: the
   * work in flight there finishes and records its real result, then rests before
   * the next LLM turn. Deliberately does NOT call stopProcessing /
   * cancelAllActions / cancelAllPendingApprovals / addCancellationMessage —
   * polite is uniformly non-destructive; it interrupts nothing and leaves every
   * thread open. It only sends the `pause` message and adds the optimistic local
   * mark that renders the Pause button active until the worker's own lands.
   * @param {string|null} [threadItemId] - The column the Pause came from; null
   *   (the root) pauses the whole conversation.
   */
  requestPoliteStop(threadItemId = null) {
    if (!this._workerManager.isWorkerReady(this.id)) return;
    const id = threadItemId || '';
    this._workerManager.pause(this.id, id);
    this._politeStops.add(id);
  }

  /**
   * Lift the Pause standing over a thread — the inverse of requestPoliteStop,
   * and what makes the button a toggle: press to pause, press again to resume.
   * A no-op unless a pause actually covers this thread.
   *
   * It lifts ancestors' marks too, because that is the only honest reading of a
   * press: a column covered by its parent's pause says Paused, and lifting the
   * mark the label refers to is what the user is asking for. Deliberately NOT
   * reachable from shift+Escape — that shortcut only ever requests a pause.
   * @param {string|null} [threadItemId] - The column the press came from.
   */
  cancelPoliteStop(threadItemId = null) {
    const id = threadItemId || '';
    if (this.politeStopState(id) === 'none') return;
    if (this._workerManager.isWorkerReady(this.id)) this._workerManager.unpause(this.id, id);
    for (const mark of [...this._politeStops]) {
      if (this._politeStopCovers(mark, id)) this._politeStops.delete(mark);
    }
  }

  /**
   * What a Pause currently means for one column.
   *
   * Server-authoritative: the worker publishes its marks as
   * `processingState.politeStops`, each reporting whether it has `landed` — so
   * this survives a page reload, and a pause that has taken is distinguishable
   * from one still winding down. The local marks are only the optimistic cue
   * covering the window between the click and the worker's first frame carrying
   * it; a local mark whose conversation is no longer running is dropped, since
   * the request it stands for reached a worker with nothing to pause.
   * @param {string|null} [threadItemId] - The column asking; null is the root.
   * @returns {'none'|'pending'|'paused'} `pending` while covered work is still
   *   finishing, `paused` once everything under the mark has come to rest.
   */
  politeStopState(threadItemId = null) {
    const published = this.processingState?.politeStops;
    const synced = /** @type {Record<string, {landed?: boolean}>|null} */ (
      published && typeof published === 'object' ? published : null
    );
    // The overwhelmingly common case, and the one that must cost nothing: no
    // pause anywhere, so no ancestry walk.
    if (!synced && this._politeStops.size === 0) return 'none';

    const chain = threadAncestry(this._rootMessageThread?.items ?? [], threadItemId || '');
    let covered = false;
    let landed = true;
    for (const mark of chain) {
      const entry = synced ? synced[mark === '' ? 'root' : mark] : null;
      if (!entry) continue;
      covered = true;
      if (entry.landed !== true) landed = false;
    }
    if (covered) {
      // The worker's marks have arrived; the optimistic ones have done their job.
      for (const mark of chain) this._politeStops.delete(mark);
      return landed ? 'paused' : 'pending';
    }
    if (!chain.some((mark) => this._politeStops.has(mark))) return 'none';
    if (!this.isTurnActive()) {
      for (const mark of chain) this._politeStops.delete(mark);
      return 'none';
    }
    return 'pending';
  }

  /**
   * Whether a Pause is still winding this column's work down.
   * @param {string|null} [threadItemId] - The column asking; null is the root.
   * @returns {boolean} True while covered work is still finishing.
   */
  isPolitePending(threadItemId = null) {
    return this.politeStopState(threadItemId) === 'pending';
  }

  /**
   * Whether a Pause has landed over this column: everything under the mark has
   * come to rest, and nothing runs here again until it is lifted.
   * @param {string|null} [threadItemId] - The column asking; null is the root.
   * @returns {boolean} True when this column is paused.
   */
  isPolitePaused(threadItemId = null) {
    return this.politeStopState(threadItemId) === 'paused';
  }

  /**
   * Whether a mark on one thread stands over another.
   * @param {string} markThreadId - The thread the mark names ('' is the root).
   * @param {string} threadItemId - The thread being asked about.
   * @returns {boolean} True when the mark covers that thread.
   * @private
   */
  _politeStopCovers(markThreadId, threadItemId) {
    if (markThreadId === '') return true;
    return threadAncestry(this._rootMessageThread?.items ?? [], threadItemId).includes(markThreadId);
  }

  /**
   * Whether a turn is currently in flight on this conversation.
   *
   * Synchronous snapshot of the same two truth sources `cancelAndSettle`
   * settles on, so callers that only want to REFUSE a mid-turn action (rather
   * than cancel it) can check without awaiting. See `cancelAndSettle` for the
   * rationale on each source, and `model/processing-status.js` for how this
   * question differs from the conversation's other busy questions.
   * @returns {boolean} true if the worker is mid-turn OR a frontend-driven
   *   tool action is still running.
   */
  isTurnActive() {
    return statusHoldsTurn(this.processingState?.status) || this.hasLocalActionsRunning();
  }

  /**
   * Whether a frontend tool action of this conversation is still running — the
   * half of {@link isTurnActive} the worker's frame does not show.
   * @returns {boolean} True while an action of this conversation is in flight
   */
  hasLocalActionsRunning() {
    return this._actionExecutor.hasRunningActionsFor(this.id);
  }

  /**
   * Abort every frontend tool action of this conversation still running, without
   * waiting for them or telling the worker — for a conversation being released,
   * whose results have nowhere left to go (see Session.releaseConversation).
   * @returns {number} How many executions were aborted
   */
  cancelLocalActions() {
    return this._actionExecutor.cancelConversationActions(this.id);
  }

  /**
   * Cancel any in-flight processing AND wait for it to settle.
   *
   * This is the architectural chokepoint that any code wanting to mutate the
   * conversation while a turn might be live should call. Without it, callers
   * race the worker / action-executor and can snapshot mid-flight state into
   * permanent Yjs items (e.g. a bash tool stuck `state: 'running'` inside a
   * compacted sub-thread).
   *
   * Truth sources (in order):
   *   1. Worker's `processingState.status` in the Yjs metadata — the worker
   *      is the single writer and this reflects whatever phase it is in
   *      (preparing/streaming/processing_tools/mock-paused/idle/etc.).
   *      `llmState.isProcessing` is a UI projection that only models
   *      production statuses, so we cannot use it alone — e.g. it does not
   *      recognise the test-only `mock-paused` status and would report
   *      "idle" while the worker is actually parked.
   *   2. `_actionExecutor.hasRunningActionsFor(this.id)` — any frontend-driven
   *      tool action (bash/edit/etc.) of this conversation still mid-flight.
   *
   * Resolves once both are quiet. Idempotent — if nothing is in flight it
   * resolves on the next microtask. Event-driven on both sources: the Yjs
   * metadata observer hears the worker's frame (it replaces `processingState`
   * whole on every transition, so a shallow `keysChanged` sees each one), and
   * the executor's `onSettled` hears the conversation's last action unwind.
   * The wait is bounded by the worker's silence
   * ({@link WorkerManager#watchSilence}), not by a span of time: it rejects
   * only once the worker has said nothing for {@link CANCEL_SILENCE_MS} (or the
   * watch's ceiling has passed), and a rejection means the turn may still be
   * live — the caller must not go on to mutate the conversation.
   * @param {string} [reason] - What caused the cancel, for the worker's log.
   * @returns {Promise<void>} Resolves once settled; rejects on the worker's silence
   */
  async cancelAndSettle(reason) {
    const settled = () => !this.isTurnActive();

    if (settled()) return;

    // Something is in flight and we're about to cancel it. Surface that so
    // the preemption is never silent — every caller (the new-thread button, the
    // slash menu) reaches the user through this one notice.
    this.showWarning(t(TURN_CANCELLED_NOTICE), 5000);

    this.stopProcessing(reason);

    if (settled()) return;

    await new Promise((resolve, reject) => {
      let finished = false;
      /** @param {Error} [err] - Why the wait failed; absent when it settled */
      const done = (err) => {
        finished = true;
        stopWatching();
        offActions();
        this.unobserveMetadata(metaObserver);
        if (err) reject(err);
        else resolve(undefined);
      };
      const finish = () => {
        if (!finished && settled()) done();
      };
      const metaObserver = (/** @type {import('yjs').YMapEvent<unknown>} */ event) => {
        if (event.keysChanged.has('processingState')) finish();
      };
      this.observeMetadata(metaObserver);
      const offActions = this._actionExecutor.onSettled(this.id, finish);
      const stopWatching = this._workerManager.watchSilence(this.id, CANCEL_SILENCE_MS, (expiry) => {
        if (finished) return;
        if (settled()) { done(); return; }
        done(new Error(`Conversation ${this.id}: the cancel did not settle — ${expiry.describe()}`));
      });
    });
  }

  /**
   * Stop processing for the user's own Stop, and clear this client's processing
   * state at once so the tab drops its spinner. Writes nothing to the
   * conversation: what a cancel leaves in the transcript is the worker's.
   * @param {string} [reason] - The gesture behind the stop, for the worker's log.
   */
  addCancellationMessage(reason = 'stop') {
    this.stopProcessing(reason);
    this._finishProcessing();
  }

  // ========================================================================
  // CONFIGURATION (MODEL, STRATEGY, PERMISSIONS)
  // ========================================================================

  /**
   * Set the LLM model configuration for this conversation
   * @param {ModelConfig|null} config - Model configuration (provider and model)
   * @returns {void}
   */
  setModelConfig(config) {
    const root = this._rootMessageThread;
    if (!sameModelConfig(root.modelConfig, config)) {
      // Setter writes to Yjs metadata; the metadata observer
      // handles _fetchContextWindow and contextWindow clearing.
      root.modelConfig = config;
    }
  }



  /**
   * Ensure context window is fetched for current model
   * @async
   */
  async ensureContextWindow() {
    if (this.modelConfig && !this.contextWindow) {
      await this._fetchContextWindow(this.modelConfig);
    }
  }

  /**
   * Fetch and store the context window for the current model
   * @param {ModelConfig|null} modelConfig - Model configuration
   *     */
  async _fetchContextWindow(modelConfig) {
    if (!modelConfig) return;
    const { provider, model } = modelConfig;
    if (!provider || !model) return;
    // Resolve the window from the WS-pushed provider list — the single source
    // of truth, mirrored client-side in providersCache. waitForFirst() covers
    // the cold-start race (the conversation loads before the first push lands);
    // every client is seeded a providers-update on connect, so it never hangs.
    // A model whose window isn't in the list yet (e.g. a live-API-only model
    // before the first refresh completes) is left unset and is backfilled
    // by applyProvidersContextWindow on the next push — no REST round-trip, so
    // no transient 404 in the console.
    const list = await providersCache.waitForFirst();
    if (this.applyProvidersContextWindow(list)) {
      this._session.events.notify('conversation:context-window-updated', this);
    }
  }

  /**
   * Re-resolve the cached context window from a freshly pushed provider list
   * (the `providers-update` WS event). The value captured at modelConfig time
   * can be a cold-start fallback — claudecode only learns a model's true
   * window from the first turn's CLI result event, then the server
   * rebroadcasts the list — so this lets the footer correct itself once the
   * real number arrives.
   *
   * A model the list publishes no window for leaves the window unset rather
   * than keeping the previous model's: a window is only worth showing when it
   * belongs to the model in use, and every reader falls back sensibly on unset
   * (the footer drops the denominator, truncation uses its default budget).
   * @param {unknown[]} providers - Provider list from providers-update.
   * @returns {boolean} True when the cached context window changed.
   */
  applyProvidersContextWindow(providers) {
    const config = this.modelConfig;
    if (!config?.provider || !config?.model) return false;
    const provider = providers.find(p => itemField(p, 'name') === config.provider);
    const model = arrayItems(itemField(provider, 'modelsWithContext')).find(m => itemField(m, 'id') === config.model);
    const next = Number(itemField(model, 'contextWindow')) || null;
    if (next === this.contextWindow) return false;
    this.contextWindow = next;
    return true;
  }

  // ========================================================================
  // ID GENERATION
  // ========================================================================

  /**
   * Generate a unique message ID using timestamp + random suffix.
   * This prevents conflicts when undo/redo restores old IDs while new messages are created.
   * @returns {string} Unique message ID (e.g., "msg-1705693200000-a3f2")
   *     */
  _nextItemId() {
    // Use timestamp + random suffix for uniqueness
    // This ensures IDs from undo/redo (which restore old IDs) won't conflict with new ones
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 6);
    return `msg-${timestamp}-${random}`;
  }

  /**
   * Serialize conversation to JSON (metadata only - content is in Yjs binary)
   * @returns {{
   *   id: string,
   *   name: string,
   *   created: string
   * }} JSON representation of conversation
   */

  // ========================================================================
  // SERIALIZATION AND CLONING
  // ========================================================================

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      created: this.created
    };
  }

  // ========================================================================
  // UI INTERACTION
  // ========================================================================

  /**
   * Resolve the effective model for a send and return the matching provider
   * cache entry when that provider is known to be unavailable, else null.
   *
   * Conservative on purpose: returns null (allow the send) when no model is
   * selected, or when the provider isn't in the cache at all (a cold cache or
   * a provider that no longer exists). We only refuse on a positive
   * "this provider exists and is not available" signal, so an incomplete local
   * cache never blocks a turn.
   * @param {MessageThread} [messageThread] Thread being sent into, if any.
   * @returns {import('../services/providers-cache.js').Provider|null} The unavailable provider's cache entry, or null to allow the send.
   * @private
   */
  _unavailableSelectedProvider(messageThread) {
    const config = messageThread?.modelConfig || this.modelConfig;
    if (!config || !config.provider) return null;
    const entry = providersCache.get().find(p => p.name === config.provider);
    // Refuse only on a positive "exists and is unavailable" signal. A missing
    // `available` field (partial fixture, pre-`available` payload) is treated as
    // unknown → allow, so incomplete local state never blocks a turn.
    if (!entry || entry.available !== false) return null;
    return entry;
  }

  /**
   * The selected provider when it is one Juggler spawns as a subprocess and
   * this conversation works somewhere that cannot host one.
   *
   * Asked of the live provider list and the live binding, because both move
   * independently of the selection: a conversation picks claudecode in the
   * project and is then bound elsewhere, and nothing retargets the model.
   * @param {MessageThread|null|undefined} messageThread - The thread being sent to, whose config wins.
   * @returns {import('../services/providers-cache.js').Provider|null} The stranded provider, or null to allow the send.
   * @private
   */
  _providerNeedingALocalWorkspace(messageThread) {
    if (this.workspaceHostsLocalProviders !== false) return null;
    const config = messageThread?.modelConfig || this.modelConfig;
    if (!config?.provider) return null;
    const entry = providersCache.get().find(p => p.name === config.provider);
    return entry && 'spawnsLocalProcess' in entry && entry.spawnsLocalProcess ? entry : null;
  }

  /**
   * Why the place this conversation works in cannot be worked in, if it cannot.
   *
   * These are the server's own refusals, said early: `workspaceRoot` makes the
   * same four checks `WorkspaceLookup.Usable` makes, and answers null rather than
   * the project for exactly the reason a send must not go through — a binding
   * that quietly resolved to the project would edit the wrong tree and look like
   * working.
   *
   * A workspace still being BUILT is not this. It is not a binding that cannot
   * be honoured, it is one that does not exist yet, and the dialog that is
   * building it shows it being built.
   * @returns {{reason: 'unrecorded'|'closed'|'moved', named: string, closedBy: string}|null}
   *   Which of the three it is, with the workspace's label or root (`named`, ''
   *   when it has neither) and, for a closed one, who finished with it as stored;
   *   null when there is nothing wrong.
   * @private
   */
  _unusableWorkspace() {
    const id = this.workspaceId || '';
    if (!id || this.workspaceRoot) return null;

    const workspace = this.session?.getWorkspace?.(id) ?? null;
    if (workspace?.state === 'provisioning') return null;
    if (!workspace) return { reason: 'unrecorded', named: '', closedBy: '' };

    const named = workspace.label || workspace.root || '';
    if (workspace.state === 'closed') {
      const closedBy = typeof workspace.meta?.closedBy === 'string' ? workspace.meta.closedBy : '';
      return { reason: 'closed', named, closedBy };
    }
    return { reason: 'moved', named, closedBy: '' };
  }

  /**
   * The sentence refusing a send for {@link _unusableWorkspace}'s reason. It
   * says what `strandedLead` in `conversation-area-rendering.js` says on
   * the banner, and points at that banner for the way out. The label, root and
   * finisher are data; a placeholder finisher name is drawn in the UI language.
   * @param {{reason: 'unrecorded'|'closed'|'moved', named: string, closedBy: string}} unusable
   * @returns {string} The whole sentence, in the UI language.
   * @private
   */
  _unusableWorkspaceNotice({ reason, named, closedBy }) {
    if (reason === 'unrecorded') {
      return t("Can't send: Juggler has no record of this conversation's workspace. Choose where it should work in the banner above the transcript.");
    }
    const labelled = named ? 'yes' : 'no';
    if (reason === 'closed') {
      const by = closedBy ? displayConversationName(closedBy) : '';
      return t("Can't send: {finisher, select, yes {{closedBy} closed {labelled, select, yes {the workspace {named}} other {this conversation's workspace}}.} other {{labelled, select, yes {the workspace {named}} other {this conversation's workspace}} was closed.}} Choose where it should work in the banner above the transcript.",
        { labelled, named, finisher: by ? 'yes' : 'no', closedBy: by });
    }
    return t("Can't send: the folder for {labelled, select, yes {the workspace {named}} other {this conversation's workspace}} can't be found. Choose where it should work in the banner above the transcript.",
      { labelled, named });
  }

  /**
   * Explain that the selected model's provider is unavailable and offer the
   * same fix the model picker shows at selection time (`_showSelectionProblem`):
   * the provider's auth hint plus a jump to Provider Settings. Falls back to a
   * toast if the confirm dialog isn't wired up.
   * @param {import('../services/providers-cache.js').Provider} provider
   * @private
   */
  async _showProviderUnavailable(provider) {
    // The provider's name and its auth hint come from the server: data.
    const label = provider.displayName || provider.name;
    const hint = (provider.authHint || '').trim();
    const message = hint
      ? t("Can't send: {label} is not available — {hint}. Re-enable it in Provider Settings or pick another model.", { label, hint })
      : t("Can't send: {label} is not available. Re-enable it in Provider Settings or pick another model.", { label });
    await this._offerProviderSettings(message, t('Model unavailable'));
  }

  /**
   * Explain that no AI provider is configured yet and offer a jump to Provider
   * Settings. Fired on the first-send path when the providers cache is known to
   * be empty (no API key, Claude Code not enabled) — the model picker has
   * nothing selectable, so the generic "select a model" warning is unactionable.
   * @private
   */
  async _showNoProviderConfigured() {
    const message =
      t('No AI provider is configured yet — add an API key (or enable Claude Code) in Provider Settings to start chatting.');
    await this._offerProviderSettings(message, t('No provider configured'));
  }

  /**
   * Show a message with an offer to jump to Provider Settings, falling back to
   * the inline warning when no dialog is mounted.
   *
   * Through the UI port and the settings launcher, which the components
   * register, so a headless model never depends on a component module and
   * keeps working when no UI is mounted at all.
   * @param {string} message - Body text for the confirm dialog / toast
   * @param {string} title - Confirm-dialog title
   * @private
   */
  async _offerProviderSettings(message, title) {
    const dialogs = uiPort();
    if (!dialogs) {
      this.showWarning(message, 8000);
      return;
    }
    const goToSettings = await dialogs.confirm(message, title, {
      confirmText: t('Go to provider settings'),
      cancelText: t('Cancel'),
    });
    if (goToSettings) openSettings('providers');
  }

  /**
   * Show a warning message to the user, through the composer that serves this
   * conversation. It is asked for on the session feed as
   * `conversation:warning-requested`; the tab showing this conversation hears
   * it (`heard`) and puts it in its visible composer (`shown`).
   *
   * With no composer there is nowhere to put it and the warning is lost, so the
   * drop records itself. Every caller here is a refusal the user is owed an
   * explanation for, and a warning that vanished silently reads — in a test
   * failure block, and in a bug report — exactly like one that was never raised.
   * The tape carries the conversation id, so the block shows it beside the
   * assertion that went looking for a notice.
   *
   * It deliberately does NOT reach for the app-level `showNotice` instead. A
   * conversation without a composer usually has another surface already saying
   * this in place — a setup form puts the cursor on the very field that is
   * missing — and a document-level modal raised over it takes the focus that
   * surface just placed.
   * @param {string} message - Warning message to display
   * @param {number} [duration] - Duration to show warning in milliseconds (default: 3000)
   */
  showWarning(message, duration = 3000) {
    const request = { conversationId: this.id, message, duration, heard: false, shown: false };
    this._session?.events.notify('conversation:warning-requested', request);
    if (request.shown) return;
    recordTape('warning-dropped', this.id, { message, hasTab: request.heard });
    console.warn('[Conversation] warning with no composer to show it:', message);
  }

  /**
   * Handle declarative side-effects returned by command plugins.
   * This is the single point where commands' declared intents are dispatched
   * to the host application (UI, session, etc.).
   * @param {import('juggler/command-type').CommandSideEffect[]} sideEffects
   * @param {import('./message-thread.js').MessageThread} [messageThread] - The thread the command was invoked for
   * @returns {void}
   * @private
   */
  _handleCommandSideEffects(sideEffects, messageThread) {
    for (const effect of sideEffects) {
      const data = effect.data || {};
      switch (effect.type) {
        case 'runShell': {
          // `! cmd` / `/shell cmd`: posted to the thread it was typed into as
          // a bash call (the worker's shell_command.go). It goes as a send, so
          // it meets the same refusals and queues behind a running turn the
          // same way; the box was already cleared for the command.
          const mt = messageThread || this.rootMessageThread;
          if (typeof data.command === 'string' && data.command) {
            void this.sendMessage('', mt?.threadItemId ?? null, mt,
              { consumeComposer: false, interpretCommands: false, shellCommand: data.command });
          }
          break;
        }
        case 'openThread': {
          // Opening a column is the tab's: it owns the selection chain.
          if (typeof data.threadId === 'string') {
            this._session?.events.notify('conversation:thread-open-requested',
              { conversationId: this.id, threadId: data.threadId });
          }
          break;
        }
        case 'setDraft': {
          // A user command in 'draft' run mode expanded its template into the
          // composer for editing before send. Commands never touch the DOM;
          // they declare intent and the tab splices it in, caret at the end.
          this._session?.events.notify('composer:draft-requested',
            { conversationId: this.id, text: `${data.text ?? ''}` });
          break;
        }
        case 'openCommandManager': {
          // The /commands manager is app-level UI, so the model only asks for
          // it; app.js opens the dialog on this event.
          this._session?.events.notify('command-manager:open-requested', { conversationId: this.id });
          break;
        }
        case 'openExportDialog': {
          // /export: the export dialog is app-level UI too, opened by app.js
          // for this conversation.
          this._session?.events.notify('conversation-export:open-requested', { conversationId: this.id });
          break;
        }
        case 'openPin': {
          // A pin is the board's to add, and the board is app-level UI.
          if (typeof data.type === 'string' && data.type) {
            const config = data.config && typeof data.config === 'object' ? /** @type {Record<string, unknown>} */ (data.config) : {};
            this._session?.events.notify('pin:open-requested', { conversationId: this.id, type: data.type, config });
          }
          break;
        }
      }
    }
  }

  /**
   * Act on a validation-error the worker announced in its `status` event — the
   * one record of it that survives a sibling run being live (see
   * services/llm-state.js). A `no-model` refusal first tries the missing-model
   * self-heal; otherwise the warning is shown, and the message is handed back
   * when the send was refused rather than run.
   * @param {{message?: string, text?: {key?: unknown, params?: unknown, context?: unknown}|null, code?: string, threadItemId?: string|null}} notice - The event's fields.
   * @returns {void}
   */
  handleValidationNotice(notice) {
    const threadItemId = notice.threadItemId || null;
    if (notice.code === 'no-model' && this.trySelfHealMissingModel(threadItemId)) return;
    this.showWarning(serverText(notice.text, notice.message || '') || t('Validation error'));
    if (notice.code && BOUNCING_VALIDATION_CODES.has(notice.code)) this.restorePendingMessage();
  }

  /**
   * The missing-model self-heal: try to recover from a "no-model" validation error. The worker's doc
   * resolved no model, yet this client is displaying a real one: the model write
   * never reached the worker (the outbound-sync gap — see session.js).
   * Re-broadcast our full doc state (which carries defaultModelConfig) so the
   * worker's doc gets the model, then resend the pending message ONCE. A
   * one-shot latch prevents a loop if the resend also bounces; it is cleared by
   * {@link armSelfHeal} on the next accepted turn. Ordering holds because the
   * resync and the resend ride the same FIFO worker channel, so the model lands
   * before re-validation.
   * @param {string|null} threadItemId - Thread the failed turn belonged to.
   * @returns {boolean} True if a resync + resend was issued, false if the error
   *   is not self-healable here (latch spent, no local model, nothing pending).
   */
  trySelfHealMissingModel(threadItemId) {
    if (this._modelSelfHealAttempted) return false;
    const cfg = this.modelConfig;
    const pending = this._pendingUserMessage;
    if (!cfg || !cfg.provider || !cfg.model || !pending || this._isEmptyMessage(pending)) return false;
    this._modelSelfHealAttempted = true;
    this.resyncToWorker();
    this.resendToWorker(pending, threadItemId);
    return true;
  }

  /**
   * Re-arm the self-heal latch, so a genuinely new divergence much later can
   * heal again rather than being suppressed forever. Called when a turn is
   * accepted, which is the proof the divergence (if any) is resolved.
   * @returns {void}
   */
  armSelfHeal() {
    this._modelSelfHealAttempted = false;
  }

  /**
   * Retire the pending message once the worker has accepted a turn on the
   * thread it was sent to: it is in the transcript now, and a later refusal
   * that never set it (a Continue bounced for want of a model) must neither
   * hand it back nor resend it. Another thread's turn leaves it alone — that
   * send may still be waiting for its verdict.
   * @param {string|null} threadItemId - The thread whose turn was accepted, null for the root.
   * @returns {void}
   */
  settlePendingMessage(threadItemId) {
    const message = this._pendingUserMessage;
    if (message && (message.threadItemId ?? null) === (threadItemId ?? null)) {
      this._pendingUserMessage = null;
    }
  }

  /**
   * Put the refused message back into the composer after a send failure, asked
   * for on the session feed as `composer:restore-requested` — the whole of it,
   * text and images together, since that is what the user sent and the box was
   * cleared of both. Restoring the images is also what keeps their bytes alive:
   * a bounced send wrote no item, so the persisted draft becomes the only thing
   * referencing them (see the worker's collectRefs).
   *
   * A send that never took the box (`consumeComposer: false`) is dropped here
   * instead: there is nothing to give back, and the box is busy holding
   * something else. Absent means restorable, so the only way to lose a message
   * is to ask for it.
   * @returns {void}
   */
  restorePendingMessage() {
    const message = this._pendingUserMessage;
    this._pendingUserMessage = null;
    if (!message || message.restorable === false || this._isEmptyMessage(message)) return;
    this._session?.events.notify('composer:restore-requested', { conversationId: this.id, message });
  }

  /**
   * Whether a pending message holds nothing worth restoring or resending.
   * Judged on BOTH halves: an image-only send has empty text, so a text-only
   * test would read it as nothing and drop the images it was holding.
   * @param {{content?: string, attachments?: Array<import('../utils/attachments.js').AssetRef>}|null} message - The pending message, if any.
   * @returns {boolean} True when there is nothing to hand back.
   * @private
   */
  _isEmptyMessage(message) {
    if (!message) return true;
    return !(message.content || '').trim() && !(message.attachments || []).length;
  }

  /**
   * Handle Yjs sync message from worker
   * @param {Uint8Array} bytes - Sync message bytes
   */
  handleYjsSyncMessage(bytes) {
    this._doc.applySyncUpdate(bytes);
  }

  /**
   * This conversation's Yjs state vector, sent to the worker on reconnect to
   * request a differential catch-up of any updates missed while disconnected.
   * @returns {Uint8Array} The encoded Yjs state vector.
   */
  getYjsStateVector() {
    return this._doc.getStateVector();
  }

  /**
   * The second half of the reconnect resync: apply the ops the worker sent
   * back, then return the ops the worker itself is missing.
   *
   * Both halves are deltas. The returned update is everything this doc holds
   * that `workerStateVector` does not cover — the edits made here while the
   * socket was down, which the transport dropped and nothing else replays.
   *
   * Applying first cannot lose a concurrent local edit. A Yjs update only ever
   * adds ops: merging the worker's delta can neither remove nor rewrite a local
   * op, so an edit made between the apply and the diff is still in the doc when
   * the diff is taken, and it is absent from the worker's vector, so the diff
   * carries it. An edit made after the diff is taken is broadcast live by the
   * doc's own update handler, the link being up again by then. And an edit the
   * worker made after it snapshotted its vector arrives on the ordinary
   * broadcast path, so excluding it here loses nothing either.
   * @param {Uint8Array|null} delta - Ops the worker sent for us to apply.
   * @param {Uint8Array} workerStateVector - The worker's encoded state vector.
   * @returns {Uint8Array|null} Ops the worker lacks, or null if it lacks none.
   */
  applyResyncResponse(delta, workerStateVector) {
    if (delta && delta.length > 0) {
      this._doc.applySyncUpdate(delta);
      // applySyncUpdate batches behind a timer; flush so the diff below is
      // taken against a doc that already holds the worker's ops rather than
      // handing them straight back.
      this._doc.flushPendingUpdates();
    }
    this._doc.noteResyncAnswered(workerStateVector);
    return this._doc.updateSince(workerStateVector);
  }

  /**
   * Apply the conversation's saved document, fetched over HTTP before its
   * worker's init (services/state-fetch.js), so the init carries this
   * document's state vector and is answered with only what the saved file
   * lacks. Applied at once rather than batched: the init that follows reads the
   * vector.
   * @param {Uint8Array} state - The saved document: the encoding of a whole Yjs state
   */
  applySavedState(state) {
    this._doc.applySyncUpdate(state);
    this._doc.flushPendingUpdates();
  }

  /**
   * Ask this conversation's worker for the ops the document lacks: the same
   * resync-request a reconnect sends, answered by a resync-response that
   * applyResyncResponse applies. The repair for an inbound batch the document
   * failed to take (DocumentSyncManager.onResyncNeeded).
   * @param {Uint8Array} stateVector - This document's encoded state vector.
   * @private
   */
  _requestResync(stateVector) {
    const notSent = () => this._doc.resyncNotSent();
    if (!this._workerManager) {
      notSent();
      return;
    }
    this._workerManager.sendToWorker(this.id, {
      type: 'resync-request',
      stateVector: bytesToBase64(stateVector)
    }).then((sent) => { if (!sent) notSent(); }, notSent);
  }

  /**
   * Activate Yjs sync for bidirectional sync with worker.
   * Called by worker manager after worker is ready.
   * Note: activateSync() is idempotent - it only connects once.
   * @param {{ broadcastInitialState?: boolean }} [opts]
   */
  activateYjsSync(opts) {
    this._doc.activateSync(opts);
  }

  /**
   * Re-broadcast this conversation's full doc state to its worker: the repair
   * for a worker whose doc is missing a write this client already holds (the
   * outbound-sync gap), detected by its consequence rather than by watching the
   * transport — the "no-model" divergence (trySelfHealMissingModel), where the
   * worker resolved no model though this client is displaying one. Full state
   * includes `defaultModelConfig`, so the next send validates.
   */
  resyncToWorker() {
    this._doc.broadcastFullState();
  }

  /**
   * Send the worker exactly the ops this doc holds that `workerStateVector`
   * does not cover, as an ordinary yjs-sync. The repair for a worker whose
   * state vector shows it lacks a write of ours (worker-manager-protocols
   * resyncWorkerBehindTool) — a delta, never full state.
   * @param {Uint8Array} workerStateVector - The worker's encoded Yjs state vector.
   * @returns {number} Bytes sent; 0 when the worker lacks nothing.
   */
  sendMissingOpsToWorker(workerStateVector) {
    const update = this._doc.updateSince(workerStateVector);
    if (!update) return 0;
    this._doc.broadcastUpdate(update);
    return update.length;
  }

  /**
   * Resend a message straight to the worker — the missing-model self-heal's one-shot auto-retry
   * after resyncToWorker(). Deliberately bypasses the local sendMessage guards:
   * they already passed for the original send, and this must ride the same FIFO
   * worker channel immediately after the resync so the model config lands before
   * the resend is re-validated. No-op if the worker isn't ready.
   *
   * Carries the attachments, because the refused attempt consumed nothing: a
   * `no-model` send is bounced before the worker appends the user item, so the
   * refs are unreferenced rather than spent and the resend is the first thing to
   * record them.
   * @param {{content?: string, attachments?: Array<import('../utils/attachments.js').AssetRef>}} message - The pending message to resend.
   * @param {string|null} [threadItemId] - Target thread, or null for root.
   */
  resendToWorker(message, threadItemId = null) {
    if (this._workerManager.isWorkerReady(this.id)) {
      this._workerManager.sendMessage(this.id, message.content || '', threadItemId, message.attachments);
    }
  }

  // ========================================================================
  // CLEANUP AND DESTRUCTION
  // ========================================================================

  /**
   * Clean up resources when conversation is destroyed
   */
  destroy() {
    // Stop any active LLM processing
    if (this._llmState && this._llmState.isConversationProcessing(this.id)) {
      this._llmState.stop(this.id);
    }

    // Unregister from LLM state — this tears down the per-conversation Yjs
    // metadata observer registered in startStatusObserver(). Without it the observer
    // (and its captured conversation) leak for the app's lifetime.
    this._llmState?.unregisterConversation?.(this.id);


    // Clean up all local context items
    this._rootMessageThread.contextItems.forEach(contextItem => {
      if (contextItem && typeof contextItem.destroy === 'function') {
        contextItem.destroy();
      }
    });

    // Wake up any waiting loops so they can exit
    this._emitStateChange();

    // Clean up Yjs observers before destroying doc
    this._yjsCleanup?.();
    this._yjsCleanup = null;
    this._heldSendFlag.destroy();

    // Clean up Y.Doc (includes sync manager cleanup)
    if (this._doc) {
      this._doc.destroy();
    }

    // No need to clear items - destroy() is final cleanup, worker will be terminated
  }

}

// Export class
export default Conversation;
