//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * @typedef {object} FooterState
 * @property {boolean} isProcessing - LLM is actively processing (includes "waiting for user approval" — in that case statusMessage describes the wait)
 * @property {boolean} canContinue - Whether continue is possible (has messages)
 * @property {string} [statusMessage] - Optional status message when processing
 * @property {boolean} [showSpinner] - Whether to show the spinner animation (default true)
 * @property {string} [nextSteps] - Optional next steps guidance
 * @property {boolean} [showDuplicateTab] - Whether to show the duplicate tab button (root thread only)
 * @property {boolean} [showHistory] - Whether this footer offers the conversation's Undo/Redo (root thread only)
 * @property {boolean} [duplicating] - A duplicate of this conversation is in flight: the duplicate button is disabled and reads "Duplicating…"
 * @property {string} [busyItemMessageId] - message-id of the busy thread item, enables clicking footer to select it
 * @property {boolean} [politePending] - A polite stop (Pause) covering this column is still winding its work down: render the Pause button active
 * @property {boolean} [politePaused] - A Pause covering this column has landed: this thread is at rest and runs nothing until it is lifted
 * @property {number} [runningTools] - How many tool-actions are executing right now; drives the spinner's club count
 * @property {number} [throughput] - Output tokens per second right now (0 when nothing is streaming); drives the spinner's speed
 * @property {number|null} [toolWaitMs] - How long the longest-running tool call has been running, or null when none is; drives the spinner's tool-wait ramp
 * @property {number} [lastActivityAt] - When the thread last changed, Unix ms; 0 or absent hides the timestamp
 * @property {number} [lastTurnMs] - How long the thread's last turn worked; under a second, or absent, is not shown
 */

/**
 * ConversationFooter - footer element at the end of a conversation.
 *
 * Token counts are read on-demand from the transaction blob of the most recent
 * round-trip in this thread that measured its own prompt — usually the last
 * one, walking back past round-trips that reported no input usage, but never
 * past the thread's last fold (see findMeasuringTxnIds and
 * MAX_ANCHOR_LOOKBACK). Before a first round-trip, and between a fold and the
 * next one, the meter states an estimate instead. Nothing is persisted in Yjs:
 * the blob on disk is the only record. A small per-element cache keyed by
 * transactionId avoids refetching on every items-array event, and holds null
 * for a blob that resolved with nothing to report so it is asked for once.
 *
 * ## Status-only mode
 *
 * A column that shows a folded tool run (see `setStatusOnly`) is a lens on part
 * of a thread, not a thread: every idle-row control acts on the whole thread and
 * the token meter counts the whole thread, so both would lie about what the
 * column shows. In that mode the footer keeps only the status line — which its
 * owner scopes to the run's own rows — and disappears entirely when the run is
 * settled.
 */
import JugglerElement from './juggler-element.js';
import { CONTEXT_BREAKDOWN_REQUESTED_EVENT } from './juggler-nudge.js';
import { findRoundTripTxnIds, findMeasuringTxnIds, findLastRoundTripItemId, findFirstRoundTripTxnId } from '../utils/transaction-anchor.js';
// How many round-trips back the meter looks for one that measured its prompt,
// and how a blob's reading is taken — shared with getConversationUsage, so the
// meter and what an extension is told cannot disagree.
import { MAX_ANCHOR_LOOKBACK, contextReadingFromBlob, conversationCost } from '../model/conversation-usage.js';
import { formatDuration, formatRelativeDateTime } from '../utils/format.js';
import { modelEntryFor, reportSpinnerWork } from '../utils/spinner-work.js';
import { openSettings } from '../services/settings-launcher.js';
import { conversationLogFile, listLogs } from '../services/settings-api.js';
import { canPinSource, pinSource } from '../utils/properties-panel-helpers.js';
import { FORK_SVG, UNDO_SVG, REDO_SVG } from '../utils/icons.js';
import { historyState, HISTORY_BUSY_TITLE } from '../utils/conversation-history.js';
import { applyChromeHide, followChromeHide } from '../utils/strategy-chrome.js';
import { createCopyButton } from '../../sdk/lib/copy-button.js';
import { conversationToMarkdown } from '../utils/conversation-markdown.js';
import { t } from '../../sdk/lib/i18n.js';
import { escapeHtml } from '../../sdk/lib/html.js';
import { TapGuard } from '../utils/tap-guard.js';
import { contextBreakdown } from '../services/context-breakdown.js';
import { toggleContextBreakdown } from './context-breakdown-popover.js';
import { estimateStartCost } from '../services/start-cost.js';
import providersCache from '../services/providers-cache.js';
import { reportFact } from '../services/guidance/facts.js';
import { runningSince } from '../services/guidance/turn-clock.js';

const TOKEN_UPDATE_DEBOUNCE_MS = 2000;

/**
 * The longest a run of events may postpone the render they are coalescing.
 *
 * The debounce above is restarted by every event that reaches the meter, and
 * during a turn that is every status frame — so without a ceiling the render is
 * not delayed but abandoned, and the meter shows the previous turn's number for
 * as long as the conversation stays busy. Bounding it at twice the debounce keeps
 * the coalescing (one render per two seconds of quiet, one per four of noise)
 * while making the staleness finite, which is the part that was missing.
 *
 * Exported because a test asserts the ceiling is honoured, and a copy of the
 * number in the test is a copy that drifts.
 */
export const TOKEN_UPDATE_MAX_WAIT_MS = 2 * TOKEN_UPDATE_DEBOUNCE_MS;

/**
 * How long to wait before asking again for a transaction blob that was not on
 * disk yet, and how many times. The worker stamps `transactionId` on the
 * streaming assistant item before it saves the blob at end-of-turn, so the
 * first ask for the newest anchor can arrive in the gap between the two — a
 * gap measured in milliseconds, which is why the wait is short and the cap is
 * low. Past the cap the round-trip simply never saved one (a turn that errored
 * or was cancelled), and the meter walks back to an older anchor instead.
 */
const BLOB_RETRY_DELAY_MS = 250;
const MAX_BLOB_RETRIES = 6;


/** Magnifier over a document: inspect this conversation's log file. */
const LOG_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M458-280q18 0 35.5-4.5T526-298l98 98 56-56-98-98q9-15 13.5-32.5T600-422q0-58-41-98t-99-40q-58 0-99 41t-41 99q0 58 40 99t98 41Zm2-80q-25 0-42.5-17.5T400-420q0-25 17.5-42.5T460-480q25 0 42.5 17.5T520-420q0 25-17.5 42.5T460-360ZM240-80q-33 0-56.5-23.5T160-160v-640q0-33 23.5-56.5T240-880h320l240 240v480q0 33-23.5 56.5T720-80H240Zm280-520v-200H240v640h480v-440H520ZM240-800v200-200 640-640Z"/></svg>';

class ConversationFooter extends JugglerElement {
  /** @type {import('../model/message-thread.js').default} */
  _messageThread = /** @type {any} */ (null);
  /** @type {(() => void)|null} */
  _unsubscribe = null;
  /**
   * Unsubscribe from the LLMState status-observer feed. Separate from
   * `_unsubscribe` (session events): the status observer fires on every
   * mid-turn usage update, driving the live-growing meter without the 2s
   * event debounce.
   * @type {(() => void)|null}
   */
  _statusUnsubscribe = null;

  /**
   * Cache of resolved transaction-blob token totals, keyed by
   * transactionId. Lookups are global to the element instance
   * (same conversation for the element's lifetime, so no key
   * collision risk). `cachedTokens` is null when the blob carries no
   * cache figure — the provider reported none for that call, which is
   * unknown rather than a miss.
   * @type {Map<string, {inputTokens: number, cachedTokens: number|null, inputTokensApproximate: boolean}|null>}
   * @private
   */
  _blobTokenCache = new Map();

  /**
   * Where each cached round-trip's tokens went, keyed like _blobTokenCache and
   * worked out from the blob's input as it loads, so the input itself (which
   * can run to megabytes) is not held. Null for a round-trip whose input was
   * not kept. `ownContextBy` is who the provider says adds context of its own.
   * @type {Map<string, {breakdown: import('../services/context-breakdown.js').ContextBreakdown, ownContextBy: string, modelKnown: boolean, firstRoundTrip: object|null}|null>}
   * @private
   */
  _blobBreakdownCache = new Map();

  /**
   * The start cost last worked out for a thread with no round-trip yet
   * (_requestStartCost), or null before one lands.
   * @type {{breakdown: import('../services/context-breakdown.js').ContextBreakdown, ownContextBy: string}|null}
   * @private
   */
  _startCost = null;

  /** @type {boolean} @private - A start-cost estimate is running. */
  _startCostRunning = false;

  /** @type {boolean} @private - A refresh asked for one while it ran, so it runs once more. */
  _startCostAgain = false;

  /**
   * What this thread's first round-trip measured (services/context-breakdown.js),
   * for a later one to be broken down with: what its provider adds of its own
   * (`ownContext`, 0 when it could not measure it), and what its setup's
   * estimates were scaled by (`fixedScale`, 0 when it could not measure it).
   * `ownContextBy` is who the reading took to add context of its own: a
   * reading taken on another answer to that is taken again. Null until read.
   * Never carried from another conversation.
   * @type {{ownContext: number, fixedScale: number, ownContextBy: string}|null}
   * @private
   */
  _firstRoundTrip = null;

  /** @type {boolean} @private - The first round-trip is being read for _firstRoundTrip. */
  _measuringFirstRoundTrip = false;

  /** @type {boolean} @private - Waiting on the settled provider list to refresh the meter (_recheckWhenProvidersReady). */
  _awaitingProviders = false;

  /**
   * Transaction id currently being fetched, or empty string.
   * Used to avoid stacking duplicate in-flight fetches.
   * @type {string}
   * @private
   */
  _pendingTxnId = '';

  /**
   * The round-trip whose blob the meter last rendered, or '' when it rendered
   * none. The token pill opens this round-trip, which after a walk back past
   * unmeasured calls is not the newest.
   * @type {string}
   * @private
   */
  _anchorTxnId = '';

  /**
   * How many times each transaction has been asked for and come back with no
   * blob on disk yet, so the retry below can give up rather than ask forever
   * about a round-trip that never saved one.
   * @type {Map<string, number>}
   * @private
   */
  _blobRetries = new Map();

  /**
   * Pending blob re-ask timer, or undefined. One at a time: the meter only ever
   * waits on its newest anchor.
   * @type {number|undefined}
   * @private
   */
  _blobRetryTimer = undefined;

  /**
   * The most recent live usage reading of the turn in flight, or null when no
   * turn is running or none has been reported yet.
   *
   * A live reading is a snapshot, not a feed: the worker stamps it from a
   * provider usage chunk once per round-trip and the next status frame deletes
   * it again, so for most of a multi-step turn there is nothing to read. This
   * holds the last one across those gaps. Dropping back to the previous turn's
   * blob instead makes the meter alternate between two numbers — and between
   * two shapes, since the blob path can also carry a cache figure — for the
   * length of the turn.
   * @type {{inputTokens: number, cachedTokens: number|null}|null}
   * @private
   */
  _lastLiveUsage = null;

  /**
   * Memoised effective model config for this column's thread: `undefined` until
   * resolved, then the config or null. Resolving it walks the thread tree (see
   * _threadModelEntry), which is far too much work to repeat on a status tick.
   * Invalidated on rebind and on any conversation change, since the override it
   * reads lives in the document.
   * @type {any}
   * @private
   */
  _threadModelConfig = undefined;

  /**
   * Debounce timer for event-driven token refreshes. Conversation/status
   * updates can arrive many times per second while the LLM streams; delaying
   * the refresh keeps the last stable count visible instead of briefly
   * clearing it on each transaction-blob cache miss.
   * @type {number|undefined}
   * @private
   */
  _tokenUpdateTimer = undefined;

  /**
   * When the burst of events currently being coalesced began, so that later ones
   * can delay the render up to TOKEN_UPDATE_MAX_WAIT_MS and no further.
   * @type {number|undefined}
   * @private
   */
  _tokenUpdateBurstStartedAt = undefined;

  /**
   * When the pending coalesced render is due (Date.now() time); read only while
   * one is pending, so an event that cannot move it later leaves it alone.
   * @type {number}
   * @private
   */
  _tokenUpdateDueAt = 0;

  /**
   * Status-only mode: the footer is reduced to the status line (see the class
   * comment). Set by the owning column, and applied structurally by
   * `_applyStatusOnly` rather than on every `update()` tick.
   * @type {boolean}
   * @private
   */
  _statusOnly = false;

  /**
   * The meter's last reading, as the guidance slot is told it.
   * @type {{total: number, budget: number}|null}
   * @private
   */
  _nudgeTokens = null;

  /**
   * Whether the last update() was of a running turn, as the guidance slot is told it.
   * @type {boolean}
   * @private
   */
  _nudgeBusy = false;

  /**
   * When this footer saw the running turn begin, or null between turns.
   * @type {number|null}
   * @private
   */
  _turnSeenAt = null;

  /**
   * Metadata observer watching `undoState` while the Undo offer is showing,
   * so the offer can retire the moment its undo entry stops being the one
   * `undo()` would pop. Attached on show, detached on hide — an offer is rare
   * and short-lived, so there is nothing to observe the rest of the time.
   * @type {((event: any) => void)|null}
   * @private
   */
  _undoObserver = null;

  /**
   * `undoState.seq` of the undo entry the visible offer refers to, or null
   * while the offer is still waiting to see it (the delete's own frame has not
   * synced back yet). See `_showUndoOffer`.
   * @type {number|null}
   * @private
   */
  _undoOfferSeq = null;

  /**
   * Whether the owner asked this footer to offer Undo/Redo (`showHistory`).
   * @type {boolean}
   * @private
   */
  _showHistory = false;

  /**
   * Metadata observer keeping the Undo/Redo buttons current: `undoState` says
   * what there is to step through, `processingState` whether a turn has them
   * locked. Attached only while this footer, in the document, offers them —
   * one footer per conversation does — and detached with its listeners.
   * @type {((event: any) => void)|null}
   * @private
   */
  _historyObserver = null;

  /**
   * Whether the markup has been written. See connectedCallback.
   * @type {boolean}
   * @private
   */
  _built = false;

  /**
   * Stops following the thread's strategy for the hidden-controls mark; null
   * while not following.
   * @type {(() => void)|null}
   * @private
   */
  _unfollowChromeHide = null;

  /**
   * Guards the footer's buttons against stray finger taps: a button that has
   * only just appeared ignores taps for a moment, and Stop, Continue, Resume
   * and Duplicate need a second tap to confirm. Touch only — see
   * utils/tap-guard.js.
   * @type {TapGuard}
   * @private
   */
  _tapGuard = new TapGuard(this);

  disconnectedCallback() {
    super.disconnectedCallback();
    this._tapGuard.detach();
    // Re-assignable (setMessageThread drops and re-takes them), so fields rather
    // than addCleanup registrations.
    this._stopListening();
    this._stopChromeHide();
    this._hideUndoOffer();
    this._cancelDeferredTokenDisplayUpdate();
    this._cancelBlobRetry();
  }

  /**
   * Set the message thread, and follow its session and status feeds for token
   * refresh while the footer is in the document.
   * @param {import('../model/message-thread.js').default} mt
   */
  setMessageThread(mt) {
    this._stopListening();
    // Only a real change of thread retires the Undo offer or discards what the
    // meter has measured. A column re-hands its footer the thread it already
    // has on every rebuild — and a sub-thread column re-hands it in a NEW
    // wrapper object every time, so object identity cannot be the test. A
    // rebuild runs on any conversation:changed, which includes the undoState
    // frame the offer is waiting for to arm itself, and every status frame of a
    // running turn. Treating a re-hand as a change of thread would mean the
    // offer can never outlive the delete that raised it, and the meter is reset
    // to the previous turn's blob several times a second for the length of a
    // turn — visibly, as a count that alternates between two numbers.
    if (!this._isOwnThread(mt)) {
      this._stopChromeHide();
      this._hideUndoOffer();
      // A genuine recycle across threads (or across conversations). The
      // per-txnID cache and the held live reading both describe the thread being
      // left: txnIDs are globally unique so no entry can be served under the
      // wrong key, but both would be served to the wrong footer for one tick
      // before the new fetch lands.
      this._blobTokenCache.clear();
      this._blobBreakdownCache.clear();
      this._pendingTxnId = '';
      this._blobRetries.clear();
      this._lastLiveUsage = null;
      this._nudgeTokens = null;
      this._startCost = null;
      this._firstRoundTrip = null;
      this._measuringFirstRoundTrip = false;
      this._cancelBlobRetry();
    }
    this._cancelDeferredTokenDisplayUpdate();
    // Cheap to re-resolve once per rebind, and the thread being handed over may
    // sit somewhere else in the tree entirely.
    this._threadModelConfig = undefined;
    this._messageThread = mt;
    if (this.isConnected) this._listen();
    this._updateTokenDisplay();
    this._syncNudge();
    this._syncHistory();
  }

  /**
   * Stop following the strategy for the hidden-controls mark.
   * @private
   */
  _stopChromeHide() {
    this._unfollowChromeHide?.();
    this._unfollowChromeHide = null;
  }

  /** @private */
  _stopListening() {
    this._unsubscribe?.();
    this._unsubscribe = null;
    this._statusUnsubscribe?.();
    this._statusUnsubscribe = null;
    this._unobserveHistory();
  }

  /**
   * Stop keeping the Undo/Redo buttons current. Safe to call when not
   * observing; `_historyObserver` is non-null exactly while observing.
   * @private
   */
  _unobserveHistory() {
    if (!this._historyObserver) return;
    this._messageThread?.conversation?.unobserveMetadata(this._historyObserver);
    this._historyObserver = null;
  }

  /**
   * Follow the thread's session events and its conversation's status feed. A
   * no-op without a thread or while already listening.
   * @private
   */
  _listen() {
    const mt = this._messageThread;
    // The controls the conversation's strategy hides (MANIFEST.ui.hide), as a
    // mark the core stylesheet reads: see utils/strategy-chrome.js. Followed
    // once per logical thread (a rebuild re-hands the same thread in a new
    // wrapper), and re-applied on each re-hand.
    if (!this._unfollowChromeHide) this._unfollowChromeHide = followChromeHide(this, () => this._messageThread);
    else applyChromeHide(this, mt);
    if (!mt || this._unsubscribe || this._statusUnsubscribe) return;
    const conversation = mt.conversation;
    const session = conversation?.session;
    if (session) {
      this._unsubscribe = session.subscribe((/** @type {any} */ event) => {
        if (event.type === 'conversation:context-window-updated' && event.data === conversation) {
          this._scheduleTokenDisplayUpdate();
        } else if (event.type === 'conversation:changed') {
          // A model override lives in the document, so a document change is
          // the event that can invalidate the resolved model.
          this._threadModelConfig = undefined;
          this._scheduleTokenDisplayUpdate();
        } else if (event.type === 'conversation:items-removed'
          && this._isOwnThread(event.data?.messageThread)) {
          // The delete happened in THIS column, whose end is now exactly
          // where the removed items used to be.
          this._showUndoOffer(event.data.removed);
        }
      });
    }
    // Mid-turn usage updates arrive on the LLMState status feed (one tick per
    // usage chunk). For a provider that streams authoritative per-step usage
    // we refresh the meter immediately — not through the 2s event debounce —
    // so the bar visibly grows as the turn proceeds. The callback is cheap
    // when nothing changed (token-display.setUsage no-ops on equal input).
    if (conversation) {
      this._statusUnsubscribe = conversation.onStatusChange(() => {
        // Only models that stream authoritative per-step usage drive the meter
        // from this feed; for the rest the meter stays on the blob anchor
        // refreshed by the (debounced) session events, so skip the per-tick work.
        if (this._modelStreamsLiveUsage()) this._updateTokenDisplay();
      });
    }
  }

  /**
   * Reduce this footer to the status line, or restore the full footer.
   *
   * Set by a column that displays a folded tool run: the run's rows belong to
   * the thread one column to the left, which this column shares, so Continue,
   * Duplicate and Add Context Item would all act on that thread from inside a
   * lens on five of its rows, and the token meter would report the
   * thread's context for a handful of tool calls. Only the status line survives,
   * because the owner scopes it to the run (conversation-area.updateFooter).
   * @param {boolean} on - True for status-only, false for the full footer.
   */
  setStatusOnly(on) {
    on = !!on;
    if (this._statusOnly === on) return;
    this._statusOnly = on;
    this._applyStatusOnly();
    if (!on) this._updateTokenDisplay();
    this._syncNudge();
    this._syncHistory();
  }

  /**
   * Show or hide the parts status-only mode removes. Called on every change of
   * the mode and once on connection, since the markup is built there and a
   * column can set the mode before this element is in the DOM.
   * @private
   */
  _applyStatusOnly() {
    const on = this._statusOnly;
    this.toggleAttribute('status-only', on);
    const tokenDisplay = this.querySelector('token-display');
    // The meta row goes with the meter it carries — an empty row left standing
    // would still take its share of the footer's gap.
    for (const el of [tokenDisplay, this.querySelector('.footer-meta'),
      this.querySelector('.footer-pause-btn'), this.querySelector('.footer-stop-btn')]) {
      el?.classList.toggle('hidden', on);
    }
    if (on) {
      // No meter to keep current, and no in-flight refresh worth landing.
      this._cancelDeferredTokenDisplayUpdate();
      this._cancelBlobRetry();
      /** @type {any} */ (tokenDisplay)?.clear?.();
    } else {
      // The status-only footer hides itself while its run is settled; a full
      // footer is always present.
      this.classList.remove('hidden');
    }
  }

  /**
   * Whether `mt` addresses the same thread this footer is already bound to.
   *
   * Compared by container rather than by wrapper identity: a column builds a
   * fresh MessageThread wrapper for a sub-thread on every rebuild (the root
   * thread is the one that keeps its wrapper), so wrapper identity would report
   * a change on every rebuild of a thread column while the thread on screen
   * never moved. The container is the thread's Y.Array, which is the thread.
   * @param {import('../model/message-thread.js').default|null|undefined} mt
   * @returns {boolean} True when `mt` is the thread this footer is showing.
   * @private
   */
  _isOwnThread(mt) {
    if (!mt || !this._messageThread) return false;
    return mt.container === this._messageThread.container
      && mt.conversation === this._messageThread.conversation;
  }

  /**
   * Offer to undo a delete that just removed items from this column.
   *
   * The offer is a promise about ONE undo entry, but `undo()` pops whatever is
   * on top of a stack the worker owns and every client of this conversation
   * shares. So the offer arms itself against `undoState.seq`: the first frame
   * it sees is the delete's own, and any later change means the top of the
   * stack is some other operation now — at which point the offer retires
   * rather than reverse something the user never asked about. Adopting the
   * wrong frame (a remote edit racing the delete) can only retire the offer
   * early; it can never point it at the wrong entry.
   * @param {number} removed - How many items the delete took out
   * @private
   */
  _showUndoOffer(removed) {
    // A group column shares its parent's thread, so a delete there reaches both
    // footers. The offer belongs to the column the span was listed in, not to a
    // lens on a handful of its rows — and a status-only footer hides itself
    // between runs, which would take the offer with it.
    if (this._statusOnly) return;
    const row = this.querySelector('.footer-undo-offer');
    const conversation = this._messageThread?.conversation;
    if (!row || !conversation) return;

    const label = this.querySelector('.footer-undo-text');
    if (label) label.textContent = t('{count, plural, one {# item removed} other {# items removed}}', { count: removed });
    row.classList.remove('hidden');
    this._undoOfferSeq = null;

    if (!this._undoObserver) {
      this._undoObserver = (/** @type {any} */ event) => {
        if (!event.keysChanged?.has?.('undoState')) return;
        const undoState = conversation.getMetadata('undoState');
        const seq = undoState && typeof undoState === 'object' && 'seq' in undoState && typeof undoState.seq === 'number' ? undoState.seq : null;
        if (this._undoOfferSeq === null) this._undoOfferSeq = seq;
        else if (seq !== this._undoOfferSeq) this._hideUndoOffer();
      };
      conversation.observeMetadata(this._undoObserver);
    }
  }

  /**
   * Retire the Undo offer and stop watching the undo stack. Safe to call when
   * no offer is showing; `_undoObserver` is non-null exactly while one is.
   * @private
   */
  _hideUndoOffer() {
    this.querySelector('.footer-undo-offer')?.classList.add('hidden');
    this._undoOfferSeq = null;
    if (this._undoObserver) {
      this._messageThread?.conversation?.unobserveMetadata(this._undoObserver);
      this._undoObserver = null;
    }
  }

  /**
   * Show the conversation's Undo/Redo where they belong, and as they stand.
   *
   * They step through the whole conversation's document, so they are offered
   * once — on the root thread's footer — and always there, disabled when there
   * is nothing to step through, so the pair stays where the eye learnt to find
   * it and the buttons beside it never shift. A running turn anywhere in the
   * document disables them too, and says so; the shortcuts
   * (header-controls.js) obey the same lock.
   * @private
   */
  _syncHistory() {
    const group = this.querySelector('.footer-history');
    if (!group) return;
    const conversation = this._messageThread?.conversation;
    const offered = this._showHistory && !this._statusOnly && !!conversation;
    group.classList.toggle('hidden', !offered);
    if (!offered) {
      this._unobserveHistory();
      return;
    }
    // Watched only while offered and in the document: disconnectedCallback
    // detaches it, and connectedCallback syncs (so re-attaches) again.
    if (!this._historyObserver && this.isConnected) {
      this._historyObserver = (/** @type {any} */ event) => {
        if (event.keysChanged?.has?.('undoState') || event.keysChanged?.has?.('processingState')) {
          this._syncHistory();
        }
      };
      conversation.observeMetadata(this._historyObserver);
    }
    const { busy, canUndo, canRedo } = historyState(conversation);
    // Written only on a change, so a resting button stays a stable click
    // target between the many metadata frames of a running turn (see setText
    // in update()).
    for (const [button, can, name] of /** @type {const} */ ([
      [group.querySelector('.footer-history-undo'), canUndo, t('Undo')],
      [group.querySelector('.footer-history-redo'), canRedo, t('Redo')],
    ])) {
      const el = /** @type {HTMLButtonElement|null} */ (button);
      if (!el) continue;
      if (el.disabled !== !can) el.disabled = !can;
      const title = busy ? t(HISTORY_BUSY_TITLE) : name;
      if (el.title !== title) el.title = title;
    }
  }

  /**
   * The WS-pushed provider-list entry for the model THIS column's thread will
   * actually run, or null when it cannot be resolved.
   *
   * Resolved through the thread, not the conversation: a thread may override its
   * model, and a sub-thread inherits by walking up the parent chain. The
   * conversation's own `modelConfig` is the ROOT thread's, so asking it is
   * asking a different thread what this column is running.
   * @returns {any} The model entry from the provider list, or null.
   * @private
   */
  _threadModelEntry() {
    // Resolving the config walks up the thread tree, and each step materialises
    // a Y.Array — while the provider lookup below is a scan of a handful of
    // entries. The status feed asks this question on every tick of every
    // running turn, so the walk is held and the lookup is not: a provider list
    // that arrives or changes is picked up on the next tick, as it was before,
    // without re-walking the document to learn nothing.
    if (this._threadModelConfig === undefined) {
      this._threadModelConfig = this._messageThread?.getEffectiveModelConfig?.() || null;
    }
    return modelEntryFor(this._threadModelConfig);
  }

  /**
   * Whether this thread's model streams authoritative per-step input usage
   * (provider capability, surfaced per model on the WS-pushed provider list).
   * Only such models drive the live-growing meter; others keep the end-of-turn
   * blob anchor.
   * @returns {boolean} True when this thread's model reports live per-step usage.
   * @private
   */
  _modelStreamsLiveUsage() {
    return !!this._threadModelEntry()?.streamsLiveUsage;
  }

  /**
   * Schedule an event-driven token refresh after a quiet period.
   * @private
   */
  _scheduleTokenDisplayUpdate() {
    const now = Date.now();
    if (this._tokenUpdateTimer === undefined) this._tokenUpdateBurstStartedAt = now;
    // Events arriving closer together than the debounce may keep pushing the
    // render back, but only to the ceiling — past that the burst has had its
    // coalescing and the meter is owed a number.
    const dueAt = Math.min(now + TOKEN_UPDATE_DEBOUNCE_MS,
      (this._tokenUpdateBurstStartedAt ?? now) + TOKEN_UPDATE_MAX_WAIT_MS);
    // An event asking for the moment already pending leaves that render where it
    // is. Cancelling and re-arming it for the same moment would let a stream of
    // events that keeps landing first — as they do whenever this page's timers
    // run late and come due together — postpone it past the ceiling. An earlier
    // moment (a burst whose ceiling has come) re-arms, so the render is never
    // later than its burst's ceiling.
    if (this._tokenUpdateTimer !== undefined && dueAt === this._tokenUpdateDueAt) return;
    this._cancelDeferredTokenDisplayUpdate();
    this._tokenUpdateDueAt = dueAt;
    const delay = Math.max(0, dueAt - now);
    this._tokenUpdateTimer = window.setTimeout(() => {
      // Cleared first, so the next event opens a new burst rather than inheriting
      // a ceiling this one has already spent.
      this._tokenUpdateTimer = undefined;
      this._updateTokenDisplay();
    }, delay);
  }

  /**
   * Drop the coalesced render, and nothing else.
   *
   * Deliberately not the blob re-ask, which is a different question: this one is
   * "draw again shortly", the re-ask is "the data to draw has not arrived".
   * Every conversation:changed comes through _scheduleTokenDisplayUpdate, which
   * begins by cancelling — so cancelling the re-ask here would mean a
   * conversation that keeps changing repeatedly takes away the one thing that
   * would fetch the number, while the render it substitutes finds the same empty
   * cache and restarts the wait. During a turn, when every status frame is a
   * conversation:changed, that leaves the meter blank for as long as the turn
   * lasts, and on a busy conversation for good.
   * @private
   */
  _cancelDeferredTokenDisplayUpdate() {
    if (this._tokenUpdateTimer !== undefined) {
      window.clearTimeout(this._tokenUpdateTimer);
      this._tokenUpdateTimer = undefined;
    }
  }

  /**
   * Drop a pending re-ask, for the cases where there will be nothing to draw it
   * on: the element is going away, or the thread it was fetched for is.
   * @private
   */
  _cancelBlobRetry() {
    if (this._blobRetryTimer !== undefined) {
      window.clearTimeout(this._blobRetryTimer);
      this._blobRetryTimer = undefined;
    }
  }

  /**
   * Async-fetch the transaction blob for `txnId` (no-op if already
   * cached or in flight); once it resolves, cache what it says and
   * re-render so the footer picks it up.
   * @private
   * @param {string} txnId
   */
  async _ensureBlobLoaded(txnId) {
    if (!txnId) return;
    if (this._blobTokenCache.has(txnId)) return;
    if (this._pendingTxnId === txnId) return;
    const thread = this._messageThread;
    const convId = thread?.conversation?.id;
    if (!convId) return;
    this._pendingTxnId = txnId;
    let resolved = false;
    try {
      const { default: workerManager } = await import('../services/worker-manager.js');
      const blob = /** @type {any} */ (await workerManager.getTransaction(convId, txnId));
      // A blob that is not on disk is not an answer. The worker stamps
      // transactionId on the streaming assistant item BEFORE SaveBlob runs at
      // end-of-turn, so the first fetch of the newest anchor can race the save;
      // leaving the cache empty lets the next conversation:changed event retry.
      if (blob && typeof blob === 'object') {
        // A blob that exists and reports no input tokens IS an answer: that
        // round-trip never measured its prompt. Caching the absence (null) is
        // what lets the meter walk past it to one that did — and what stops the
        // fetch repeating on every event for the life of the footer, which for
        // a megabyte-sized failed-turn blob is not a free thing to repeat.
        this._blobTokenCache.set(txnId, contextReadingFromBlob(blob));
        this._blobBreakdownCache.set(txnId, this._breakdownFromBlob(blob, thread));
        resolved = true;
      }
    } catch {
      // Network/RPC failure — don't cache. Next render retries.
    } finally {
      if (this._pendingTxnId === txnId) this._pendingTxnId = '';
      // Still alive, and still showing the thread this answer is about. Asked by
      // container rather than by wrapper identity, for the reason `_isOwnThread`
      // gives: a column rebuild mints a fresh MessageThread around the same
      // Y.Array, so identity would throw the answer away because the view
      // repainted while it was in flight.
      if (this.isConnected && this._isOwnThread(thread)) {
        if (resolved) {
          this._updateTokenDisplay();
        } else {
          this._retryBlobLoad(txnId, thread);
        }
      }
    }
  }

  /**
   * Where a round-trip's tokens went, from its blob: what it sent, set against
   * what its provider reported (services/context-breakdown.js).
   *
   * Who adds context of their own is asked of the round-trip's own model, not
   * the thread's current one: a conversation switched to another model since
   * still has this round-trip's numbers on the meter until its next turn.
   * @param {any} blob - A parsed transaction blob.
   * @param {import('../model/message-thread.js').default|null} thread - The thread it belongs to.
   * The answer is provisional while the provider list does not know the
   * model (`modelKnown` false): {@link _recheckProvisionalBreakdown} works it
   * out again once it does.
   * @returns {{breakdown: import('../services/context-breakdown.js').ContextBreakdown, ownContextBy: string, modelKnown: boolean, firstRoundTrip: object|null}|null} The breakdown, or null when the blob kept no input.
   * @private
   */
  _breakdownFromBlob(blob, thread) {
    const input = blob?.input;
    if (!input) return null;
    const entry = modelEntryFor(blob.modelConfig) || this._threadModelEntry();
    const ownContextBy = String(entry?.ownContextBy || '');
    if (this._firstRoundTrip && this._firstRoundTrip.ownContextBy !== ownContextBy) this._firstRoundTrip = null;
    const first = this._firstRoundTrip;
    const reading = contextReadingFromBlob(blob);
    const breakdown = contextBreakdown({
      systemPrompt: input.systemPrompt || '',
      tools: input.tools || [],
      messages: input.messages || [],
      contextItems: thread?.contextItems || [],
      reportedTokens: reading && !reading.inputTokensApproximate ? reading.inputTokens : 0,
      addsOwnContext: !!ownContextBy,
      measuredOverhead: first?.ownContext ?? 0,
      fixedScale: first?.fixedScale ?? 0,
    });
    if (!entry) this._recheckWhenProvidersReady();
    if (!breakdown.approximate && breakdown.fixedScale === undefined) this._measureFirstRoundTrip(ownContextBy);
    return { breakdown, ownContextBy, modelKnown: !!entry, firstRoundTrip: first };
  }

  /**
   * Read this thread's first round-trip for what a later one is broken down
   * with: what its provider adds of its own, and how far the setup's estimates
   * were off. Only that round-trip, with no conversation yet to hide a gap in,
   * measures either; a later one's gap is mostly the estimate falling short of
   * the conversation (services/context-breakdown.js). Once read, the meter's
   * breakdown is worked out again with it.
   * @param {string} ownContextBy - Who the provider says adds context of its own; '' for none.
   * @private
   */
  async _measureFirstRoundTrip(ownContextBy) {
    const thread = this._messageThread;
    const convId = thread?.conversation?.id;
    const firstId = findFirstRoundTripTxnId(thread?.items);
    if (!convId || !firstId || this._firstRoundTrip !== null || this._measuringFirstRoundTrip) return;
    this._measuringFirstRoundTrip = true;
    /** @type {{ownContext: number, fixedScale: number, ownContextBy: string}|null} */
    let measured = null;
    try {
      const { default: workerManager } = await import('../services/worker-manager.js');
      const blob = /** @type {any} */ (await workerManager.getTransaction(convId, firstId));
      if (blob && typeof blob === 'object') {
        const input = blob.input;
        const reading = contextReadingFromBlob(blob);
        const b = input ? contextBreakdown({
          systemPrompt: input.systemPrompt || '',
          tools: input.tools || [],
          messages: input.messages || [],
          contextItems: thread?.contextItems || [],
          reportedTokens: reading && !reading.inputTokensApproximate ? reading.inputTokens : 0,
          addsOwnContext: !!ownContextBy,
        }) : null;
        measured = {
          ownContext: b?.overheadMeasured ? (b.parts.find((p) => p.kind === 'provider')?.tokens ?? 0) : 0,
          fixedScale: b?.fixedScale ?? 0,
          ownContextBy,
        };
      }
    } catch {
      // Unanswered: the next breakdown asks again.
    } finally {
      this._measuringFirstRoundTrip = false;
    }
    if (measured === null || !this.isConnected || !this._isOwnThread(thread)) return;
    this._firstRoundTrip = measured;
    this._updateTokenDisplay();
  }

  /**
   * Work out again a cached breakdown made on less than is known now: before
   * the provider list knew its model (without it, a provider that adds
   * context of its own is broken down as one that adds none), or before the
   * thread's first round-trip was read (what that provider adds, how far the
   * setup's estimates are off). Nothing else would ever correct either. The
   * round-trip is fetched again, since its input is not kept.
   * @private
   */
  _recheckProvisionalBreakdown() {
    const id = this._anchorTxnId;
    const cached = id ? this._blobBreakdownCache.get(id) : null;
    if (!cached) return;
    const modelNowKnown = !cached.modelKnown && !!this._threadModelEntry();
    const firstNowRead = !cached.breakdown.approximate && cached.breakdown.fixedScale === undefined
      && cached.firstRoundTrip !== this._firstRoundTrip;
    if (!modelNowKnown && !firstNowRead) return;
    this._blobTokenCache.delete(id);
    this._blobBreakdownCache.delete(id);
    void this._ensureBlobLoaded(id);
  }

  /**
   * Refresh the meter once the provider list is settled, for an answer that
   * was worked out without it. Asked at most once per footer.
   * @private
   */
  _recheckWhenProvidersReady() {
    if (this._awaitingProviders || providersCache.isReady()) return;
    this._awaitingProviders = true;
    void providersCache.waitForReady().then(() => {
      this._awaitingProviders = false;
      if (this.isConnected && this._messageThread) this._updateTokenDisplay();
    });
  }

  /**
   * This thread's context window: its own model's, falling back to the
   * conversation's while the provider list has not arrived.
   * @returns {number} The window, or 0 when unknown.
   * @private
   */
  _contextBudget() {
    return Number(this._threadModelEntry()?.contextWindow)
      || Number(this._messageThread?.conversation?.contextWindow) || 0;
  }

  /**
   * Open (or close) the breakdown of what the meter shows, with whatever is
   * known: the measured round-trip's parts; before any, the start cost; while
   * a turn runs, its live total over the parts from before it; and for a
   * round-trip whose input was not kept, its total alone. Answers the meter's
   * press and the heavy-setup hint's "See breakdown".
   */
  showContextBreakdown() {
    const pill = /** @type {HTMLElement|null} */ (this.querySelector('token-display'));
    const thread = this._messageThread;
    if (!pill || !thread) return;
    const measured = this._anchorTxnId ? this._blobBreakdownCache.get(this._anchorTxnId) ?? null : null;
    const reading = this._anchorTxnId ? this._blobTokenCache.get(this._anchorTxnId) ?? null : null;
    const entry = measured || (reading ? null : this._startCost);
    const live = thread.isProcessing ? this._lastLiveUsage : null;
    const total = live?.inputTokens || reading?.inputTokens || entry?.breakdown.total || 0;
    if (!entry && !(total > 0)) return;
    const hasRoundTrip = findMeasuringTxnIds(thread.items, 1).length > 0;
    const folded = !hasRoundTrip && findRoundTripTxnIds(thread.items, 1).length > 0;
    toggleContextBreakdown(pill, {
      breakdown: entry?.breakdown
        ?? { parts: [], total, fixed: 0, approximate: !!reading?.inputTokensApproximate },
      budget: this._contextBudget(),
      cached: live ? null : (reading?.cachedTokens ?? null),
      ownContextBy: entry?.ownContextBy ?? '',
      beforeFirstMessage: !measured && !reading && !!entry && !folded,
      liveTotal: live?.inputTokens ?? null,
      ...(hasRoundTrip ? { onShowTransaction: () => this._requestAnchorTransaction() } : {}),
      onManageMcp: () => openSettings('mcp'),
    });
  }

  /**
   * Ask the tab to open the round-trip the meter's numbers came from — after
   * a walk back past unmeasured calls, not necessarily the newest one. Only
   * the footer knows which item that is, so it names it and lets the tab do
   * the selecting.
   * @private
   */
  _requestAnchorTransaction() {
    const itemId = findLastRoundTripItemId(this._messageThread?.items, this._anchorTxnId)
      || findLastRoundTripItemId(this._messageThread?.items);
    if (!itemId) return;
    this.dispatchEvent(new CustomEvent('show-transaction-requested', {
      bubbles: true,
      composed: true,
      detail: { itemId }
    }));
  }

  /**
   * Ask again, shortly, for a blob that was not on disk yet.
   *
   * Nothing else will. The meter is driven entirely by events, and by the time
   * a turn has finished there may be no further `conversation:changed` to ride:
   * the render that would ask again is the one waiting on this answer, and the
   * debounced refresh that used to be the fallback is cancelled by the column
   * rebuild that follows every turn. Without this the number simply never
   * appears, and the only trace is a footer that stayed blank.
   * @private
   * @param {string} txnId
   * @param {import('../model/message-thread.js').default} thread
   */
  _retryBlobLoad(txnId, thread) {
    const attempts = (this._blobRetries.get(txnId) ?? 0) + 1;
    if (attempts > MAX_BLOB_RETRIES) return;
    this._blobRetries.set(txnId, attempts);
    if (this._blobRetryTimer !== undefined) window.clearTimeout(this._blobRetryTimer);
    this._blobRetryTimer = window.setTimeout(() => {
      this._blobRetryTimer = undefined;
      if (this.isConnected && this._isOwnThread(thread)) this._ensureBlobLoaded(txnId);
    }, BLOB_RETRY_DELAY_MS);
  }

  /** @private */
  _updateTokenDisplay() {
    // Status-only: no meter is shown, so don't fetch blobs to fill one.
    if (this._statusOnly) return;
    const thread = this._messageThread;
    const tokenDisplay = this.querySelector('token-display');
    if (!thread || !tokenDisplay) return;

    const conv = thread.conversation;

    // The window belongs to the model this thread runs. `conversation.
    // contextWindow` is resolved from the ROOT thread's model, so it is the
    // right answer for the root column and the wrong one for a sub-thread that
    // overrode its model — it would measure a large-window model's prompt
    // against a small-window model's limit. It stays as the fallback for when
    // the provider list has not arrived yet, which is the case it was already
    // covering.
    const budget = this._contextBudget();
    // This column's own thread: a meter measures one transcript, so a sibling's
    // turn must neither fill it nor blank it.
    const processing = !!thread.isProcessing;
    const streamsLive = this._modelStreamsLiveUsage();
    // The conversation's running cost, every thread included: the same figure
    // in every column, since a sub-thread's spend is the conversation's.
    const cost = conversationCost(conv);

    // A finished turn releases the reading that measured it: the next turn's
    // meter is the next turn's business, and the blob anchor is authoritative
    // the moment the turn ends.
    if (!processing) this._lastLiveUsage = null;

    // Live path: while a provider that reports authoritative per-step usage is
    // streaming, grow the meter against the running input total the worker has
    // stamped into this thread's processingState entry, rather than the frozen
    // previous-turn blob anchor.
    //
    // The reading is only present for the frame that carried a usage chunk —
    // every subsequent status frame deletes it — so the last one is held for
    // the rest of the turn. Only the stretch BEFORE the first chunk of a turn
    // falls through to the anchor: there the previous turn's number is the best
    // statement available, and it is the same number that was on screen a
    // moment ago. Once this turn has measured itself, its own number stands
    // until it measures itself again, and the turn's end hands over to the
    // blob.
    if (processing && streamsLive) {
      const live = conv?.llmState?.getLiveInputUsage?.(conv.id, thread.threadItemId)
        || this._lastLiveUsage;
      if (live) {
        this._lastLiveUsage = live;
        /** @type {any} */ (tokenDisplay).setUsage({
          total: live.inputTokens,
          cached: live.cachedTokens,
          budget,
          processing: true,
          cost,
        });
        this._setNudgeReading({ total: live.inputTokens, budget });
        return;
      }
    }

    // A provider that does not stream live per-step usage has no trustworthy
    // running count mid-turn — its only anchor is the previous turn's frozen
    // blob, which would sit visibly stale for the whole turn. Hide the meter
    // while such a turn runs; it reappears with the fresh count the moment the
    // turn ends (processing false → the anchor path below renders it).
    if (processing && !streamsLive) {
      /** @type {any} */ (tokenDisplay).clear();
      return;
    }

    // Anchor cache hit → render synchronously. Miss → kick a background
    // fetch and leave the existing display alone; clearing to zero while the
    // blob request is in flight causes the footer count to flicker/hide.
    //
    // The newest round-trip is the right anchor whenever it measured its own
    // prompt, and most do. One that did not — stopped before its provider
    // reported usage, or failed outright — has nothing to say about the size of
    // this conversation, and the conversation did not shrink because a turn was
    // interrupted. So the walk continues back to the most recent round-trip
    // that does have a number, and the meter states that.
    //
    // The walk never passes the thread's last fold: every round-trip before it,
    // and every one it kept in its tail, measured the history the fold took.
    const txnIds = findMeasuringTxnIds(this._messageThread?.items, MAX_ANCHOR_LOOKBACK);
    let anchor = null;
    this._anchorTxnId = '';
    if (txnIds.length === 0) {
      // Nothing has measured the thread as it stands — nothing has been sent
      // yet, or nothing since a fold: the meter states what the next request
      // will carry instead (token-display rule 9).
      this._requestStartCost();
      this._drawStartCost();
      return;
    }
    for (const id of txnIds) {
      if (!this._blobTokenCache.has(id)) {
        this._ensureBlobLoaded(id);
        return;
      }
      const resolved = this._blobTokenCache.get(id);
      if (resolved) {
        anchor = resolved;
        this._anchorTxnId = id;
        break;
      }
    }

    this._recheckProvisionalBreakdown();
    /** @type {any} */ (tokenDisplay).setBreakdown(this._blobBreakdownCache.get(this._anchorTxnId)?.breakdown ?? null);
    /** @type {any} */ (tokenDisplay).setUsage({
      total: anchor?.inputTokens ?? 0,
      cached: anchor?.cachedTokens ?? null,
      budget,
      processing,
      approximate: anchor?.inputTokensApproximate ?? false,
      cost,
    });
    this._setNudgeReading({ total: anchor?.inputTokens ?? 0, budget });
  }

  /**
   * Work the start cost out again, from the thread as it stands now.
   *
   * Asked on every refresh of a thread with no round-trip since its last fold
   * (none at all, at its start), never kept by key:
   * everything it is made of can move while the conversation is still empty
   * (its instruction files are seeded after the column first draws, its model
   * and strategy can change, MCP servers connect), and an answer worked out
   * once and kept is one that stays wrong until something rebuilds the view.
   * One estimate runs at a time; a refresh asked for meanwhile runs once more
   * after it, so the last answer drawn is from the thread's latest state.
   * @private
   */
  _requestStartCost() {
    const thread = this._messageThread;
    const conversation = thread?.conversation;
    if (!thread || !conversation || conversation.awaitingSetup || thread.isProcessing) return;
    if (this._startCostRunning) {
      this._startCostAgain = true;
      return;
    }
    this._startCostRunning = true;
    estimateStartCost(thread)
      .then((breakdown) => {
        if (!this._isOwnThread(thread)) return;
        this._startCost = { breakdown, ownContextBy: '' };
        this._drawStartCost();
      })
      // A failed estimate leaves the meter as it was; the next refresh asks again.
      .catch(() => {})
      .finally(() => {
        this._startCostRunning = false;
        if (!this._startCostAgain) return;
        this._startCostAgain = false;
        if (this.isConnected && this._messageThread) this._updateTokenDisplay();
      });
  }

  /**
   * Draw the start cost on the meter, while the thread has no round-trip since
   * its last fold and nothing is running; otherwise leave the meter to the
   * measured path. After a fold it is drawn as that (`folded`), not as a
   * first request.
   * @private
   */
  _drawStartCost() {
    const thread = this._messageThread;
    const tokenDisplay = /** @type {any} */ (this.querySelector('token-display'));
    if (!thread || !tokenDisplay || this._statusOnly) return;
    if (findMeasuringTxnIds(thread.items, 1).length > 0) return;
    const budget = this._contextBudget();
    this._setNudgeReading({ total: 0, budget });
    if (!this._startCost || thread.isProcessing || thread.conversation?.awaitingSetup) {
      tokenDisplay.clear();
      return;
    }
    const { breakdown } = this._startCost;
    // The reading stays at 0 while the estimate moves, so the hint is told of
    // each new one here rather than through _setNudgeReading.
    this._syncNudge();
    tokenDisplay.setBreakdown(breakdown);
    tokenDisplay.setUsage({
      total: breakdown.total,
      cached: null,
      budget,
      processing: false,
      approximate: true,
      estimate: true,
      folded: findRoundTripTxnIds(thread.items, 1).length > 0,
      cost: conversationCost(thread.conversation),
    });
  }

  /**
   * The context meter's last reading for this footer's thread, or null before
   * it has one. The column offers a hand-over from it (reply suggestions).
   * @returns {{total: number, budget: number}|null} The reading.
   */
  get contextReading() {
    return this._statusOnly ? null : this._nudgeTokens;
  }

  /**
   * The meter's reading, kept for the footer's guidance slot and the busy
   * spinner.
   * @param {{total: number, budget: number}} tokens
   * @private
   */
  _setNudgeReading(tokens) {
    const last = this._nudgeTokens;
    if (last && last.total === tokens.total && last.budget === tokens.budget) return;
    this._nudgeTokens = tokens;
    this._syncNudge();
    this._syncSpinnerContext();
    // The root thread's meter is the conversation's, for guidance that
    // depends on how full it is (the help guide's "Right now"). Rounded, so a
    // reading that creeps up a token at a time reports nothing new.
    const thread = this._messageThread;
    const conversation = thread?.conversation;
    if (!this._statusOnly && conversation?.id && thread.threadItemId === null && tokens.budget > 0) {
      reportFact('context-fraction', conversation.id, Math.round((tokens.total / tokens.budget) * 100) / 100);
    }
  }

  /**
   * Tell the live spinner how long the context is (it sets the clubs on fire
   * past a threshold). A status-only column has no reading of its own — the
   * meter there would be counting the parent thread — so it reports none.
   * @private
   */
  _syncSpinnerContext() {
    const spinner = /** @type {any} */ (this.querySelector('juggler-spinner[live]'));
    if (spinner) spinner.contextTokens = this._statusOnly ? 0 : (this._nudgeTokens?.total ?? 0);
  }

  /**
   * Tell the footer's guidance slot (components/juggler-nudge.js) where it is:
   * which conversation and thread, whether a turn is running, and the meter's
   * reading. The engine decides what, if anything, it shows. A status-only
   * footer is a lens on a run of rows, not a thread, so it carries no guidance.
   * @private
   */
  _syncNudge() {
    const nudge = /** @type {any} */ (this.querySelector('juggler-nudge'));
    if (!nudge) return;
    const thread = this._messageThread;
    if (this._statusOnly || !thread) {
      nudge.context = { turnActive: true };
      return;
    }
    // The setup is offered to a hint only while the conversation is at its
    // start: before a first message, as the start cost; after, only from a
    // reply that measured the provider's own context, which nothing could
    // before it.
    const measured = this._blobBreakdownCache.get(this._anchorTxnId) ?? null;
    const breakdown = findRoundTripTxnIds(thread.items, 1).length === 0
      ? (this._startCost ? { ...this._startCost, atStart: true } : null)
      : (measured ? { ...measured, atStart: !!measured.breakdown.overheadMeasured } : null);
    // When the turn started, for a hint about how long it has run: the
    // conversation's own record, else the moment this footer saw it begin.
    const turnStartedAt = this._nudgeBusy ? (runningSince(thread.conversation) ?? this._turnSeenAt) : null;
    nudge.context = {
      conversationId: thread.conversation?.id,
      thread,
      turnActive: this._nudgeBusy === true,
      ...(typeof turnStartedAt === 'number' ? { turnStartedAt } : {}),
      ...(this._nudgeTokens ? { tokens: this._nudgeTokens } : {}),
      ...(breakdown ? { contextBreakdown: breakdown } : {}),
      ...(this._threadModelEntry()?.runsOwnTools ? { facts: { runsOwnTools: true } } : {}),
    };
  }

  connectedCallback() {
    // Built once, with the footer: what update() last drew is all the footer has
    // to show until the next update, so a move must not rebuild it blank.
    if (!this._built) {
      this._built = true;
      this._build();
    }
    this._applyStatusOnly();
    this._listen();
    // Whatever the footer shows has just appeared, wherever a finger was.
    this._tapGuard.attach();
    this._tapGuard.markShown(this);
    if (this._messageThread) this._updateTokenDisplay();
    this._syncHistory();
  }

  /**
   * Write the footer's markup and wire its controls.
   * @private
   */
  _build() {
    this.innerHTML = `
            <footer-processing class="hidden">
                <juggler-spinner live></juggler-spinner>
                <span class="llm-busy-text"></span>
                <button class="btn btn-sm btn-secondary message-action-btn footer-pause-btn" type="button" title="${escapeHtml(t('Pause as soon as possible, without cancelling any operations in progress'))}">
                    <svg class="footer-pause-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M560-200v-560h160v560H560Zm-320 0v-560h160v560H240Z"/></svg>
                    <juggler-spinner class="footer-pause-spinner" style="--spinner-size: 1rem"></juggler-spinner>
                    <span class="footer-pause-label">${escapeHtml(t('Pause'))}</span>
                </button>
                <button class="btn btn-sm btn-secondary message-action-btn footer-stop-btn" type="button" data-help-anchor="stop-button" data-tap-confirm="${escapeHtml(t('Tap again to stop'))}" title="${escapeHtml(t('Cancel all pending operations and stop'))}">
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="m336-280-56-56 144-144-144-143 56-56 144 144 143-144 56 56-144 143 144 144-56 56-143-144-144 144Z"/></svg>
                    <span class="footer-stop-label">${escapeHtml(t('Stop'))}</span>
                    <span class="footer-confirm-label">${escapeHtml(t('Tap again to stop'))}</span>
                </button>
            </footer-processing>
            <div class="llm-next-steps hidden"></div>
            <div class="footer-undo-offer hidden" role="status">
                <span class="footer-undo-text"></span>
                <button class="btn btn-sm btn-secondary message-action-btn footer-undo-btn" type="button">
                    ${UNDO_SVG}
                    ${escapeHtml(t('Undo'))}
                </button>
            </div>
            <juggler-nudge surface="footer" class="juggler-nudge footer-nudge" hidden></juggler-nudge>
            <div class="footer-meta">
                <token-display data-help-anchor="context-meter"></token-display>
                <div class="footer-activity hidden">
                    <span class="footer-last-activity"></span>
                    <button class="btn btn-icon btn-secondary footer-log-btn" type="button" title="${escapeHtml(t("Open this conversation's log"))}" aria-label="${escapeHtml(t('Open conversation log'))}">${LOG_ICON_SVG}</button>
                </div>
            </div>
            <footer-idle>
                <div class="footer-idle-row footer-idle-main">
                    <div class="footer-idle-left">
                        <div class="footer-paused hidden" role="status">
                            <span class="footer-paused-label">${escapeHtml(t('Paused'))}</span>
                            <button class="btn btn-sm btn-secondary message-action-btn footer-resume-btn" type="button" data-tap-confirm="${escapeHtml(t('Tap again to resume'))}" title="${escapeHtml(t('Lift the pause and carry on'))}">
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M240-240v-480h66.67v480H240Zm169.33 0 390-240-390-240v480ZM476-363.67v-232.66L665-480 476-363.67ZM476-480Z"/></svg>
                                <span class="footer-resume-label">${escapeHtml(t('Resume'))}</span>
                                <span class="footer-confirm-label">${escapeHtml(t('Tap again to resume'))}</span>
                            </button>
                        </div>
                        <button class="btn btn-sm btn-secondary message-action-btn add-context-item-btn hidden" aria-haspopup="menu" aria-expanded="false">
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M440-120v-320H120v-80h320v-320h80v320h320v80H520v320h-80Z"/></svg>
                            ${escapeHtml(t('Add context item'))}
                        </button>
                    </div>
                    <div class="footer-idle-right">
                        <div class="footer-history hidden">
                            <button class="btn btn-sm btn-secondary message-action-btn footer-history-btn footer-history-undo" type="button" data-shortcut-id="undo"
                                    title="${escapeHtml(t('Undo'))}" aria-label="${escapeHtml(t('Undo last operation'))}" disabled>${UNDO_SVG}</button>
                            <button class="btn btn-sm btn-secondary message-action-btn footer-history-btn footer-history-redo" type="button" data-shortcut-id="redo"
                                    title="${escapeHtml(t('Redo'))}" aria-label="${escapeHtml(t('Redo last undone operation'))}" disabled>${REDO_SVG}</button>
                        </div>
                        <button class="btn btn-sm btn-secondary message-action-btn duplicate-to-tab-btn hidden" type="button" data-tap-confirm="${escapeHtml(t('Tap again to duplicate'))}"
                                title="${escapeHtml(t('Duplicate as new conversation'))}" aria-label="${escapeHtml(t('Duplicate as new conversation'))}">
                            ${FORK_SVG}
                            <span class="duplicate-to-tab-label">${escapeHtml(t('Duplicate as new conversation'))}</span>
                            <span class="footer-confirm-label">${escapeHtml(t('Tap again to duplicate'))}</span>
                        </button>
                        <button class="btn btn-sm btn-secondary message-action-btn continue-btn" type="button" data-tap-confirm="${escapeHtml(t('Tap again to continue'))}">
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M240-240v-480h66.67v480H240Zm169.33 0 390-240-390-240v480ZM476-363.67v-232.66L665-480 476-363.67ZM476-480Z"/></svg>
                            <span class="continue-label">${escapeHtml(t('Continue'))}</span>
                            <span class="footer-confirm-label">${escapeHtml(t('Tap again to continue'))}</span>
                        </button>
                    </div>
                </div>
            </footer-idle>
        `;

    const continueBtn = this.querySelector('.continue-btn');
    if (continueBtn) {
      continueBtn.addEventListener('click', () => {
        this._messageThread.continue();
      });
    }

    // The token pill asks where its numbers came from: the breakdown popover,
    // which links on to the round-trip itself.
    const tokenPill = this.querySelector('token-display');
    if (tokenPill) {
      tokenPill.addEventListener('token-display:show-breakdown', (e) => {
        e.stopPropagation();
        this.showContextBreakdown();
      });
    }
    // The heavy-setup hint's "See breakdown" is the same question.
    this.addEventListener(CONTEXT_BREAKDOWN_REQUESTED_EVENT, (e) => {
      e.stopPropagation();
      this.showContextBreakdown();
    });

    // The log is a reading of this conversation like the two beside it, and the
    // only other way to it is the Logs tab's picker — where you have to know
    // which of the listed files is yours. Few sessions ever want it, so it rides
    // along with the timestamp rather than taking a row of its own.
    const logBtn = this.querySelector('.footer-log-btn');
    if (logBtn) {
      logBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const conversationId = this._messageThread?.conversation?.id;
        if (conversationId) void openConversationLog(conversationId);
      });

      // Its neighbour copies the whole conversation as Markdown — the whole
      // conversation even from a sub-thread's column, like the log beside it.
      logBtn.before(createCopyButton(
        () => conversationToMarkdown(this._messageThread?.conversation),
        'btn btn-icon btn-secondary footer-copy-btn',
        t('Copy conversation to clipboard')
      ));
    }

    const duplicateTabBtn = this.querySelector('.duplicate-to-tab-btn');
    if (duplicateTabBtn) {
      duplicateTabBtn.addEventListener('click', () => {
        // Same entry point as the (removed) header button: app.js listens for
        // this on document and duplicates the visible conversation into a new conversation.
        this.dispatchEvent(new CustomEvent('duplicate-conversation', {
          bubbles: true,
          composed: true
        }));
      });
    }

    const addCIBtn = this.querySelector('.add-context-item-btn');
    if (addCIBtn) {
      addCIBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.dispatchEvent(new CustomEvent('context-item-add-requested', {
          bubbles: true,
          composed: true,
          detail: { button: addCIBtn, threadItemId: this._messageThread?.threadItemId ?? null }
        }));
      });
    }

    // The conversation's Undo/Redo, as ⌘Z and ⇧⌘Z do them. Checked again on
    // the press: a frame that locked them may still be on its way to the
    // button.
    for (const [selector, step] of /** @type {const} */ ([
      ['.footer-history-undo', 'undo'], ['.footer-history-redo', 'redo'],
    ])) {
      this.querySelector(selector)?.addEventListener('click', async () => {
        const conversation = this._messageThread?.conversation;
        const state = historyState(conversation);
        if (!conversation || !(step === 'undo' ? state.canUndo : state.canRedo)) return;
        await (step === 'undo' ? conversation.undo() : conversation.redo());
        this._syncHistory();
      });
    }

    const undoBtn = this.querySelector('.footer-undo-btn');
    if (undoBtn) {
      undoBtn.addEventListener('click', () => {
        const conversation = this._messageThread?.conversation;
        this._hideUndoOffer();
        void conversation?.undo();
      });
    }

    // Only the status itself selects the busy item. The rest of the row is the
    // margin around Pause and Stop, where a near miss on a phone would jump the
    // selection instead of doing nothing.
    const processingEl = /** @type {HTMLElement|null} */ (this.querySelector('footer-processing'));
    if (processingEl) {
      processingEl.addEventListener('click', (e) => {
        if (!/** @type {Element} */ (e.target).closest('.llm-busy-text, juggler-spinner')) return;
        const messageId = processingEl.dataset.messageId;
        if (messageId) {
          this.dispatchEvent(new CustomEvent('select-item-requested', {
            bubbles: true,
            composed: true,
            detail: { messageId }
          }));
        }
      });
    }

    const stopBtn = this.querySelector('.footer-stop-btn');
    if (stopBtn) {
      stopBtn.addEventListener('click', (e) => {
        // Don't let the click bubble to footer-processing's select-item handler.
        e.stopPropagation();
        this._stopOwnColumn();
      });
    }

    const pauseBtn = this.querySelector('.footer-pause-btn');
    if (pauseBtn) {
      pauseBtn.addEventListener('click', (e) => {
        // Don't let the click bubble to footer-processing's select-item handler.
        e.stopPropagation();
        this._pauseOwnColumn();
      });
    }

    const resumeBtn = this.querySelector('.footer-resume-btn');
    if (resumeBtn) {
      resumeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._resumeOwnColumn();
      });
    }
  }

  /**
   * Stop the thread this footer belongs to, from THIS column's vantage. The
   * footer-processing block (and so this button) is shown only on a column that
   * is actually processing. A sub-thread column INTERRUPTS that thread (stops
   * the work and leaves its run open) — the same own-vantage stop as Escape
   * inside the thread. The root column (threadItemId null) stops everything and
   * settles every sub-thread run still open under it. Both route through the
   * vantage-aware cancelLLMOperation.
   * @private
   */
  _stopOwnColumn() {
    const threadItemId = this._messageThread?.threadItemId ?? null;
    // @ts-ignore - jugglerApp is added dynamically in app.js
    if (window.jugglerApp && window.jugglerApp.cancelLLMOperation) {
      // @ts-ignore
      window.jugglerApp.cancelLLMOperation(threadItemId, { source: 'stop button' });
    }
  }

  /**
   * Request a polite stop (Pause) for the thread this footer belongs to, and
   * everything below it. Unlike Stop this is non-destructive: the work in flight
   * finishes and records its result, then rests before the next LLM turn —
   * nothing is cancelled and no run is settled. Scoped like Stop, through the
   * same vantage-aware cancelLLMOperation. Passes `toggle: true` so a second
   * click lifts the pause again — the button is a toggle, unlike the
   * shift+Escape shortcut which only ever requests one.
   * @private
   */
  _pauseOwnColumn() {
    const threadItemId = this._messageThread?.threadItemId ?? null;
    // @ts-ignore - jugglerApp is added dynamically in app.js
    if (window.jugglerApp && window.jugglerApp.cancelLLMOperation) {
      // @ts-ignore
      window.jugglerApp.cancelLLMOperation(threadItemId, { polite: true, toggle: true });
    }
  }

  /**
   * Lift the Pause standing over this column and carry on from where it stopped.
   *
   * Both halves are needed. Lifting the mark only says the thread MAY run again:
   * the pause left it at rest with nothing driving it, so a Resume that only
   * un-paused would look like a button that does nothing. The continuation is
   * what actually resumes the work — and it carries its own lift on the worker
   * side, since an explicit send into a thread is an unambiguous "resume now".
   * @private
   */
  _resumeOwnColumn() {
    const conversation = this._messageThread?.conversation;
    if (!conversation) return;
    conversation.cancelPoliteStop(this._messageThread?.threadItemId ?? null);
    this._messageThread.continue();
  }

  /**
   * Update footer display based on conversation state.
   * This is the ONLY way to change what the footer shows.
   *
   * In status-only mode the thread-level fields of `state` are ignored: the
   * footer shows the status line while `isProcessing`, and nothing at all
   * otherwise.
   * @param {FooterState} state - Current conversation state
   */
  update(state) {
    // A new turn supersedes the Undo offer: undo is locked out while the worker
    // is mutating the doc, so leaving the button up would leave a dead control
    // on screen. This is also what dismisses the offer once the user has moved
    // on and sent their next message.
    if (state.isProcessing && this._undoObserver) this._hideUndoOffer();
    if (this._nudgeBusy !== state.isProcessing) {
      this._nudgeBusy = state.isProcessing;
      this._turnSeenAt = state.isProcessing ? Date.now() : null;
      this._syncNudge();
    }

    if (this._showHistory !== !!state.showHistory) {
      this._showHistory = !!state.showHistory;
      this._syncHistory();
    }

    if (this._statusOnly) {
      // A run that isn't doing anything has nothing to say, and an empty strip
      // would leave dead space under the last row — so the whole footer goes.
      this.classList.toggle('hidden', !state.isProcessing);
    }

    const processing = /** @type {HTMLElement|null} */ (this.querySelector('footer-processing'));
    const idle = /** @type {HTMLElement|null} */ (this.querySelector('footer-idle'));
    const text = this.querySelector('.llm-busy-text');
    const nextSteps = /** @type {HTMLElement|null} */ (this.querySelector('.llm-next-steps'));
    const continueBtn = /** @type {HTMLElement|null} */ (this.querySelector('.continue-btn'));
    const duplicateTabBtn = /** @type {HTMLButtonElement|null} */ (this.querySelector('.duplicate-to-tab-btn'));
    const addCIBtn = /** @type {HTMLElement|null} */ (this.querySelector('.add-context-item-btn'));

    const hide = (/** @type {Element|null} */ el) => el?.classList.add('hidden');
    // Anything revealed is dated for the tap guard: a button that has just
    // appeared under a finger aimed at whatever was there before ignores it.
    const show = (/** @type {Element|null} */ el) => {
      if (!el?.classList.contains('hidden')) return;
      el.classList.remove('hidden');
      this._tapGuard.markShown(el);
    };
    const toggle = (/** @type {Element|null} */ el, /** @type {boolean} */ visible) => visible ? show(el) : hide(el);
    // `el.textContent = x` ALWAYS replaces the child text node, even when x is
    // unchanged. update() runs on every streaming tick (many times a second),
    // so an unconditional write churns these nodes ~10×/s. That's harmless for
    // display — but if the user presses on a node that a tick then replaces
    // mid-gesture, the mousedown target is detached before mouseup and the
    // native `click` (which fires on the common ancestor of the two) never
    // reaches the button: the intermittent "first Pause click is ignored" bug.
    // Only write when the value actually changed, so a resting label/button is
    // a stable click target between ticks.
    const setText = (/** @type {Element|null} */ el, /** @type {string} */ value) => {
      if (el && el.textContent !== value) el.textContent = value;
    };

    // When the thread last changed, beside the meter — both are readings of the
    // thread rather than controls on it. Shown only at rest: mid-turn the answer
    // is "now", and the status line already dates the work. The label is an
    // absolute time, not "5 min ago", so nothing has to tick it to keep it true.
    // The log button is shown and hidden with it, as the other half of the same
    // reading: where this conversation's activity is written down.
    const activity = /** @type {HTMLElement|null} */ (this.querySelector('.footer-activity'));
    const lastActivity = /** @type {HTMLElement|null} */ (this.querySelector('.footer-last-activity'));
    if (activity && lastActivity) {
      const at = (state.isProcessing || this._statusOnly) ? 0 : (state.lastActivityAt || 0);
      if (at) {
        const { short, full } = formatRelativeDateTime(at);
        const seconds = Math.floor((state.lastTurnMs || 0) / 1000);
        setText(lastActivity, seconds > 0
          ? t('Updated {time}\u00A0· worked for\u00A0{duration}', { time: short, duration: formatDuration(seconds) })
          : t('Updated {time}', { time: short }));
        const title = t('Last updated {time}', { time: full });
        if (lastActivity.title !== title) lastActivity.title = title;
      } else {
        setText(lastActivity, '');
      }
      toggle(activity, !!at);
    }

    if (state.isProcessing) {
      show(processing);
      hide(idle);
      setText(text, state.statusMessage || '');
      const spinner = this.querySelector('juggler-spinner');
      if (spinner) {
        toggle(spinner, state.showSpinner !== false);
        reportSpinnerWork(spinner, {
          runningTools: state.runningTools ?? 0,
          throughput: state.throughput ?? 0,
          toolWaitMs: state.toolWaitMs ?? null,
        });
      }
      this._syncSpinnerContext();
      if (nextSteps) {
        // The plan belongs to the thread, not to a run of its tool calls.
        const text = this._statusOnly ? '' : (state.nextSteps || '');
        setText(nextSteps, text);
        toggle(nextSteps, !!text);
      }
      if (processing) {
        // Status-only carries no click affordance: the busy row it would select
        // is already on screen in this very column.
        if (state.busyItemMessageId && !this._statusOnly) {
          /** @type {HTMLElement} */ (processing).dataset.messageId = state.busyItemMessageId;
        } else {
          delete /** @type {HTMLElement} */ (processing).dataset.messageId;
        }
      }
      // Pause pending → render the Pause button in a visibly pending state while
      // this column's work finishes: the pause glyph is swapped for a spinner and
      // the label reads "Pausing…". It gives way to the idle row's "Paused" once
      // the pause has landed, so the two together say what happened — a pending
      // cue that merely disappeared was indistinguishable from a pause forgotten.
      const pauseBtn = this.querySelector('.footer-pause-btn');
      if (pauseBtn) {
        const pending = !!state.politePending;
        pauseBtn.classList.toggle('is-pending', pending);
        setText(pauseBtn.querySelector('.footer-pause-label'), pending ? t('Pausing…') : t('Pause'));
      }
    } else {
      // Idle state — show appropriate buttons.
      //
      // `footer-processing` is hidden the instant the turn ends, with nothing
      // held back for a closing flourish. Its visibility is not merely cosmetic:
      // it is this column's "still working" signal, read by the selection logic
      // that decides what the keyboard acts on (conversation-area's
      // _resolveSelectionTarget) and by the test harness's idle detection.
      // Keeping the row up a few hundred milliseconds past the end of the work
      // makes that signal false, and points the keyboard at a status row
      // describing a turn that is already over.
      hide(processing);
      if (processing) delete /** @type {HTMLElement} */ (processing).dataset.messageId;
      if (nextSteps) { nextSteps.textContent = ''; hide(nextSteps); }

      // Status-only stops here: the idle row is entirely thread-level controls.
      if (this._statusOnly) { hide(idle); return; }

      // Add Context Item is offered on every idle column, so the row is always
      // worth showing; the other two controls decide what else sits in it.
      toggle(idle, true);

      // A landed Pause is the one thing an idle column has to say about itself:
      // this thread has come to rest and will not run again until it is lifted.
      const paused = !!state.politePaused;
      toggle(this.querySelector('.footer-paused'), paused);

      toggle(continueBtn, !!state.canContinue);
      // Duplicate tab is offered only on a conversation's root thread
      // (the owner sets showDuplicateTab), never on sub-threads.
      toggle(duplicateTabBtn, !!state.showDuplicateTab);
      // While a duplicate of this conversation is being made the button can't
      // be pressed again, and says why: on a slow machine the copy takes long
      // enough that a button which looked idle got pressed twice.
      if (duplicateTabBtn) {
        const duplicating = !!state.duplicating;
        if (duplicateTabBtn.disabled !== duplicating) duplicateTabBtn.disabled = duplicating;
        // The label is hidden in a narrow column, so the button's tooltip and
        // accessible name carry the same words.
        const label = duplicating ? t('Duplicating…') : t('Duplicate as new conversation');
        setText(duplicateTabBtn.querySelector('.duplicate-to-tab-label'), label);
        if (duplicateTabBtn.title !== label) duplicateTabBtn.title = label;
        // While armed, the tap guard has it named by its confirm prompt.
        if (this._tapGuard.armed !== duplicateTabBtn && duplicateTabBtn.getAttribute('aria-label') !== label) {
          duplicateTabBtn.setAttribute('aria-label', label);
        }
      }

      show(addCIBtn);
    }
    this._tapGuard.disarmIfUnavailable();
  }
}

/**
 * Open a conversation's log where it can be followed: pinned to the Pinboard
 * as a File pin read from its end, which then keeps up as the log is written.
 * The pin reads through the server, so a remote viewer is shown the server's
 * log. A log not written yet, or a page with no Pinboard, opens the Logs tab
 * on it instead, which says what there is.
 * @param {string} conversationId - The conversation.
 * @returns {Promise<void>}
 */
async function openConversationLog(conversationId) {
  const data = await listLogs({ fallback: null });
  const file = conversationLogFile(data?.files || [], conversationId);
  /** @type {import('../../sdk/pinboard-item-type.js').PinSource|null} */
  const source = file ? { kind: 'file', path: file.path, presentation: 'live', follow: true } : null;
  if (source && canPinSource(source) && await pinSource(source)) return;
  openSettings('logs', { conversationLog: conversationId });
}

customElements.define('conversation-footer', ConversationFooter);

export default ConversationFooter;
